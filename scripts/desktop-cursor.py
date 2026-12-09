#!/usr/bin/env python3
"""Cursor virtual do desktop (X11): seta própria que desliza suave (ease cúbica, como
o cursor do navegador) e clica via XSendEvent SEM mover o cursor real do dono.
Protocolo: 1 JSON por linha no stdin -> 1 JSON por linha no stdout.
Requer python-xlib em ~/.local/share/canivete/pylib (instalado pela ferramenta)."""

import sys, os, json, time, math, threading

sys.path.insert(0, os.path.expanduser("~/.local/share/canivete/pylib"))

from Xlib import X
from Xlib.display import Display
from Xlib.protocol import event as xevent
from Xlib.protocol.structs import Rectangle
from Xlib.ext import shape, composite

# Mesmo desenho do cursor do navegador (extension/content.js ubShowCursor):
# seta SVG 34px, fill #c2ff3d, stroke #0b0b0b, glide cubic-bezier(.2,.8,.2,1).
W, H = 40, 40  # janela maior que a seta (34) p/ o halo caber sem clipar em fragmentos
TIP = (5, 3)  # ponta da seta dentro da janela (o clique mira aqui)
ARROW = [(5, 3), (5, 25), (12, 19), (16, 27), (20, 26), (16, 18), (23, 18)]
IBEAM = [
    (12, 2),
    (22, 2),
    (22, 6),
    (19, 6),
    (19, 28),
    (22, 28),
    (22, 32),
    (12, 32),
    (12, 28),
    (15, 28),
    (15, 6),
    (12, 6),
]
RESIZE_H = [
    (2, 17),
    (10, 10),
    (10, 15),
    (24, 15),
    (24, 10),
    (32, 17),
    (24, 24),
    (24, 19),
    (10, 19),
    (10, 24),
]
RESIZE_V = [
    (17, 2),
    (10, 10),
    (15, 10),
    (15, 24),
    (10, 24),
    (17, 32),
    (24, 24),
    (19, 24),
    (19, 10),
    (24, 10),
]
SHAPE_POLYS = {
    "arrow": ARROW,
    "ibeam": IBEAM,
    "resize_h": RESIZE_H,
    "resize_v": RESIZE_V,
}
SHAPE_TIPS = {
    "arrow": (5, 3),
    "ibeam": (17, 17),
    "resize_h": (17, 17),
    "resize_v": (17, 17),
}
LIME = (0xC2, 0xFF, 0x3D)
LIME_DIM = (0x7F, 0xB3, 0x12)


