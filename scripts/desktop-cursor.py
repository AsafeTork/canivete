#!/usr/bin/env python3
"""Cursor virtual do desktop (X11): seta própria que desliza suave (ease cúbica, como
o cursor do navegador) e clica via XSendEvent SEM mover o cursor real do dono.
Protocolo: 1 JSON por linha no stdin -> 1 JSON por linha no stdout.
Requer python-xlib em ~/.local/share/canivete/pylib (instalado pela ferramenta)."""

import sys, os, json, time, math

sys.path.insert(0, os.path.expanduser("~/.local/share/canivete/pylib"))

from Xlib import X
from Xlib.display import Display
from Xlib.protocol import event as xevent
from Xlib.protocol.structs import Rectangle
from Xlib.ext import shape, xtest

# Mesmo desenho do cursor do navegador (extension/content.js ubShowCursor):
# seta SVG 34px, fill #c2ff3d, stroke #0b0b0b, glide cubic-bezier(.2,.8,.2,1).
W, H = 40, 40  # janela maior que a seta (34) p/ o halo caber sem clipar em fragmentos
TIP = (5, 3)  # ponta da seta dentro da janela (o clique mira aqui)
ARROW = [(5, 3), (5, 25), (12, 19), (16, 27), (20, 26), (16, 18), (23, 18)]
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

    # silhueta = a própria seta (halo escalado virava cacos verdes separados pelo contorno)
    mask_pm = root.create_pixmap(W, H, 1)
    mgc = mask_pm.create_gc(foreground=1)
    mask_pm.fill_poly(mgc, 1, X.CoordModeOrigin, ARROW)  # 1 = Nonconvex
    color_pm = root.create_pixmap(W, H, screen.root_depth)
    gc_lime = color_pm.create_gc(foreground=lime_px, background=black)
    color_pm.fill_poly(gc_lime, 1, X.CoordModeOrigin, ARROW)
    gc_out = color_pm.create_gc(foreground=black, background=lime_px, line_width=2)
    color_pm.poly_line(gc_out, X.CoordModeOrigin, ARROW + [ARROW[0]])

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
            x=int(x) - TIP[0], y=int(y) - TIP[1], width=W, height=H, stack_mode=X.Above
        )
        disp.flush()

    # Glide/clique com o cursor REAL via XTest: os apps veem motion/enter/button de
    # verdade (hover, foco, drag) — a seta desenhada sozinha não tem essa significância.
    try:
        XT_OPCODE = disp.query_extension(xtest.extname).major_opcode
    except Exception:
        XT_OPCODE = 132

    def fake_input(event_type, detail, x=0, y=0):
        # requests crus vão no _BaseDisplay (o wrapper Display não tem send_request)
        xtest.FakeInput(
            display=getattr(disp, "display", disp),
            opcode=XT_OPCODE,
            event_type=event_type,
            detail=detail,
            time=X.CurrentTime,
            root=root.id,
            x=int(x),
            y=int(y),
        )
        disp.flush()

    def glide_real(tx, ty, duration_ms=None):
        cur = real_pointer()
        sx = cur["x"] if cur["x"] is not None else pos[0]
        sy = cur["y"] if cur["y"] is not None else pos[1]
        dist = math.hypot(tx - sx, ty - sy)
        if duration_ms is None:
            duration_ms = max(180, min(900, 120 + dist * 0.35))
        steps = max(1, int(duration_ms / 16))
        for i in range(1, steps + 1):
            t = i / steps
            ease = 1 - (1 - t) ** 3
            fake_input(
                X.MotionNotify,
                0,
                round(sx + (tx - sx) * ease),
                round(sy + (ty - sy) * ease),
            )
            if i < steps:
                time.sleep(0.016)
        return int(duration_ms)

    def show():
        nonlocal visible
        if not visible:
            win.map()
            visible = True
        place(pos[0], pos[1])

    def glide(tx, ty, duration_ms=None):
        sx, sy = pos
        dist = math.hypot(tx - sx, ty - sy)
        if duration_ms is None:
            duration_ms = max(180, min(900, 120 + dist * 0.35))
        steps = max(1, int(duration_ms / 16))
        show()
        for i in range(1, steps + 1):
            t = i / steps
            ease = 1 - (1 - t) ** 3  # cubic-out, mesma família do glide do navegador
            nx = round(sx + (tx - sx) * ease)
            ny = round(sy + (ty - sy) * ease)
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

    def do_hover(tx, ty, duration_ms=None, dwell_ms=900):
        # hover de verdade: glide real até o alvo, PAUSA (apps reagem: cor/underline/
        # tooltip), volta ao lugar do dono — a seta desenhada não gera esse efeito.
        nonlocal visible
        real_before = real_pointer()
        target, ox, oy = find_target(tx, ty)
        try:
            win.unmap()
            visible = False
            disp.flush()
        except Exception:
            pass
        dwell = max(0, min(int(dwell_ms or 0), 5000))
        try:
            ms = glide_real(tx, ty, duration_ms)
            if dwell:
                time.sleep(dwell / 1000.0)
        finally:
            if real_before["x"] is not None:
                try:
                    root.warp_pointer(real_before["x"], real_before["y"])
                    disp.flush()
                except Exception:
                    pass
            pos[0], pos[1] = int(tx), int(ty)
            show()
        real_after = real_pointer()
        return {
            "method": "xtest-glide-hover-restore",
            "durationMs": ms,
            "dwellMs": dwell,
            "target": {"id": hex(target.id), "title": win_title(target)},
            "realBefore": real_before,
            "realAfter": real_after,
            "realMoved": real_before != real_after,
        }

    def do_click(tx, ty, button, double, duration_ms=None):
        nonlocal visible
        real_before = real_pointer()
        target, ox, oy = find_target(tx, ty)
        # durante o glide real, esconde a seta desenhada (sem cursor duplicado na tela)
        try:
            win.unmap()
            visible = False
            disp.flush()
        except Exception:
            pass
        ms = 0
        try:
            ms = glide_real(tx, ty, duration_ms)
            reps = 2 if double else 1
            for k in range(reps):
                fake_input(X.ButtonPress, button)
                time.sleep(0.06)
                fake_input(X.ButtonRelease, button)
                if k + 1 < reps:
                    time.sleep(0.15)
            pulse(tx, ty)
        finally:
            # devolve o cursor real exatamente ao lugar onde o dono o deixou (mesmo em erro)
            if real_before["x"] is not None:
                try:
                    root.warp_pointer(real_before["x"], real_before["y"])
                    disp.flush()
                except Exception:
                    pass
            pos[0], pos[1] = int(tx), int(ty)
            show()
        real_after = real_pointer()
        return {
            "method": "xtest-glide-click-restore",
            "durationMs": ms,
            "target": {"id": hex(target.id), "title": win_title(target)},
            "realBefore": real_before,
            "realAfter": real_after,
            "realMoved": real_before != real_after,
        }

    def respond(obj):
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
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
                ms = glide(tx, ty, cmd.get("durationMs"))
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
                info = do_hover(tx, ty, cmd.get("durationMs"), cmd.get("dwellMs", 900))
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
