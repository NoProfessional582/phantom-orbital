"""Observe the real Windows chord using stdlib ctypes, not key-repeat timing.

Push-to-talk is Alt+Win (either Win key). Windows cannot reserve a
modifier-only chord, so this process reads the high (down) bit of
GetAsyncKeyState every 10ms. No key injection, OS registration changes or hook
package. Losing a chord key counts as release. Disabled until Voice mode.

Windows owns Win+Alt+<key> shortcuts (Game Bar record, call mute, HDR...).
Any other key pressed during a hold discards the capture instead of sending it.
"""
import asyncio
import ctypes
import sys


class HoldObserver:
    def __init__(self):
        self.held = False
        self.armed = False

    def update(self, enabled, down, spoiled=False):
        if not enabled:
            was_held = self.held
            self.held = False
            self.armed = False
            return 'cancel' if was_held else None
        if self.held and spoiled:
            # Part of a Win+Alt+<key> shortcut: drop the capture, re-arm only after full release.
            self.held = False
            self.armed = False
            return 'discard'
        if not down:
            was_held = self.held
            self.held = False
            self.armed = True
            return 'release' if was_held else None
        if self.armed and not self.held:
            self.held = True
            return 'start'
        return None


class ApprovalObserver:
    def __init__(self):
        self.card = None
        self.edge = HoldObserver()

    def update(self, card, registered, down):
        if card != self.card:
            self.card = card
            self.edge = HoldObserver()
        if self.edge.update(registered and isinstance(card, str) and bool(card), down) == 'start':
            return card
        return None


MOUSE_BUTTONS = {0x01, 0x02, 0x04, 0x05, 0x06}
CHORD_KEYS = {0x12, 0xA4, 0xA5, 0x5B, 0x5C}  # Alt (generic/left/right), left/right Win
MODIFIERS = {0x10, 0x11, 0xA0, 0xA1, 0xA2, 0xA3}  # Shift and Ctrl, generic/left/right
OTHER_KEYS = [vk for vk in range(0x01, 0xFF) if vk not in MOUSE_BUTTONS | CHORD_KEYS]


async def observe(engine, allowed, approval_allowed=lambda: False, emit=lambda data: None, approval_id=lambda: None):
    if sys.platform != 'win32':
        return  # accessible local Hold button remains usable on other platforms
    get_state = ctypes.WinDLL('user32', use_last_error=True).GetAsyncKeyState
    get_state.argtypes = [ctypes.c_int]
    get_state.restype = ctypes.c_short
    observer = HoldObserver()
    approval_observer = ApprovalObserver()
    def down(key):
        return bool(get_state(key) & 0x8000)
    baseline = set()  # keys already down when the hold began never spoil it
    while True:
        chord = down(0x12) and (down(0x5B) or down(0x5C))
        spoiled = False
        if chord:
            pressed = {vk for vk in OTHER_KEYS if down(vk)}
            if observer.held:
                spoiled = bool(pressed - baseline)  # includes a newly pressed Ctrl or Shift
            else:
                baseline = pressed
                chord = not (pressed & MODIFIERS)  # Ctrl/Shift+Alt+Win is not PTT
        before = engine.state
        action = observer.update(allowed() and engine.enabled and not engine.muted, chord, spoiled)
        if action:
            await engine.command({'type': action})
            if action == 'start' and engine.state != 'listening' and before != 'listening':
                emit({'type': 'ptt-interrupt'})  # busy or speaking: main decides whether to take over
        # Independent physical gesture; never microphone/text consent. One
        # rising edge per fully released chord, including across restart.
        approval_chord = down(0x11) and down(0x12) and down(0x59) and not down(0x10) and not down(0x5B) and not down(0x5C)
        card = approval_observer.update(approval_id(), approval_allowed(), approval_chord)
        if card:
            emit({'type': 'approval-hotkey', 'id': card})
        await asyncio.sleep(.01)