def main():
    disp = Display()
    root = disp.screen().root
    screen = disp.screen()
    black = screen.black_pixel
    white = screen.white_pixel
    try:
        shape.init(disp, disp.query_extension(shape.extname))
    except Exception:
        pass

    cmap = screen.default_colormap

    def alloc(rgb):
        try:
            return cmap.alloc_color(rgb[0] * 257, rgb[1] * 257, rgb[2] * 257).pixel
        except Exception:
            return white

    lime_px = alloc(LIME)

    def scaled(factor):
        return [
            (
                TIP[0] + round((x - TIP[0]) * factor),
                TIP[1] + round((y - TIP[1]) * factor),
            )
            for x, y in ARROW
        ]

    # um par (cor+silhueta) por forma de cursor — como o cursor real, que muda por contexto
    shape_pms = {}
    for sname, pts in SHAPE_POLYS.items():
        mpm = root.create_pixmap(W, H, 1)
        mgc = mpm.create_gc(foreground=1)
        mpm.fill_poly(mgc, 1, X.CoordModeOrigin, pts)
        cpm = root.create_pixmap(W, H, screen.root_depth)
        gc_lime = cpm.create_gc(foreground=lime_px, background=black)
        cpm.fill_poly(gc_lime, 1, X.CoordModeOrigin, pts)
        gc_out = cpm.create_gc(foreground=black, background=lime_px, line_width=2)
        cpm.poly_line(gc_out, X.CoordModeOrigin, pts + [pts[0]])
        shape_pms[sname] = (cpm, mpm)
    color_pm, mask_pm = shape_pms["arrow"]
    cur_shape = ["arrow"]
    cur_tip = [TIP]

    geo = root.get_geometry()
    pos = [geo.width // 2, geo.height // 2]
    win = root.create_window(
        pos[0],
        pos[1],
        W,
        H,
        0,
        X.CopyFromParent,
        X.InputOutput,
        X.CopyFromParent,
        background_pixmap=color_pm,
        override_redirect=True,
        event_mask=0,
    )
    try:
        win.shape_mask(shape.SO.Set, shape.SK.Bounding, 0, 0, mask_pm)
        win.shape_rectangles(
            shape.SO.Set,
            shape.SK.Input,
            0,
            0,
            0,
            [Rectangle(x=W - 1, y=H - 1, width=1, height=1)],
        )
    except Exception:
        pass
    # janela do anel de pulso do clique (equivalente ao ubPulse do navegador)
    pulse_win = root.create_window(
        0,
        0,
        64,
        64,
        0,
        X.CopyFromParent,
        X.InputOutput,
        X.CopyFromParent,
        background_pixel=black,
        override_redirect=True,
        event_mask=0,
    )
    visible = False

    def real_pointer():
        try:
            q = root.query_pointer()
            return {"x": int(q.root_x), "y": int(q.root_y)}
        except Exception:
            return {"x": None, "y": None}

    def place(x, y):
        win.configure(
            x=int(x) - cur_tip[0][0],
            y=int(y) - cur_tip[0][1],
            width=W,
            height=H,
            stack_mode=X.Above,
        )
        disp.flush()

    def set_shape(name):
        if name == cur_shape[0] or name not in shape_pms:
            return
        cpm, mpm = shape_pms[name]
        try:
            win.change_attributes(background_pixmap=cpm)
            win.shape_mask(shape.SO.Set, shape.SK.Bounding, 0, 0, mpm)
            win.clear_area(0, 0, W, H, False)
        except Exception:
            pass
        cur_shape[0] = name
        cur_tip[0] = SHAPE_TIPS[name]
        disp.flush()

    def shape_for(x, y):
        # heurística do cursor real: borda=resize, texto de terminal=I-beam, resto=seta
        try:
            target, ox, oy = find_target(x, y)
            g = target.get_geometry()
            ex, ey = x - ox, y - oy
            m = 8
            if ey < m or ey >= g.height - m:
                if not (ex < m or ex >= g.width - m):
                    return "resize_v"
            if ex < m or ex >= g.width - m:
                if not (ey < m or ey >= g.height - m):
                    return "resize_h"
            if ey < 28:
                return "arrow"  # barra de título/botões: cursor real aqui é seta
            try:
                cls = " ".join(target.get_wm_class() or []).lower()
            except Exception:
                cls = ""
            ttl = win_title(target).lower()
            if "terminal" in cls or "terminal" in ttl or "vte" in cls:
                return "ibeam"
        except Exception:
            pass
        return "arrow"

    def show():
        nonlocal visible
        if not visible:
            win.map()
            visible = True
        place(pos[0], pos[1])

    def glide(tx, ty, duration_ms=None, style=None):
        sx, sy = pos
        dist = math.hypot(tx - sx, ty - sy)
        if duration_ms is None:
            duration_ms = max(180, min(900, 120 + dist * 0.35))
        steps = max(1, int(duration_ms / 16))
        show()
        for i in range(1, steps + 1):
            t = i / steps
            ease = (
                t if style == "linear" else 1 - (1 - t) ** 3
            )  # cubic-out = glide do navegador
            nx = round(sx + (tx - sx) * ease)
            ny = round(sy + (ty - sy) * ease)
            place(nx, ny)
            if i % 6 == 0 or i == steps:
                set_shape(shape_for(nx, ny))
                place(nx, ny)
            if i < steps:
                time.sleep(0.016)
        pos[0], pos[1] = int(tx), int(ty)
        return int(duration_ms)

    def find_target(x, y):
        best = [root, 0, 0]

        def walk(w, ox, oy):
            nonlocal best
            try:
                children = w.query_tree().children
            except Exception:
                return
            for child in reversed(children):
                if child.id in (win.id, pulse_win.id):
                    continue
                try:
                    g = child.get_geometry()
                    at = child.get_attributes()
                except Exception:
                    continue
                if at.map_state != X.IsViewable:
                    continue
                cx = ox + g.x + g.border_width
                cy = oy + g.y + g.border_width
                ww = g.width + 2 * g.border_width
                hh = g.height + 2 * g.border_width
                if cx <= x < cx + ww and cy <= y < cy + hh:
                    best = [child, cx, cy]
                    walk(child, cx, cy)
                    return

        walk(root, 0, 0)
        return best

    def win_title(w):
        try:
            n = w.get_wm_name()
            return str(n)[:120] if n else ""
        except Exception:
            return ""

    def send_button(target, ox, oy, x, y, button, pressed):
        cls = xevent.ButtonPress if pressed else xevent.ButtonRelease
        ev = cls(
            detail=button,
            time=X.CurrentTime,
            root=root.id,
            window=target.id,
            child=0,
            root_x=int(x),
            root_y=int(y),
            event_x=int(x - ox),
            event_y=int(y - oy),
            state=polished_state(button, pressed),
            same_screen=1,
        )
        disp.send_event(target, ev, propagate=False)
        disp.flush()

    def pulse(cx, cy):
        # anel lime expandindo e apagando — equivalente visual ao ubPulse do navegador
        prev = []
        try:
            for i in range(18):
                t = i / 17
                r = 6 + t * 22
                fade = 1 - t
                rgb = tuple(max(0, min(255, round(c * fade))) for c in LIME)
                px = alloc(rgb)
                maskp = root.create_pixmap(64, 64, 1)
                mgc2 = maskp.create_gc(foreground=1, line_width=3)
                maskp.draw_arc(
                    mgc2, int(32 - r), int(32 - r), int(2 * r), int(2 * r), 0, 360 * 64
                )
                colp = root.create_pixmap(64, 64, screen.root_depth)
                cgc2 = colp.create_gc(foreground=px, background=black, line_width=3)
                colp.draw_arc(
                    cgc2, int(32 - r), int(32 - r), int(2 * r), int(2 * r), 0, 360 * 64
                )
                try:
                    pulse_win.shape_mask(shape.SO.Set, shape.SK.Bounding, 0, 0, maskp)
                except Exception:
                    pass
                try:
                    pulse_win.change_attributes(background_pixmap=colp)
                except Exception:
                    pass
                pulse_win.configure(
                    x=int(cx) - 32,
                    y=int(cy) - 32,
                    width=64,
                    height=64,
                    stack_mode=X.Above,
                )
                pulse_win.map()
                disp.flush()
                for old in prev:
                    try:
                        old.free()
                    except Exception:
                        pass
                prev = [maskp, colp]
                try:
                    cmap.free_color(px)
                except Exception:
                    pass
                time.sleep(0.018)
            pulse_win.unmap()
            disp.flush()
        except Exception:
            pass
        finally:
            for old in prev:
                try:
                    old.free()
                except Exception:
                    pass

    def polished_state(button, pressed):
        # máscara de botão durante o press (convenção X11); release solta a máscara
        return (0x100 << (button - 1)) if pressed else 0

    def send_motion(target, ox, oy, x, y, state=0):
        ev = xevent.MotionNotify(
            detail=0,
            time=X.CurrentTime,
            root=root.id,
            window=target.id,
            child=0,
            root_x=int(x),
            root_y=int(y),
            event_x=int(x - ox),
            event_y=int(y - oy),
            state=0,
            same_screen=1,
        )
        disp.send_event(target, ev, propagate=False)
        disp.flush()

    def send_crossing(target, ox, oy, x, y, enter):
        cls = xevent.EnterNotify if enter else xevent.LeaveNotify
        ev = cls(
            detail=X.NotifyAncestor,
            time=X.CurrentTime,
            root=root.id,
            window=target.id,
            child=0,
            root_x=int(x),
            root_y=int(y),
            event_x=int(x - ox),
            event_y=int(y - oy),
            state=0,
            mode=X.NotifyNormal,
            flags=1,
        )
        disp.send_event(target, ev, propagate=False)
        disp.flush()

    def do_hover(tx, ty, duration_ms=None, dwell_ms=900, wid=None):
        # REGRA DO DONO: nunca mover o cursor real. Hover sintético completo:
        # EnterNotify forjado + MotionNotify repetido na pausa + LeaveNotify no fim —
        # é a sequência que faz widget mudar cor/tamanho como com o cursor real.
        real_before = real_pointer()
        ms = glide(tx, ty, duration_ms)
        hit = find_by_id(int(wid, 16)) if wid else None
        target, ox, oy = hit if hit else find_target(tx, ty)
        set_shape(shape_for(tx, ty))
        place(pos[0], pos[1])
        dwell = max(0, min(int(dwell_ms or 0), 5000))
        send_crossing(target, ox, oy, tx, ty, True)
        end = time.time() + dwell / 1000.0
        while True:
            send_motion(target, ox, oy, tx, ty)
            left = end - time.time()
            if left <= 0:
                break
            time.sleep(min(0.3, left))
        send_crossing(target, ox, oy, tx, ty, False)
        real_after = real_pointer()
        return {
            "method": "xsend-enter-motion-hover",
            "durationMs": ms,
            "dwellMs": dwell,
            "target": {"id": hex(target.id), "title": win_title(target)},
            "realBefore": real_before,
            "realAfter": real_after,
            "realMoved": real_before != real_after,
        }

    def capture_window(wid_str, out):
        # Captura de janela SOBREPOSTA: redirect temporário (Composite) -> pixmap do
        # servidor -> restaura. Sem isso o XGetImage devolve quem está por cima.
        # Na janela já visível o redirect é inócuo; na coberta é o único caminho.
        win = disp.create_resource_object("window", int(wid_str, 16))
        g = win.get_geometry()
        pix = None
        try:
            win.composite_redirect_window(composite.RedirectAutomatic)
            disp.flush()
            time.sleep(0.35)
            pix = win.composite_name_window_pixmap()
            disp.flush()
            time.sleep(0.15)
            img = pix.get_image(0, 0, g.width, g.height, X.ZPixmap, 0xFFFFFFFF)
            from PIL import Image

            stride = len(img.data) // (g.height * 4)
            im = Image.frombytes(
                "RGB", (stride, g.height), img.data, "raw", "RGBX"
            ).crop((0, 0, g.width, g.height))
            im.save(out)
            return {"file": out, "width": g.width, "height": g.height}
        finally:
            try:
                win.composite_unredirect_window(composite.RedirectAutomatic)
            except Exception:
                pass
            if pix is not None:
                try:
                    pix.free()
                except Exception:
                    pass
            disp.flush()

    def find_by_id(wid_int):
        found = [None]

        def walk(w, ox, oy):
            if found[0] is not None:
                return
            try:
                children = w.query_tree().children
            except Exception:
                return
            for child in children:
                if found[0] is not None:
                    return
                try:
                    g = child.get_geometry()
                except Exception:
                    continue
                cx = ox + g.x + g.border_width
                cy = oy + g.y + g.border_width
                if child.id == wid_int:
                    found[0] = [child, cx, cy]
                    return
                walk(child, cx, cy)

        walk(root, 0, 0)
        return found[0]

    def do_drag(tx, ty, tx2, ty2, button, duration_ms=None, wid=None):
        # drag sintético: press + MotionNotify com máscara do botão ao longo do trajeto
        # + release (seleção/arraste em apps que aceitam XSendEvent). Real intocado.
        real_before = real_pointer()
        ms = glide(tx, ty, duration_ms)
        set_shape(shape_for(tx, ty))
        place(pos[0], pos[1])
        hit = find_by_id(int(wid, 16)) if wid else None
        target, ox, oy = hit if hit else find_target(tx, ty)
        send_button(target, ox, oy, tx, ty, button, True)
        time.sleep(0.08)
        steps = 24
        sx, sy = tx, ty
        for i in range(1, steps + 1):
            t = i / steps
            ease = 1 - (1 - t) ** 3
            nx = round(sx + (tx2 - sx) * ease)
            ny = round(sy + (ty2 - sy) * ease)
            place(nx, ny)
            if i % 6 == 0 or i == steps:
                set_shape(shape_for(nx, ny))
                place(nx, ny)
            tgt, tox, toy = find_target(nx, ny)
            send_motion(tgt, tox, toy, nx, ny, state=(0x100 << (button - 1)))
            if i < steps:
                time.sleep(0.016)
        pos[0], pos[1] = int(tx2), int(ty2)
        tgt, tox, toy = find_target(tx2, ty2)
        send_button(tgt, tox, toy, tx2, ty2, button, False)
        pulse(tx2, ty2)
        real_after = real_pointer()
        return {
            "method": "xsend-drag",
            "durationMs": ms,
            "target": {"id": hex(target.id), "title": win_title(target)},
            "realBefore": real_before,
            "realAfter": real_after,
            "realMoved": real_before != real_after,
        }

    def do_scroll(tx, ty, dy, duration_ms=None, wid=None):
        # scroll sintético: Button4/5 repetidos na janela sob a seta
        real_before = real_pointer()
        ms = glide(tx, ty, duration_ms)
        set_shape(shape_for(tx, ty))
        place(pos[0], pos[1])
        hit = find_by_id(int(wid, 16)) if wid else None
        target, ox, oy = hit if hit else find_target(tx, ty)
        btn = 4 if dy < 0 else 5
        reps = max(1, min(abs(int(dy)), 50))
        for _ in range(reps):
            send_button(target, ox, oy, tx, ty, btn, True)
            time.sleep(0.02)
            send_button(target, ox, oy, tx, ty, btn, False)
            time.sleep(0.02)
        real_after = real_pointer()
        return {
            "method": "xsend-scroll",
            "durationMs": ms,
            "clicks": reps,
            "button": btn,
            "target": {"id": hex(target.id), "title": win_title(target)},
            "realBefore": real_before,
            "realAfter": real_after,
            "realMoved": real_before != real_after,
        }

    def do_click(tx, ty, button, double, duration_ms=None, wid=None):
        # REGRA DO DONO: nunca mover o cursor real — clique sintético (XSendEvent)
        # na janela sob a seta virtual, após o glide desenhado até o alvo.
        real_before = real_pointer()
        ms = glide(tx, ty, duration_ms)
        hit = find_by_id(int(wid, 16)) if wid else None
        target, ox, oy = hit if hit else find_target(tx, ty)
        set_shape(shape_for(tx, ty))
        place(pos[0], pos[1])
        reps = 2 if double else 1
        for k in range(reps):
            send_button(target, ox, oy, tx, ty, button, True)
            time.sleep(0.06)
            send_button(target, ox, oy, tx, ty, button, False)
            if k + 1 < reps:
                time.sleep(0.15)
        pulse(tx, ty)
        real_after = real_pointer()
        return {
            "method": "xsend-overlay-click",
            "durationMs": ms,
            "target": {"id": hex(target.id), "title": win_title(target)},
            "realBefore": real_before,
            "realAfter": real_after,
            "realMoved": real_before != real_after,
        }

    def respond(obj):
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()

    # auto-hide: seta parada por >1,5s some sozinha (não fica por cima atrapalhando
    # quem está digitando); o watchdog só age com o loop principal bloqueado no stdin.
    last_act = [time.time()]

    def watchdog():
        nonlocal visible
        while True:
            time.sleep(0.4)
            if visible and time.time() - last_act[0] > 1.5:
                try:
                    win.unmap()
                    visible = False
                    disp.flush()
                except Exception:
                    pass

    threading.Thread(target=watchdog, daemon=True).start()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        last_act[0] = time.time()
        try:
            cmd = json.loads(line)
        except Exception as e:
            respond({"ok": False, "error": f"json inválido: {e}"})
            continue
        op = cmd.get("cmd")
        try:
            if op == "status":
                respond(
                    {
                        "ok": True,
                        "pos": {"x": pos[0], "y": pos[1]},
                        "visible": visible,
                        "real": real_pointer(),
                    }
                )
            elif op == "show":
                show()
                respond(
                    {
                        "ok": True,
                        "pos": {"x": pos[0], "y": pos[1]},
                        "visible": visible,
                        "real": real_pointer(),
                    }
                )
            elif op == "hide":
                win.unmap()
                visible = False
                disp.flush()
                respond(
                    {
                        "ok": True,
                        "pos": {"x": pos[0], "y": pos[1]},
                        "visible": False,
                        "real": real_pointer(),
                    }
                )
            elif op == "move":
                tx, ty = int(cmd["x"]), int(cmd["y"])
                ms = glide(tx, ty, cmd.get("durationMs"), cmd.get("style"))
                respond(
                    {
                        "ok": True,
                        "pos": {"x": pos[0], "y": pos[1]},
                        "visible": True,
                        "durationMs": ms,
                        "real": real_pointer(),
                    }
                )
            elif op == "hover":
                tx, ty = int(cmd["x"]), int(cmd["y"])
                info = do_hover(
                    tx,
                    ty,
                    cmd.get("durationMs"),
                    cmd.get("dwellMs", 900),
                    cmd.get("wid"),
                )
                respond(
                    {
                        "ok": True,
                        "pos": {"x": pos[0], "y": pos[1]},
                        "visible": True,
                        **info,
                    }
                )
            elif op == "capture":
                info = capture_window(str(cmd["wid"]), str(cmd["out"]))
                respond({"ok": True, **info})
            elif op == "drag":
                info = do_drag(
                    int(cmd["x"]),
                    int(cmd["y"]),
                    int(cmd["x2"]),
                    int(cmd["y2"]),
                    int(cmd.get("button") or 1),
                    cmd.get("durationMs"),
                    cmd.get("wid"),
                )
                respond(
                    {
                        "ok": True,
                        "pos": {"x": pos[0], "y": pos[1]},
                        "visible": True,
                        **info,
                    }
                )
            elif op == "scroll":
                info = do_scroll(
                    int(cmd["x"]),
                    int(cmd["y"]),
                    int(cmd.get("dy") or -3),
                    cmd.get("durationMs"),
                    cmd.get("wid"),
                )
                respond(
                    {
                        "ok": True,
                        "pos": {"x": pos[0], "y": pos[1]},
                        "visible": True,
                        **info,
                    }
                )
            elif op == "click":
                tx, ty = int(cmd["x"]), int(cmd["y"])
                info = do_click(
                    tx,
                    ty,
                    int(cmd.get("button") or 1),
                    bool(cmd.get("double")),
                    cmd.get("durationMs"),
                    cmd.get("wid"),
                )
                ms = info.get("durationMs", 0)
                respond(
                    {
                        "ok": True,
                        "pos": {"x": pos[0], "y": pos[1]},
                        "visible": True,
                        "durationMs": ms,
                        **info,
                    }
                )
            elif op == "quit":
                respond({"ok": True, "bye": True})
                break
            else:
                respond({"ok": False, "error": f"cmd desconhecido: {op}"})
        except Exception as e:
            respond({"ok": False, "error": str(e)[:300]})
    try:
        win.destroy()
        disp.close()
    except Exception:
        pass


if __name__ == "__main__":
    main()
