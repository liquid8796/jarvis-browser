"""One foreground selection transaction on the worker's authenticated private Xvfb.
Only UTF8_STRING/TARGETS for text, image/png/TARGETS for an owner-pasted image.
No PRIMARY, filenames, shell, or persistent clipboard."""
import atexit, base64, select, signal, sys, time
from Xlib import X, Xatom, display
from Xlib.protocol import event as xevent

LIMIT = 65536
IMAGE_LIMIT = 15 * 1024 * 1024
PNG_SIGNATURE = b'\x89PNG\r\n\x1a\n'
# Well below the core protocol request limit; larger images use ICCCM INCR transfers.
CHUNK = 65536

def main():
    op = sys.argv[1]
    if op not in ('copy', 'paste', 'paste-image'):
        return 1
    image = op == 'paste-image'
    line = (IMAGE_LIMIT + 2) // 3 * 4 + 2 if image else 90000
    contents = base64.b64decode(sys.stdin.buffer.readline(line).strip(), validate=True)
    if image and (len(contents) > IMAGE_LIMIT or not contents.startswith(PNG_SIGNATURE)):
        return 1
    if not image and len(contents) > LIMIT:
        return 1
    d = display.Display()
    root = d.screen().root
    w = root.create_window(0, 0, 1, 1, 0, X.CopyFromParent, X.InputOnly,
                           X.CopyFromParent, event_mask=X.PropertyChangeMask)
    clip, utf8, targets, prop, incr, png = (d.intern_atom(a) for a in
                ('CLIPBOARD','UTF8_STRING','TARGETS','JARVIS_SELECTION','INCR','image/png'))
    offered = png if image else utf8
    w.set_selection_owner(clip, X.CurrentTime)
    d.sync()
    def owner():
        o = d.get_selection_owner(clip)
        return getattr(o, 'id', o)
    if owner() != w.id:
        return 1
    def neutralize():
        # Includes malformed/oversized transfers, lost focus, timeout and SIGTERM.
        # The worker does not start another clipboard transaction until we exit.
        try:
            w.set_selection_owner(clip, X.CurrentTime)
            d.sync()
            w.destroy()
            d.sync()
            d.close()
        except Exception:
            pass
    atexit.register(neutralize)
    def terminate(signum, frame):
        raise SystemExit(1)
    signal.signal(signal.SIGTERM, terminate)
    print('ready', flush=True)
    # Do not clear or claim a selection after the gesture; our window owns it before.
    # Serve X selection requests immediately, concurrently with native key dispatch.
    deadline = time.monotonic() + (10.0 if image else 1.15)
    requested = None
    chunks = bytearray()
    incremental = False
    delivered = False
    gesture_done = False
    settle_by = None
    # Outgoing INCR transfers keyed by (requestor window id, property atom).
    sending = {}
    while time.monotonic() < deadline:
        signals = [d.fileno()]
        if op != 'copy' and not gesture_done:
            if select.select([sys.stdin.buffer], [], [], 0)[0]:
                if sys.stdin.buffer.readline(16) != b'gesture-done\n':
                    return 1
                gesture_done = True
            else:
                signals.append(sys.stdin.buffer)
        if op != 'copy' and delivered and gesture_done and not any(not t['final'] for t in sending.values()):
            if settle_by is None:
                settle_by = min(deadline, time.monotonic() + .075)
            elif time.monotonic() >= settle_by:
                break
        if op == 'copy' and requested is None:
            other = owner()
            if other and other != w.id:
                requested = other
                w.convert_selection(clip, utf8, prop, X.CurrentTime)
                d.flush()
        if not d.pending_events():
            select.select(signals, [], [], .018)
            continue
        e = d.next_event()
        if op != 'copy' and e.type == X.SelectionClear and e.atom == clip:
            return 1
        if op != 'copy' and e.type == X.SelectionRequest:
            target = e.property or e.target
            if e.selection != clip:
                target = X.NONE
            elif e.target == targets:
                e.requestor.change_property(target,Xatom.ATOM,32,[targets,offered])
            elif e.target == offered and len(contents) <= CHUNK:
                e.requestor.change_property(target,offered,8,contents)
                delivered = True
            elif e.target == offered:
                # ICCCM INCR: announce the size, then write one chunk per property deletion.
                e.requestor.change_attributes(event_mask=X.PropertyChangeMask)
                e.requestor.change_property(target,incr,32,[len(contents)])
                sending[(e.requestor.id, target)] = {'window': e.requestor, 'offset': 0, 'final': False}
            else:
                target = X.NONE
            e.requestor.send_event(xevent.SelectionNotify(
                time=e.time,requestor=e.requestor,selection=e.selection,
                target=e.target,property=target))
            d.sync()
            # Keep the same selection through the native gesture. Chromium can
            # ask more than once and aborts insertion if the sequence changes.
            continue
        if op != 'copy' and e.type == X.PropertyNotify and e.state == X.PropertyDelete:
            key = (e.window.id, e.atom)
            transfer = sending.get(key)
            if transfer is None:
                continue
            if transfer['final']:
                del sending[key]
                try:
                    transfer['window'].change_attributes(event_mask=X.NoEventMask)
                except Exception:
                    pass
            else:
                start = transfer['offset']
                piece = contents[start:start + CHUNK]
                transfer['offset'] = start + len(piece)
                transfer['window'].change_property(e.atom, offered, 8, piece)
                if not piece:
                    # Zero-length property terminates the transfer.
                    transfer['final'] = True
                    delivered = True
            d.sync()
            continue
        if op != 'copy' or not requested:
            continue
        if e.type == X.SelectionNotify:
            if e.property != prop or owner() != requested:
                break
        elif not (incremental and e.type == X.PropertyNotify and e.atom == prop and e.state == X.PropertyNewValue):
            continue
        v = w.get_property(prop,X.AnyPropertyType,0,LIMIT//4+1,delete=True)
        if not v or v.bytes_after:
            return 1
        if v.property_type == incr and not incremental:
            incremental = True
            d.flush()
            continue
        if v.property_type != utf8 or v.format != 8:
            break
        data = bytes(v.value)
        chunks.extend(data)
        if len(chunks) > LIMIT:
            return 1
        if not incremental or not data:
            raw = bytes(chunks)
            raw.decode('utf-8','strict')
            # Clear Chromium's remote clipboard after the read. Destroying our window
            # on exit drops ownership, without retaining copies on the display.
            w.set_selection_owner(clip,X.CurrentTime)
            d.sync()
            print('text:'+base64.b64encode(raw).decode('ascii'),flush=True)
            return 0
        d.flush()
    if op != 'copy' and delivered and gesture_done:
        print('done', flush=True)
        return 0
    if op == 'copy':
        # Timeout, no UTF-8, no new owner, or conversion refused: NEVER return old data.
        w.set_selection_owner(clip,X.CurrentTime)
        d.sync()
        print('none',flush=True)
        return 0
    return 1

if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception:
        sys.exit(1)
