"""Chromium's own page zoom on the worker's authenticated private Xvfb.
Only Ctrl+=, Ctrl+- and Ctrl+0, delivered to the browser window with the pointer parked on its frame
edge so the page sees no pointer motion. Chromium gives the page the key first, exactly like Chrome.
Plus Escape alone, which closes a native context menu nobody can see on this display.
No other keys, no pointer buttons, no shell, no output besides one status word per request."""
import sys
from Xlib import X, XK, display
from Xlib.ext import xtest

COMBOS = {'in': 'equal', 'out': 'minus', 'reset': '0', 'escape': 'Escape'}

def main():
    d = display.Display()
    if d.query_extension('XTEST') is None:
        return 1
    root = d.screen().root
    ctrl = d.keysym_to_keycode(XK.string_to_keysym('Control_L'))
    codes = {k: d.keysym_to_keycode(XK.string_to_keysym(v)) for k, v in COMBOS.items()}
    if not ctrl or not all(codes.values()):
        return 1
    print('ready', flush=True)
    while True:
        line = sys.stdin.readline(64)
        if not line:
            return 0
        parts = line.split()
        ok = len(parts) == 3 and parts[0] in codes and all(p.isdigit() and len(p) <= 5 for p in parts[1:])
        if not ok:
            print('error', flush=True)
            continue
        key = codes[parts[0]]
        if parts[0] == 'escape':
            xtest.fake_input(d, X.KeyPress, key)
            xtest.fake_input(d, X.KeyRelease, key)
        else:
            root.warp_pointer(int(parts[1]), int(parts[2]))
            xtest.fake_input(d, X.KeyPress, ctrl)
            xtest.fake_input(d, X.KeyPress, key)
            xtest.fake_input(d, X.KeyRelease, key)
            xtest.fake_input(d, X.KeyRelease, ctrl)
        d.sync()
        print('ok', flush=True)

if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception:
        sys.exit(1)
