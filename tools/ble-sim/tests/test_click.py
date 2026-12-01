import unittest

from sim.click import ClickPod, click_buttons, ping, ride_keypad
from sim.click_control import LONG_PRESS_S, PRESS_S, ClickController, PodLink
from sim.keys import KeyDecoder, parse_line


class MessageTests(unittest.TestCase):
    def test_ride_keypad_released_and_pressed(self):
        self.assertEqual(ride_keypad([]).hex(), '2308ffffffff0f')
        self.assertEqual(ride_keypad(['minus']).hex(), '2308fffdffff0f')     # bit 0x0100 cleared
        self.assertEqual(ride_keypad(['plus']).hex(), '2308ffdfffff0f')      # bit 0x1000 cleared
        self.assertEqual(ride_keypad(['up']).hex(), '2308fdffffff0f')

    def test_click_v1(self):
        self.assertEqual(click_buttons([]).hex(), '3708011001')
        self.assertEqual(click_buttons(['plus']).hex(), '3708001001')
        self.assertEqual(click_buttons(['minus']).hex(), '3708011000')

    def test_ping(self):
        self.assertEqual(ping()[0], 0x19)


class PodTests(unittest.TestCase):
    def test_manufacturer_data_names_the_device_type(self):
        self.assertEqual([ClickPod(k).manufacturer_data()[0] for k in ('left', 'right', 'v1')], [0x0B, 0x0A, 0x09])
        self.assertEqual(len(ClickPod('left').manufacturer_data()), 3)

    def test_services(self):
        self.assertEqual(ClickPod('left').service_uuid, 'fc82')
        self.assertTrue(ClickPod('v1').service_uuid.startswith('00000001-19ca'))

    def test_handshake_plain_and_extended(self):
        for data, text in ((b'RideOn', 'plain'), (b'RideOn\x02\x03', '02 03')):
            pod = ClickPod('left')
            self.assertIsNone(pod.keep_alive())
            answer, log = pod.handle_write(data)
            self.assertEqual(answer, b'RideOn')
            self.assertIn(text, log)
            self.assertIsNotNone(pod.keep_alive())

    def test_other_writes_are_ignored(self):
        answer, _ = ClickPod('left').handle_write(b'\x00\x01')
        self.assertIsNone(answer)

    def test_silent_right_pod_answers_the_handshake_only(self):
        pod = ClickPod('right')
        self.assertEqual(pod.handle_write(b'RideOn')[0], b'RideOn')
        self.assertIsNone(pod.keep_alive())
        self.assertIn('silent', pod.blocked_reason())

    def test_right_pod_in_keys_mode(self):
        pod = ClickPod('right', right_mode='keys')
        pod.handle_write(b'RideOn')
        self.assertIsNone(pod.blocked_reason())
        self.assertNotIn('up', pod.buttons)

    def test_lock_after(self):
        t = [100.0]
        pod = ClickPod('left', lock_after=60, now=lambda: t[0])
        pod.handle_write(b'RideOn')
        t[0] += 59
        self.assertFalse(pod.tick())
        t[0] += 1
        self.assertTrue(pod.tick())
        self.assertEqual(pod.blocked_reason(), 'locked')
        self.assertIsNotNone(pod.keep_alive())    # the link stays alive
        pod.locked = False
        self.assertFalse(pod.tick())              # unlocking by hand is not undone

    def test_disconnect_resets(self):
        pod = ClickPod('left')
        pod.handle_write(b'RideOn')
        pod.press('up')
        pod.disconnected()
        self.assertFalse(pod.handshake_done)
        self.assertEqual(pod.pressed, set())


