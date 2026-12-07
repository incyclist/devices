"""Applies console actions to the simulated pods. No Bluetooth: the link to a pod and the timer are injected."""
from sim.keys import HELP

PRESS_S = 0.15
LONG_PRESS_S = 1.5


class PodLink:
    """
    @param pod        ClickPod
    @param send       (data: bytes) -> None, sends a notification on the measurement characteristic
    @param subscribed () -> bool, whether a central subscribed to it
    """

    def __init__(self, pod, send, subscribed):
        self.pod = pod
        self.send = send
        self.subscribed = subscribed

    def blocked_reason(self):
        if not self.subscribed():
            return 'not connected'
        return self.pod.blocked_reason()


class ClickController:
    """
    @param links    {kind: PodLink}
    @param schedule (delay_s, callback) -> None
    @param log      like print
    """

    def __init__(self, links, schedule, log):
        self.links = links
        self.schedule = schedule
        self.log = log

    def handle(self, action) -> bool:
        """@return False if the simulator should quit"""
        kind = action[0]
        if kind == 'press':
            self.press(action[1], action[2])
        elif kind == 'hold':
            self.log('long press: now press a button')
        elif kind == 'unknown':
            self.log(f'unknown input {action[1]!r}, "?" shows the keys')
        elif action[1] == 'quit':
            return False
        elif action[1] == 'help':
            self.log(HELP)
        elif action[1] == 'status':
            self.status()
        elif action[1] == 'lock':
            self.toggle_lock()
        return True

    def press(self, button, long=False):
        """A button is sent by every connected pod which has it: the right pod sends its own buttons, the left one
        forwards them. Which of the two the app listens to does not matter then."""
        candidates = {kind: link for kind, link in self.links.items() if button in link.pod.buttons}
        if not candidates:
            self.log(f'"{button}" not sent: no simulated pod has this button')
            return
        blocked = {}
        for kind, link in candidates.items():
            reason = link.blocked_reason()
            if not reason and button in link.pod.pressed:
                reason = 'still pressed'
            if reason:
                blocked[kind] = reason
            else:
                self._send_press(kind, link, button, long)
        if len(blocked) == len(candidates):
            for kind, reason in blocked.items():
                self.log(f'{kind} pod: "{button}" not sent: {reason}')

    def _send_press(self, kind, link, button, long):
        duration = LONG_PRESS_S if long else PRESS_S
        data = link.pod.press(button)
        link.send(data)
        self.log(f'{kind} pod: "{button}" pressed{" (long)" if long else ""} -> {data.hex()}')

        def release():
            if button not in link.pod.pressed:
                return    # disconnected in the meantime
            released = link.pod.release(button)
            link.send(released)
            self.log(f'{kind} pod: "{button}" released -> {released.hex()}')

        self.schedule(duration, release)

    def toggle_lock(self):
        kind = next((k for k in ('v1', 'left', 'right') if k in self.links), None)
        pod = self.links[kind].pod
        pod.locked = not pod.locked
        self.log(f'{kind} pod: {"locked, buttons are not sent" if pod.locked else "unlocked"}')

    def tick(self):
        """Call once a second: heartbeat and automatic lock."""
        for kind, link in self.links.items():
            if link.pod.tick():
                self.log(f'{kind} pod: locked (--lock-after)')
            data = link.pod.keep_alive()
            if data and link.subscribed():
                link.send(data)

    def status(self):
        for kind, link in self.links.items():
            self.log(f'{kind} pod: {link.blocked_reason() or "ready"}')
