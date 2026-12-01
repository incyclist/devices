"""Turns console input into actions: single keystrokes on a terminal, or text lines (scripted use). No Bluetooth.

Actions are tuples: ('press', button, long) | ('command', name) | ('hold',) | ('unknown', text)
"""
import re

BUTTON_KEYS = {'-': 'minus', '+': 'plus', '=': 'plus', 'a': 'a', 'b': 'b', 'y': 'y', 'z': 'z'}
ARROW_KEYS = {'A': 'up', 'B': 'down', 'C': 'right', 'D': 'left'}
COMMAND_KEYS = {'l': 'lock', 's': 'status', '?': 'help', 'q': 'quit', '\t': 'switch'}
HOLD_KEY = 'h'

LINE_BUTTONS = {**{b: b for b in ('up', 'down', 'left', 'right', 'a', 'b', 'y', 'z', 'plus', 'minus')},
                '+': 'plus', '-': 'minus'}
LINE_COMMANDS = ('lock', 'status', 'help', 'quit', 'switch')

# an escape sequence (arrow keys: ESC [ A or ESC O A) or any single character
_TOKEN = re.compile(r'\x1b(?:\[[0-9;]*[A-Za-z~]|O[A-Za-z])|.', re.DOTALL)

HELP = """keys:  arrows      left pod d-pad
       -           left pod "-"
       +           right pod "+"
       a b y z     right pod action buttons
       h, then key long press (1.5 s)
       l           lock / unlock the pod
       Tab         send the right side buttons from the other pod (--right-mode keys)
       s  ?  q     status, help, quit"""


class KeyDecoder:
    """Decodes what a terminal in character mode delivers."""

    def __init__(self):
        self.long = False

    def feed(self, text: str) -> list:
        actions = []
        for token in _TOKEN.findall(text):
            action = self._decode(token)
            if action:
                actions.append(action)
        return actions

    def _decode(self, token):
        if len(token) > 1:
            button = ARROW_KEYS.get(token[-1]) if len(token) == 3 else None
            return self._press(button) if button else ('unknown', token)
        key = token.lower()
        if key == HOLD_KEY:
            self.long = True
            return ('hold',)
        if key in BUTTON_KEYS:
            return self._press(BUTTON_KEYS[key])
        if key in COMMAND_KEYS:
            self.long = False
            return ('command', COMMAND_KEYS[key])
        if key in ('\r', '\n'):
            return None
        return ('unknown', token)

    def _press(self, button):
        long, self.long = self.long, False
        return ('press', button, long)


def parse_line(line: str):
    """e.g. "+", "up", "hold -", "lock". @return an action, or None for an empty line"""
    words = line.strip().lower().split()
    if not words:
        return None
    long = words[0] == 'hold' and len(words) == 2
    word = words[-1]
    if len(words) == (2 if long else 1):
        if word in LINE_BUTTONS:
            return ('press', LINE_BUTTONS[word], long)
        if word in LINE_COMMANDS and not long:
            return ('command', word)
    return ('unknown', line.strip())