class ControllerTests(unittest.TestCase):
    def setUp(self):
        self.sent = []
        self.timers = []
        self.logs = []

    def controller(self, *pods, subscribed=True, handshake=True):
        links = {}
        for pod in pods:
            if handshake:
                pod.handle_write(b'RideOn')
            links[pod.kind] = PodLink(pod, lambda data, k=pod.kind: self.sent.append((k, data.hex())),
                                      lambda: subscribed)
        return ClickController(links, lambda delay, cb: self.timers.append((delay, cb)), self.logs.append)

    def test_press_and_release(self):
        c = self.controller(ClickPod('left'))
        c.handle(('press', 'minus', False))
        self.assertEqual(self.sent, [('left', '2308fffdffff0f')])
        self.assertEqual(self.timers[0][0], PRESS_S)
        self.timers[0][1]()
        self.assertEqual(self.sent[1], ('left', '2308ffffffff0f'))

    def test_long_press(self):
        c = self.controller(ClickPod('left'))
        c.handle(('press', 'up', True))
        self.assertEqual(self.timers[0][0], LONG_PRESS_S)
        c.handle(('press', 'up', False))    # still held
        self.assertEqual(len(self.sent), 1)

    def test_left_pod_sends_the_buttons_of_both_sides(self):
        c = self.controller(ClickPod('left'), ClickPod('right'))
        c.press('plus')
        c.press('left')
        self.assertEqual([k for k, _ in self.sent], ['left', 'left'])

    def test_switch_to_the_right_pod(self):
        c = self.controller(ClickPod('left'), ClickPod('right', right_mode='keys'))
        c.handle(('command', 'switch'))
        c.press('plus')
        c.press('up')    # a left side button still comes from the left pod
        self.assertEqual([k for k, _ in self.sent], ['right', 'left'])

    def test_nothing_is_sent_when_blocked(self):
        for controller, text in (
                (self.controller(ClickPod('left'), subscribed=False), 'not connected'),
                (self.controller(ClickPod('left'), handshake=False), 'no handshake'),
                (self.controller(ClickPod('right')), 'silent')):
            controller.press('plus')
            self.assertEqual(self.sent, [])
            self.assertIn(text, self.logs[-1])

    def test_button_without_a_pod(self):
        c = self.controller(ClickPod('right', right_mode='keys'))
        c.press('up')
        self.assertEqual(self.sent, [])

    def test_lock_toggle(self):
        c = self.controller(ClickPod('left'))
        c.handle(('command', 'lock'))
        c.press('plus')
        self.assertEqual(self.sent, [])
        c.handle(('command', 'lock'))
        c.press('plus')
        self.assertEqual(len(self.sent), 1)

    def test_v1(self):
        c = self.controller(ClickPod('v1'))
        c.press('minus')
        c.press('up')    # a first generation Click has no d-pad
        self.assertEqual(self.sent, [('v1', '3708011000')])

    def test_release_after_disconnect_sends_nothing(self):
        pod = ClickPod('left')
        c = self.controller(pod)
        c.press('up')
        pod.disconnected()
        self.timers[0][1]()
        self.assertEqual(len(self.sent), 1)

    def test_tick_sends_keep_alive(self):
        c = self.controller(ClickPod('left'), ClickPod('right'))
        c.tick()
        self.assertEqual([k for k, _ in self.sent], ['left'])

    def test_quit(self):
        c = self.controller(ClickPod('left'))
        self.assertFalse(c.handle(('command', 'quit')))
        self.assertTrue(c.handle(('command', 'status')))


class KeyTests(unittest.TestCase):
    def test_buttons_and_arrows(self):
        actions = KeyDecoder().feed('-+a\x1b[A\x1b[B\x1bOC\x1b[D')
        self.assertEqual([a[1] for a in actions], ['minus', 'plus', 'a', 'up', 'down', 'right', 'left'])

    def test_hold_applies_to_the_next_button_only(self):
        d = KeyDecoder()
        self.assertEqual(d.feed('h'), [('hold',)])
        self.assertEqual(d.feed('--'), [('press', 'minus', True), ('press', 'minus', False)])

    def test_hold_with_arrow(self):
        self.assertEqual(KeyDecoder().feed('h\x1b[A')[1], ('press', 'up', True))

    def test_commands_and_unknown(self):
        actions = KeyDecoder().feed('l\ts?qx\x1b[1;2A\n')
        self.assertEqual([a[0] for a in actions], ['command'] * 5 + ['unknown'] * 2)
        self.assertEqual([a[1] for a in actions[:5]], ['lock', 'switch', 'status', 'help', 'quit'])

    def test_lines(self):
        self.assertEqual(parse_line('+'), ('press', 'plus', False))
        self.assertEqual(parse_line('hold -'), ('press', 'minus', True))
        self.assertEqual(parse_line('up'), ('press', 'up', False))
        self.assertEqual(parse_line('lock'), ('command', 'lock'))
        self.assertIsNone(parse_line('  '))
        self.assertEqual(parse_line('hold lock')[0], 'unknown')
        self.assertEqual(parse_line('up down')[0], 'unknown')


if __name__ == '__main__':
    unittest.main()
