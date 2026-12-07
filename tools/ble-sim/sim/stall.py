"""Decides when a simulated device "stalls": the link stays up, but it stops sending notifications and stops
answering writes - what Incyclist saw on a hung BLE stack.

Modes
  silent      no notifications, control point writes are never answered   (the field failure)
  data-only   no notifications, control point still answers
  cp-only     notifications continue, control point writes are never answered
  disconnect  the link is dropped (a "normal" disconnect, for comparison)
"""
import time

MODES = ('silent', 'data-only', 'cp-only', 'disconnect')


class StallController:
    def __init__(self, mode='silent', after_s=None, now=time.monotonic, on_disconnect=None):
        if mode not in MODES:
            raise ValueError(f"unknown stall mode '{mode}', expected one of: {', '.join(MODES)}")
        self.mode = mode
        self.after_s = after_s
        self.now = now
        self.on_disconnect = on_disconnect
        self.stalled = False
        self.ts_start = None

    def start(self):
        """A central connected: the automatic stall timer starts."""
        self.ts_start = self.now()
        self.stalled = False

    def stall(self):
        if self.stalled:
            return
        self.stalled = True
        if self.mode == 'disconnect' and self.on_disconnect:
            self.on_disconnect()

    def resume(self):
        self.stalled = False
        self.ts_start = self.now()

    def tick(self):
        """Call regularly: triggers the automatic stall."""
        if not self.stalled and self.after_s is not None and self.ts_start is not None \
                and self.now() - self.ts_start >= self.after_s:
            self.stall()

    def blocks_data(self) -> bool:
        return self.stalled and self.mode in ('silent', 'data-only')

    def blocks_control_point(self) -> bool:
        return self.stalled and self.mode in ('silent', 'cp-only')


class PendingWrites:
    """
    Writes the simulated device does not answer while it is stalled.

    Leaving a D-Bus call to BlueZ unanswered until BlueZ gives up (about 25 s) made bluetoothd 5.85 crash when
    the central dropped the link and reconnected in the meantime. A stalled write is therefore answered with an
    error after `delay_s` (long enough for a central's own timeout to hit first), and at the latest when the
    stall ends or the link is lost.
    """

    def __init__(self, delay_s=3.0, schedule=None):
        self.delay_s = delay_s
        # schedule(delay_s, callback): injectable for tests, real use: GLib timeout
        self.schedule = schedule
        self.pending = []

    def add(self, fail):
        """@param fail callable that answers the write with an error"""
        item = [fail]
        self.pending.append(item)
        if self.schedule:
            self.schedule(self.delay_s, lambda: self._answer(item))
        return item

    def _answer(self, item):
        if item not in self.pending:
            return
        self.pending.remove(item)
        try:
            item[0]()
        except Exception:     # BlueZ may already have given up on the call
            pass

    def flush(self):
        """Answers all pending writes (stall ended, link lost)."""
        for item in list(self.pending):
            self._answer(item)

    def __len__(self):
        return len(self.pending)
