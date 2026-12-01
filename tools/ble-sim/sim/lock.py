"""Two programs driving the same adapter disturb each other: a lock file per adapter makes the second refuse to start."""
import os
import tempfile


def lock_path(hci, directory=None):
    return os.path.join(directory or tempfile.gettempdir(), f'ble-stall-sim-hci{hci}.lock')


def _is_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


class Lock:
    def __init__(self, path, pid):
        self.path = path
        self.pid = pid

    def release(self):
        try:
            with open(self.path) as f:
                if int(f.read().strip() or 0) != self.pid:
                    return
            os.unlink(self.path)
        except (OSError, ValueError):
            pass


def acquire_lock(hci, directory=None, pid=None):
    """@raises RuntimeError if another live process holds the lock for this adapter"""
    pid = pid or os.getpid()
    path = lock_path(hci, directory)
    try:
        with open(path) as f:
            holder = int(f.read().strip() or 0)
        if holder and holder != pid and _is_alive(holder):
            raise RuntimeError(f'adapter hci{hci} is already used by another simulator (pid {holder}). '
                               'Stop it first, or pick another adapter with --hci.')
    except (FileNotFoundError, ValueError):
        pass
    with open(path, 'w') as f:
        f.write(str(pid))
    return Lock(path, pid)
