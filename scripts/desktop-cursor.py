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
ARROW = [
    (5, 3),
    (5, 25),
    (12, 19),
    (16, 27),
    (20, 26),
    (16, 18),
    (23, 18),
]  # path original do ubrowser (escala 34/26)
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
        -100,
        -100,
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
        -100,
        -100,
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

    def focus_id():
        try:
            f = disp.get_input_focus().focus
            return f.id if f else None
        except Exception:
            return None

    def restore_focus(prev_id, target_win):
        # Alguns WMs/apps ativam a janela ao receber botão (mesmo sintético): devolve
        # foco e pilha ao dono imediatamente — a janela dele nunca fica para trás.
        if not prev_id or prev_id <= 1:
            return False
        try:
            cur = disp.get_input_focus().focus
            if cur is not None and cur.id == prev_id:
                return False
            prev = disp.create_resource_object("window", prev_id)
            prev.set_input_focus(X.RevertToParent, X.CurrentTime)
            if target_win is not None and target_win.id != prev_id:
                try:
                    target_win.configure(sibling=prev, stack_mode=X.Below)
                except Exception:
                    pass
            disp.flush()
            return True
        except Exception:
            return False

    place_count = [0]

    def place(x, y):
        # Guarda final: ponto sob a moldura do dono nunca é desenhado — nem por
        # engano de quem chamou (rect relido agora, a cada frame).
        refresh_owner()
        if covered(x, y):
            park()
            return
        place_count[0] += 1
        if place_count[0] % 3 == 0:
            stack_below_active()
        win.configure(
            x=int(x) - cur_tip[0][0],
            y=int(y) - cur_tip[0][1],
            width=W,
            height=H,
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

    def stack_below_active():
        # A seta/pulso ficam imediatamente abaixo da moldura da janela ativa do dono:
        # visíveis só quando ele expõe as janelas de trás (minimiza a dele p/ ver).
        try:
            f = disp.get_input_focus().focus
            if not f or f.id == win.id:
                return
            parent = f.query_tree().parent
            sib = parent if (parent is not None and parent.id == root.id) else f
            win.configure(sibling=sib, stack_mode=X.Below)
            pulse_win.configure(sibling=sib, stack_mode=X.Below)
            try:
                pg = sib.get_geometry()
                pa = sib.get_attributes()
                owner_track[0] = (
                    sib.id,
                    pg.x,
                    pg.y,
                    pg.width + 2 * pg.border_width,
                    pg.height + 2 * pg.border_width,
                    pa.map_state == X.IsViewable,
                )
            except Exception:
                pass
            disp.flush()
        except Exception as e:
            try:
                with open("/tmp/opencode/vcursor-debug.log", "a") as fh:
                    fh.write(f"stack_below_active: {e!r}\n")
            except Exception:
                pass

    def show():
        nonlocal visible
        stack_below_active()
        if not visible:
            # janela já nasce mapeada (fora da tela): só reposiciona — nunca remapeia
            visible = True
            place(pos[0], pos[1])
        track_owner(force=True)
        park() if covered(pos[0], pos[1]) else place(pos[0], pos[1]) if not covered(
            pos[0], pos[1]
        ) else park()

    owner_track = [None]
    focus_track = [None]

    def rect_for_id(wid_int):
        hit = find_by_id(wid_int)
        if not hit:
            return None
        w, ox, oy = hit
        try:
            parent = w.query_tree().parent
            if parent is not None and parent.id == root.id:
                phit = find_by_id(parent.id)
                if phit:
                    pw, pox, poy = phit
                    pg = pw.get_geometry()
                    pat = pw.get_attributes()
                    return (
                        wid_int,
                        pox,
                        poy,
                        pg.width + 2 * pg.border_width,
                        pg.height + 2 * pg.border_width,
                        pat.map_state == X.IsViewable,
                        pw,
                        True,
                    )
        except Exception:
            pass
        g = w.get_geometry()
        at = w.get_attributes()
        return (
            wid_int,
            ox,
            oy,
            g.width + 2 * g.border_width,
            g.height + 2 * g.border_width,
            at.map_state == X.IsViewable,
            w,
            False,
        )

    def track_owner(force=False):
        # Janela principal do dono (fixa por id nesta ação); minimizada -> map_state
        # falso e ela deixa de cobrir (seta volta a aparecer atrás dela).
        try:
            cur = owner_track[0]
            fid = cur[0] if (cur and not force) else focus_id()
            if not fid:
                owner_track[0] = None
                return
            owner_track[0] = rect_for_id(fid)
        except Exception:
            pass

    def covered(x, y):
        # Cobre se o ponto estiver sob a janela principal OU sob a focada agora —
        # foco trocado no meio do glide nunca expõe a seta por cima.
        for t in (owner_track[0], focus_track[0]):
            if t and t[5] and t[1] <= x < t[1] + t[3] and t[2] <= y < t[2] + t[4]:
                return True
        return False

    def refresh_owner():
        try:
            fid = focus_id()
            if fid and (not focus_track[0] or focus_track[0][0] != fid):
                r = rect_for_id(fid)
                if r:
                    focus_track[0] = r
        except Exception:
            pass
        t = owner_track[0]
        if t and len(t) > 7 and t[7] and t[6] is not None:
            try:
                g = t[6].get_geometry()
                at = t[6].get_attributes()
                owner_track[0] = (
                    t[0],
                    g.x,
                    g.y,
                    g.width + 2 * g.border_width,
                    g.height + 2 * g.border_width,
                    at.map_state == X.IsViewable,
                    t[6],
                    True,
                )
                return
            except Exception:
                pass
        track_owner()

    def park():
        try:
            win.configure(x=-100, y=-100, width=W, height=H)
            disp.flush()
        except Exception:
            pass

    def glide(tx, ty, duration_ms=None, style=None, show_cursor=False):
        sx, sy = pos
        dist = math.hypot(tx - sx, ty - sy)
        if duration_ms is None:
            duration_ms = max(180, min(900, 120 + dist * 0.35))
        steps = max(1, int(duration_ms / 16))
        if show_cursor:
            show()
        else:
            park()
        track_owner(force=True)
        parked = not show_cursor
        for i in range(1, steps + 1):
            t = i / steps
            ease = (
                t if style == "linear" else 1 - (1 - t) ** 3
            )  # cubic-out = glide do navegador
            nx = round(sx + (tx - sx) * ease)
            ny = round(sy + (ty - sy) * ease)
            if i % 6 == 0 or i == steps:
                track_owner()
                set_shape(shape_for(nx, ny))
                stack_below_active()
            refresh_owner()
            if covered(nx, ny) or not show_cursor:
                if not parked:
                    park()
                    parked = True
            else:
                place(nx, ny)
                parked = False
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

    def pulse(cx, cy, show_cursor=False):
        if not show_cursor:
            return
        stack_below_active()
        track_owner()
        if covered(cx, cy):
            return  # pulso atrás da janela do dono: nem desenhado por cima
        # anel lime expandindo e apagando — equivalente visual ao ubPulse do navegador
        prev = []
        try:
            for i in range(18):
                refresh_owner()
                if covered(cx, cy):
                    break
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
                )
                if i == 0:
                    stack_below_active()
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
            pulse_win.configure(x=-100, y=-100, width=64, height=64)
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

    def do_hover(tx, ty, duration_ms=None, dwell_ms=900, wid=None, show_cursor=False):
        # REGRA DO DONO: nunca mover o cursor real. Hover sintético completo:
        # EnterNotify forjado + MotionNotify repetido na pausa + LeaveNotify no fim —
        # é a sequência que faz widget mudar cor/tamanho como com o cursor real.
        real_before = real_pointer()
        prev_focus = focus_id()
        ms = glide(tx, ty, duration_ms, show_cursor=show_cursor)
        hit = find_by_id(int(wid, 16)) if wid else None
        target, ox, oy = hit if hit else find_target(tx, ty)
        set_shape(shape_for(tx, ty))
        place(pos[0], pos[1]) if not covered(pos[0], pos[1]) else park()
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
        restored = restore_focus(prev_focus, target)
        real_after = real_pointer()
        return {
            "method": "xsend-enter-motion-hover",
            "durationMs": ms,
            "dwellMs": dwell,
            "target": {"id": hex(target.id), "title": win_title(target)},
            "realBefore": real_before,
            "realAfter": real_after,
            "realMoved": real_before != real_after,
            "focusRestored": restored,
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

    def capture_frame(wid_str, out):
        # Frame (embed) dentro da janela: mesmo pixmap do servidor via Composite,
        # recortado no retângulo do frame — sem precisar da árvore AX.
        hit = find_by_id(int(wid_str, 16)) if wid_str else None
        if not hit:
            raise ValueError("frame não encontrado: " + str(wid_str))
        w, ox, oy = hit
        g = w.get_geometry()
        return capture_window(wid_str, out)

    def do_drag(
        tx, ty, tx2, ty2, button, duration_ms=None, wid=None, show_cursor=False
    ):
        # drag sintético: press + MotionNotify com máscara do botão ao longo do trajeto
        # + release (seleção/arraste em apps que aceitam XSendEvent). Real intocado.
        real_before = real_pointer()
        prev_focus = focus_id()
        ms = glide(tx, ty, duration_ms, show_cursor=show_cursor)
        set_shape(shape_for(tx, ty))
        place(pos[0], pos[1]) if not covered(pos[0], pos[1]) else park()
        hit = find_by_id(int(wid, 16)) if wid else None
        target, ox, oy = hit if hit else find_target(tx, ty)
        send_button(target, ox, oy, tx, ty, button, True)
        time.sleep(0.08)
        steps = 24
        sx, sy = tx, ty
        track_owner()
        dparked = False
        for i in range(1, steps + 1):
            t = i / steps
            ease = 1 - (1 - t) ** 3
            nx = round(sx + (tx2 - sx) * ease)
            ny = round(sy + (ty2 - sy) * ease)
            if i % 6 == 0 or i == steps:
                track_owner()
                set_shape(shape_for(nx, ny))
                stack_below_active()
            refresh_owner()
            if covered(nx, ny) or not show_cursor:
                if not dparked:
                    park()
                    dparked = True
            else:
                place(nx, ny)
                dparked = False
            tgt, tox, toy = find_target(nx, ny)
            send_motion(tgt, tox, toy, nx, ny, state=(0x100 << (button - 1)))
            if i < steps:
                time.sleep(0.016)
        pos[0], pos[1] = int(tx2), int(ty2)
        tgt, tox, toy = find_target(tx2, ty2)
        send_button(tgt, tox, toy, tx2, ty2, button, False)
        pulse(tx2, ty2, show_cursor)
        restored = restore_focus(prev_focus, target)
        real_after = real_pointer()
        return {
            "method": "xsend-drag",
            "durationMs": ms,
            "target": {"id": hex(target.id), "title": win_title(target)},
            "realBefore": real_before,
            "realAfter": real_after,
            "realMoved": real_before != real_after,
            "focusRestored": restored,
        }

    def do_scroll(tx, ty, dy, duration_ms=None, wid=None, show_cursor=False):
        # scroll sintético: Button4/5 repetidos na janela sob a seta
        real_before = real_pointer()
        prev_focus = focus_id()
        ms = glide(tx, ty, duration_ms, show_cursor=show_cursor)
        set_shape(shape_for(tx, ty))
        place(pos[0], pos[1]) if not covered(pos[0], pos[1]) else park()
        hit = find_by_id(int(wid, 16)) if wid else None
        target, ox, oy = hit if hit else find_target(tx, ty)
        btn = 4 if dy < 0 else 5
        reps = max(1, min(abs(int(dy)), 50))
        for _ in range(reps):
            send_button(target, ox, oy, tx, ty, btn, True)
            time.sleep(0.02)
            send_button(target, ox, oy, tx, ty, btn, False)
            time.sleep(0.02)
        restored = restore_focus(prev_focus, target)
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
            "focusRestored": restored,
        }

    def do_click(tx, ty, button, double, duration_ms=None, wid=None, show_cursor=False):
        # REGRA DO DONO: nunca mover o cursor real — clique sintético (XSendEvent)
        # na janela sob a seta virtual, após o glide desenhado até o alvo.
        real_before = real_pointer()
        prev_focus = focus_id()
        ms = glide(tx, ty, duration_ms, show_cursor=show_cursor)
        hit = find_by_id(int(wid, 16)) if wid else None
        target, ox, oy = hit if hit else find_target(tx, ty)
        set_shape(shape_for(tx, ty))
        place(pos[0], pos[1]) if not covered(pos[0], pos[1]) else park()
        reps = 2 if double else 1
        for k in range(reps):
            send_button(target, ox, oy, tx, ty, button, True)
            time.sleep(0.06)
            send_button(target, ox, oy, tx, ty, button, False)
            if k + 1 < reps:
                time.sleep(0.15)
        pulse(tx, ty, show_cursor)
        restored = restore_focus(prev_focus, target)
        real_after = real_pointer()
        return {
            "method": "xsend-overlay-click",
            "durationMs": ms,
            "target": {"id": hex(target.id), "title": win_title(target)},
            "realBefore": real_before,
            "realAfter": real_after,
            "realMoved": real_before != real_after,
            "focusRestored": restored,
        }

    def respond(obj):
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()

    try:
        # nascem UNMAPPED fora da tela: map só já estacionadas — sem flash no centro
        win.configure(x=-100, y=-100, width=W, height=H)
        pulse_win.configure(x=-100, y=-100, width=64, height=64)
        win.map()
        pulse_win.map()
        disp.flush()
        stack_below_active()
        park_all()
    except Exception:
        pass

    def park_all():
        try:
            win.configure(x=-100, y=-100, width=W, height=H)
            pulse_win.configure(x=-100, y=-100, width=64, height=64)
            disp.flush()
        except Exception:
            pass

    # auto-hide: seta parada por >1,5s some sozinha (não fica por cima atrapalhando
    # quem está digitando); o watchdog só age com o loop principal bloqueado no stdin.
    last_act = [time.time()]

    def watchdog():
        nonlocal visible
        while True:
            time.sleep(0.4)
            if visible and time.time() - last_act[0] > 1.5:
                try:
                    win.configure(x=-100, y=-100, width=W, height=H)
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
                win.configure(x=-100, y=-100, width=W, height=H)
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
                ms = glide(
                    tx,
                    ty,
                    cmd.get("durationMs"),
                    cmd.get("style"),
                    cmd.get("show", True),
                )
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
                    cmd.get("show", True),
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
                info = capture_frame(str(cmd["wid"]), str(cmd["out"]))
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
                    cmd.get("show", True),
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
                    cmd.get("show", True),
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
