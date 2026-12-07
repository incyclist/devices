import os
import struct
import tempfile
import unittest

from sim.lock import acquire_lock, lock_path
from sim.models import (FtmsTrainerModel, HeartRateModel, OP_REQUEST_CONTROL, OP_SET_SIM_PARAMS,
                        OP_SET_TARGET_POWER, RESULT_CONTROL_NOT_PERMITTED, RESULT_INVALID_PARAMETER,
                        RESULT_NOT_SUPPORTED, RESULT_SUCCESS)
from sim.stall import PendingWrites, StallController


def no_jitter():
    return 0.5


class FtmsTests(unittest.TestCase):
    def test_ops_refused_until_control_requested(self):
        m = FtmsTrainerModel(rnd=no_jitter)
        self.assertEqual(m.handle_control_point(bytes([OP_SET_TARGET_POWER, 150, 0])),
                         bytes([0x80, 0x05, RESULT_CONTROL_NOT_PERMITTED]))

    def test_request_control_then_target_power(self):
        m = FtmsTrainerModel(rnd=no_jitter)
        self.assertEqual(m.handle_control_point(bytes([OP_REQUEST_CONTROL])), bytes([0x80, 0x00, RESULT_SUCCESS]))
        self.assertEqual(m.handle_control_point(bytes([OP_SET_TARGET_POWER, 0x9a, 0x00])), bytes([0x80, 0x05, RESULT_SUCCESS]))
        self.assertEqual(struct.unpack_from('<h', m.bike_data(), 6)[0], 154)

    def test_simulation_params(self):
        m = FtmsTrainerModel(rnd=no_jitter)
        m.handle_control_point(bytes([OP_REQUEST_CONTROL]))
        m.handle_control_point(bytes([OP_SET_TARGET_POWER, 200, 0]))
        data = bytes([OP_SET_SIM_PARAMS]) + struct.pack('<hh', 0, 350) + bytes([36, 35])
        self.assertEqual(m.handle_control_point(data), bytes([0x80, 0x11, RESULT_SUCCESS]))
        self.assertEqual(m.simulation['grade'], 3.5)
        self.assertIsNone(m.target_power)

    def test_invalid_and_unknown(self):
        m = FtmsTrainerModel()
        m.handle_control_point(bytes([OP_REQUEST_CONTROL]))
        self.assertEqual(m.handle_control_point(bytes([OP_SET_TARGET_POWER]))[2], RESULT_INVALID_PARAMETER)
        self.assertEqual(m.handle_control_point(bytes([0x7f]))[2], RESULT_NOT_SUPPORTED)

    def test_bike_data_layout(self):
        b = FtmsTrainerModel(rnd=no_jitter, base_power=150, cadence=90).bike_data()
        self.assertEqual(len(b), 8)
        self.assertEqual(struct.unpack('<HHHh', b)[0:1], (0x0044,))
        self.assertEqual(struct.unpack_from('<H', b, 4)[0], 180)
        self.assertEqual(struct.unpack_from('<h', b, 6)[0], 150)

    def test_feature_buffer(self):
        self.assertEqual(len(FtmsTrainerModel.feature_buffer()), 8)

    def test_heart_rate(self):
        self.assertEqual(HeartRateModel(bpm=115, rnd=no_jitter).measurement(), bytes([0, 115]))


class StallTests(unittest.TestCase):
    def test_silent_after_time_and_resume(self):
        t = [1000.0]
        s = StallController('silent', after_s=5, now=lambda: t[0])
        s.start()
        s.tick()
        self.assertFalse(s.blocks_data())
        t[0] += 5
        s.tick()
        self.assertTrue(s.blocks_data())
        self.assertTrue(s.blocks_control_point())
        s.resume()
        self.assertFalse(s.blocks_data())
        t[0] += 4
        s.tick()
        self.assertFalse(s.blocks_data())

    def test_partial_modes(self):
        d = StallController('data-only'); d.stall()
        self.assertEqual((d.blocks_data(), d.blocks_control_point()), (True, False))
        c = StallController('cp-only'); c.stall()
        self.assertEqual((c.blocks_data(), c.blocks_control_point()), (False, True))

    def test_disconnect_mode_drops_once(self):
        drops = []
        s = StallController('disconnect', on_disconnect=lambda: drops.append(1))
        s.stall(); s.stall()
        self.assertEqual(len(drops), 1)
        self.assertEqual((s.blocks_data(), s.blocks_control_point()), (False, False))

    def test_unknown_mode(self):
        with self.assertRaises(ValueError):
            StallController('nope')


class PendingWritesTests(unittest.TestCase):
    def test_a_stalled_write_is_answered_after_the_delay(self):
        scheduled = []
        answered = []
        pw = PendingWrites(8, schedule=lambda d, cb: scheduled.append((d, cb)))
        pw.add(lambda: answered.append('a'))
        self.assertEqual(len(pw), 1)
        self.assertEqual(scheduled[0][0], 8)
        scheduled[0][1]()
        self.assertEqual(answered, ['a'])
        self.assertEqual(len(pw), 0)

    def test_flush_answers_everything_once(self):
        scheduled = []
        answered = []
        pw = PendingWrites(8, schedule=lambda d, cb: scheduled.append(cb))
        pw.add(lambda: answered.append(1))
        pw.add(lambda: answered.append(2))
        pw.flush()
        self.assertEqual(answered, [1, 2])
        for cb in scheduled:    # the timers fire later: nothing is answered twice
            cb()
        self.assertEqual(answered, [1, 2])

    def test_an_answer_that_fails_does_not_break_the_others(self):
        answered = []
        pw = PendingWrites(8)

        def broken():
            raise RuntimeError('BlueZ already gave up on this call')

        pw.add(broken)
        pw.add(lambda: answered.append('ok'))
        pw.flush()
        self.assertEqual(answered, ['ok'])


class LockTests(unittest.TestCase):
    def test_lock(self):
        with tempfile.TemporaryDirectory() as d:
            first = acquire_lock(1, d)
            with open(lock_path(1, d), 'w') as f:
                f.write('1')  # pid 1 is always alive and differs from ours
            with self.assertRaises(RuntimeError):
                acquire_lock(1, d)
            acquire_lock(2, d).release()
            with open(lock_path(1, d), 'w') as f:
                f.write('999999999')  # dead holder is taken over
            acquire_lock(1, d).release()
            first.release()
            self.assertFalse(os.path.exists(lock_path(2, d)))


if __name__ == '__main__':
    unittest.main()
