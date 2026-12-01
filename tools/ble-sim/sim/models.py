"""Protocol logic of the simulated devices. No Bluetooth in here, so it can be tested without hardware."""
import math
import random as _random
import struct

# FTMS control point op codes
OP_REQUEST_CONTROL = 0x00
OP_RESET = 0x01
OP_SET_TARGET_POWER = 0x05
OP_START = 0x07
OP_STOP = 0x08
OP_SET_SIM_PARAMS = 0x11
OP_RESPONSE = 0x80
_KNOWN_OPS = {OP_REQUEST_CONTROL, OP_RESET, OP_SET_TARGET_POWER, OP_START, OP_STOP, OP_SET_SIM_PARAMS}

RESULT_SUCCESS = 0x01
RESULT_NOT_SUPPORTED = 0x02
RESULT_INVALID_PARAMETER = 0x03
RESULT_CONTROL_NOT_PERMITTED = 0x05

MIN_POWER = 0
MAX_POWER = 2000


class FtmsTrainerModel:
    def __init__(self, base_power=150, cadence=90, rnd=_random.random):
        self.base_power = base_power
        self.cadence = cadence
        self.rnd = rnd
        self.has_control = False
        self.started = False
        self.target_power = None
        self.simulation = None

    @staticmethod
    def feature_buffer() -> bytes:
        """Fitness Machine Feature (2ACC): cadence + power measurement; power target + indoor bike simulation settable."""
        return struct.pack('<II', (1 << 1) | (1 << 14), (1 << 3) | (1 << 13))

    def current_power(self) -> int:
        power = self.target_power if self.target_power is not None else self.base_power
        jitter = round((self.rnd() - 0.5) * 6)
        return max(MIN_POWER, power + jitter)

    def bike_data(self) -> bytes:
        """Indoor Bike Data (2AD2), flags 0x0044: instantaneous speed, cadence, power."""
        power = self.current_power()
        speed_kmh = max(0.0, 8 * math.cbrt(power))
        return struct.pack('<HHHh', 0x0044, round(speed_kmh * 100), round(self.cadence * 2), power)

    def handle_control_point(self, data: bytes) -> bytes:
        """@param data a write to the Fitness Machine Control Point (2AD9). @return the indication to answer with."""
        op = data[0] if data else None

        def respond(result):
            return bytes([OP_RESPONSE, op or 0, result])

        if op == OP_REQUEST_CONTROL:
            self.has_control = True
            return respond(RESULT_SUCCESS)
        if op not in _KNOWN_OPS:
            return respond(RESULT_NOT_SUPPORTED)
        if not self.has_control:
            return respond(RESULT_CONTROL_NOT_PERMITTED)

        if op == OP_RESET:
            self.has_control = False
            self.started = False
            self.target_power = None
            self.simulation = None
            return respond(RESULT_SUCCESS)
        if op == OP_START:
            self.started = True
            return respond(RESULT_SUCCESS)
        if op == OP_STOP:
            self.started = False
            return respond(RESULT_SUCCESS)
        if op == OP_SET_TARGET_POWER:
            if len(data) < 3:
                return respond(RESULT_INVALID_PARAMETER)
            watts = struct.unpack_from('<h', data, 1)[0]
            if watts < MIN_POWER or watts > MAX_POWER:
                return respond(RESULT_INVALID_PARAMETER)
            self.target_power = watts
            return respond(RESULT_SUCCESS)
        # OP_SET_SIM_PARAMS
        if len(data) < 7:
            return respond(RESULT_INVALID_PARAMETER)
        wind, grade = struct.unpack_from('<hh', data, 1)
        self.simulation = {'wind_speed': wind / 1000, 'grade': grade / 100, 'crr': data[5] / 10000, 'cw': data[6] / 100}
        self.target_power = None
        return respond(RESULT_SUCCESS)


class HeartRateModel:
    def __init__(self, bpm=115, rnd=_random.random):
        self.bpm = bpm
        self.rnd = rnd

    def measurement(self) -> bytes:
        """Heart Rate Measurement (2A37), 8 bit format."""
        bpm = max(30, min(220, self.bpm + round((self.rnd() - 0.5) * 4)))
        return bytes([0x00, bpm])
