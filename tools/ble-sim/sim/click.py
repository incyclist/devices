"""Protocol logic of the simulated Zwift Click controllers. No Bluetooth in here, so it can be tested without hardware.

A Click v2 consists of two pods. Both advertise as "Zwift Click" and tell their side in the manufacturer data. The left
pod also forwards the buttons of the right one. A first generation Click ("v1") is a single device with "+" and "-".
"""
import time

LOCAL_NAME = 'Zwift Click'
ZWIFT_COMPANY_ID = 0x094A

SERVICE_V2 = 'fc82'
SERVICE_V1 = '00000001-19ca-4651-86e5-fa29dcdd09d1'
CHAR_MEASUREMENT = '00000002-19ca-4651-86e5-fa29dcdd09d1'    # notify: buttons and keep alive
CHAR_COMMAND = '00000003-19ca-4651-86e5-fa29dcdd09d1'        # write without response
CHAR_RESPONSE = '00000004-19ca-4651-86e5-fa29dcdd09d1'       # read, indicate: answer to the handshake

RIDE_ON = b'RideOn'

MSG_PING = 0x19
MSG_RIDE_KEYPAD = 0x23
MSG_CLICK_BUTTONS = 0x37

# device type byte of the manufacturer data
DEVICE_TYPES = {'left': 0x0B, 'right': 0x0A, 'v1': 0x09}
RIGHT_MODES = ('silent', 'keys')

LEFT_BUTTONS = ('left', 'up', 'right', 'down', 'minus')
RIGHT_BUTTONS = ('a', 'b', 'y', 'z', 'plus')
V1_BUTTONS = ('plus', 'minus')

# v2 button map: a cleared bit means "pressed"
RIDE_BITS = {
    'left': 0x0001, 'up': 0x0002, 'right': 0x0004, 'down': 0x0008,
    'a': 0x0010, 'b': 0x0020, 'y': 0x0040, 'z': 0x0080,
    'minus': 0x0100,    # shifter of the left pod
    'plus': 0x1000,     # shifter of the right pod
}


def varint(value: int) -> bytes:
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        if not value:
            out.append(byte)
            return bytes(out)
        out.append(byte | 0x80)


def ride_keypad(pressed) -> bytes:
    """v2 button message: type 0x23, protobuf field 1 = button map."""
    mask = 0xFFFFFFFF
    for button in pressed:
        mask &= ~RIDE_BITS[button]
    return bytes([MSG_RIDE_KEYPAD, 0x08]) + varint(mask)


def click_buttons(pressed) -> bytes:
    """v1 button message: type 0x37, protobuf field 1 = "+", field 2 = "-", 0 = pressed, 1 = released."""
    plus = 0 if 'plus' in pressed else 1
    minus = 0 if 'minus' in pressed else 1
    return bytes([MSG_CLICK_BUTTONS, 0x08, plus, 0x10, minus])


def ping() -> bytes:
    """Sent periodically while the link is up: type 0x19, protobuf field 2."""
    return bytes([MSG_PING, 0x10, 0x00])


class ClickPod:
    """
    State of one pod.

    @param kind       'left', 'right' or 'v1'
    @param right_mode only for the right pod. 'silent': answers the handshake and sends nothing afterwards (observed in
                      the field). 'keys': sends its own buttons
    @param lock_after seconds after a central connected after which the pod stops sending buttons (the link stays up)
    @param unit       the two bytes which follow the device type in the manufacturer data
    """

    def __init__(self, kind, right_mode='silent', lock_after=None, unit=None, now=time.monotonic):
        if kind not in DEVICE_TYPES:
            raise ValueError(f"unknown pod '{kind}'")
        if right_mode not in RIGHT_MODES:
            raise ValueError(f"unknown right mode '{right_mode}'")
        self.kind = kind
        self.right_mode = right_mode
        self.lock_after = lock_after
        self.unit = unit if unit is not None else bytes([0x00, DEVICE_TYPES[kind]])
        self.now = now
        self.disconnected()

    @property
    def service_uuid(self) -> str:
        return SERVICE_V1 if self.kind == 'v1' else SERVICE_V2

    @property
    def buttons(self) -> tuple:
        if self.kind == 'v1':
            return V1_BUTTONS
        if self.kind == 'left':
            return LEFT_BUTTONS + RIGHT_BUTTONS
        return RIGHT_BUTTONS

    @property
    def silent(self) -> bool:
        return self.kind == 'right' and self.right_mode == 'silent'

    def manufacturer_data(self) -> bytes:
        """Without the company id, which is the key of the advertisement's manufacturer data."""
        return bytes([DEVICE_TYPES[self.kind]]) + self.unit

    def connected(self):
        if self.ts_connected is None:
            self.ts_connected = self.now()

    def disconnected(self):
        self.ts_connected = None
        self.handshake_done = False
        self.locked = False
        self.auto_locked = False
        self.pressed = set()

    def handle_write(self, data: bytes):
        """@return (answer to send on the response characteristic or None, description for the log)"""
        if data.startswith(RIDE_ON):
            self.connected()
            self.handshake_done = True
            extension = data[len(RIDE_ON):]
            suffix = f' + {extension.hex(" ")}' if extension else ' (plain)'
            return RIDE_ON, f'handshake received: RideOn{suffix}'
        return None, f'write ignored: {data.hex()}'

    def tick(self) -> bool:
        """Call regularly. @return True if the automatic lock was applied now."""
        if self.lock_after is None or self.auto_locked or self.ts_connected is None:
            return False
        if self.now() - self.ts_connected < self.lock_after:
            return False
        self.locked = True
        self.auto_locked = True
        return True

    def keep_alive(self):
        """@return the keep alive message, or None if the pod does not send anything at the moment."""
        if self.silent or not self.handshake_done:
            return None
        return ping()

    def blocked_reason(self):
        """@return why no button can be sent right now, or None"""
        if not self.handshake_done:
            return 'no handshake yet'
        if self.silent:
            return 'the right pod is silent (--right-mode silent)'
        if self.locked:
            return 'locked'
        return None

    def _message(self) -> bytes:
        return click_buttons(self.pressed) if self.kind == 'v1' else ride_keypad(self.pressed)

    def press(self, button) -> bytes:
        if button not in self.buttons:
            raise ValueError(f"pod '{self.kind}' has no button '{button}'")
        self.pressed.add(button)
        return self._message()

    def release(self, button) -> bytes:
        self.pressed.discard(button)
        return self._message()
