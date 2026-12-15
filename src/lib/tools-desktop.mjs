// id: desk — controle do PC inteiro (X11/Wayland) e cursor virtual
import { spawnSync, spawn } from "node:child_process";
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir, homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { reg, devOut, exec } from "./ctx.mjs";

const KEY_RE = /^[A-Za-z0-9_+\-. ]{1,60}$/;

function procCmd(pid) {
  try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim(); } catch { return ""; }
}

function resolveX11() {
  const cands = [];
  if (process.env.DISPLAY) cands.push({ display: process.env.DISPLAY, auth: process.env.XAUTHORITY || "" });
  if (process.env.CANIVETE_UB_DISPLAY) cands.push({ display: process.env.CANIVETE_UB_DISPLAY, auth: process.env.CANIVETE_UB_XAUTH || "" });
  try {
    const xs = [];
    for (const d of readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      const m = procCmd(d).match(/(?:^|\/)(?:Xorg|Xvnc|Xvfb)\s+:(\d+)/);
      if (m) xs.push({ display: `:${m[1]}`, console: /-seat\s|vt\d+/.test(procCmd(d)) });
    }
    xs.sort((a, b) => (b.console ? 1 : 0) - (a.console ? 1 : 0));
    for (const x of xs) for (const auth of [process.env.XAUTHORITY || "", `/var/run/lightdm/root/${x.display}`, join(homedir(), ".Xauthority")]) {
      if (!cands.some((c) => c.display === x.display && c.auth === auth)) cands.push({ display: x.display, auth });
    }
  } catch {}
  cands.push({ display: ":0", auth: join(homedir(), ".Xauthority") });
  for (const c of cands) {
    try {
      if (spawnSync("wmctrl", ["-l"], { env: { ...process.env, DISPLAY: c.display, ...(c.auth ? { XAUTHORITY: c.auth } : {}) }, timeout: 3000 }).status === 0) return c;
    } catch {}
  }
  return cands[0] || { display: ":0", auth: "" };
}

let _sessionCache = null;
function sessionInfo(force = false) {
  if (_sessionCache && !force) return _sessionCache;
  const caps = {};
  for (const b of ["xdotool", "wmctrl", "scrot", "xclip", "ydotool", "wtype", "grim"]) {
    try { caps[b] = spawnSync("bash", ["-lc", `command -v ${b}`], { encoding: "utf8", timeout: 3000 }).status === 0; } catch { caps[b] = false; }
  }
  let info;
  if (process.env.WAYLAND_DISPLAY) info = { session: "wayland", display: process.env.WAYLAND_DISPLAY, auth: "", caps };
  else {
    const x = resolveX11();
    info = { session: caps.xdotool || caps.wmctrl ? "x11" : "unknown", display: x.display, auth: x.auth, caps };
  }
  _sessionCache = info;
  return info;
}

const xenv = (s) => ({ DISPLAY: s.display, ...(s.auth ? { XAUTHORITY: s.auth } : {}) });

// Cursor virtual (2º cursor, como o do navegador): helper X11 persistente
// (scripts/desktop-cursor.py) desenha a própria seta, desliza suave (ease cúbica) e
// clica via XSendEvent — o cursor real do dono nunca se move.
let vcChild = null, vcBuf = "", vcWaiter = null, vcChain = Promise.resolve();
function vcStart(s) {
  if (vcChild) return vcChild;
  const script = join(dirname(fileURLToPath(import.meta.url)), "../../scripts/desktop-cursor.py");
  const pylib = join(homedir(), ".local/share/canivete/pylib");
  const env = { ...process.env, DISPLAY: s.display, ...(s.auth ? { XAUTHORITY: s.auth } : {}), PYTHONPATH: [pylib, process.env.PYTHONPATH || ""].filter(Boolean).join(":") };
  const child = spawn("python3", [script], { env, stdio: ["pipe", "pipe", "pipe"] });
  vcChild = child; vcBuf = "";
  child.stdout.on("data", (d) => {
    vcBuf += d;
    let i;
    while ((i = vcBuf.indexOf("\n")) >= 0) {
      const line = vcBuf.slice(0, i).trim();
      vcBuf = vcBuf.slice(i + 1);
      if (!line) continue;
      try { const msg = JSON.parse(line); if (vcWaiter) { const w = vcWaiter; vcWaiter = null; w(msg); } } catch {}
    }
  });
  child.stderr.on("data", () => {});
  const reset = () => { if (vcChild === child) vcChild = null; if (vcWaiter) { const w = vcWaiter; vcWaiter = null; w({ ok: false, error: "helper do cursor virtual encerrou" }); } };
  child.on("close", reset);
  child.on("error", reset);
  return child;
}
function vcCall(s, cmd, timeoutMs = 20000) {
  const run = async () => {
    const child = vcStart(s);
    return await new Promise((resolve) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; resolve(v); } };
      const timer = setTimeout(() => done({ ok: false, error: `cursor virtual sem resposta em ${timeoutMs}ms` }), timeoutMs);
      vcWaiter = (msg) => { clearTimeout(timer); done(msg); };
      try { child.stdin.write(JSON.stringify(cmd) + "\n"); } catch (e) { clearTimeout(timer); done({ ok: false, error: String(e && e.message ? e.message : e) }); }
    });
  };
  const p = vcChain.then(run, run);
  vcChain = p.catch(() => {});
  return p;
}

async function geometry(s) {
  if (s.session !== "x11") return null;
  const r = await exec("xdotool", ["getdisplaygeometry"], { timeout: 8000, env: xenv(s) });
  if (r.code !== 0) return null;
  const [w, h] = (r.so || "").trim().split(/\s+/).map(Number);
  return Number.isFinite(w) && Number.isFinite(h) ? { width: w, height: h } : null;
}

function inBounds(geo, x, y) {
  return !geo || (Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x < geo.width && y < geo.height);
}

async function activeWindow(s) {
  if (s.session !== "x11") return null;
  const r = await exec("xdotool", ["getactivewindow", "getwindowname"], { timeout: 8000, env: xenv(s) });
  return r.code === 0 ? (r.so || "").trim().slice(0, 120) : null;
}

// id da janela por trecho do título (p/ windowactivate --sync: foco garantido na
// MESMA invocação do xdotool, sem correr o risco de digitar na janela do dono).
// Poll com teto: janela recém-aberta pode demorar a mapear sob carga.
async function findWindowIdWait(s, needle, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const id = await findWindowId(s, needle);
    if (id) return id;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, 400));
  }
}
// Janela ATIVA do dono (id numérico normalizado): alvo nela só com allowActive
// explícito — por padrão janela pré-existente não perde foco nem é sobreposta.
async function activeWindowId(s) {
  if (s.session !== "x11") return null;
  try {
    const r = await exec("xdotool", ["getactivewindow"], { timeout: 4000, env: xenv(s) });
    const raw = (r.so || "").trim();
    if (!raw) return null;
    const n = raw.startsWith("0x") ? parseInt(raw, 16) : parseInt(raw, 10);
    return Number.isFinite(n) ? String(n) : null;
  } catch { return null; }
}
// Janela principal do dono: a ativa na 1ª chamada de desktop da sessão do daemon
// (recapturada quando um activate a torna ativa). Alvo nela só com allowActive —
// mesmo se o foco tiver mudado de janela no meio do caminho.
let ownerMainId = null;
async function isProtectedWin(s, wid) {
  if (!wid) return false;
  const n = String(parseInt(wid, 16));
  if (ownerMainId && n === ownerMainId) return true;
  const actId = await activeWindowId(s);
  return !!actId && n === actId;
}
const activeGuardMsg = (wid) => `alvo é a janela principal/ativa do dono (${wid}) — mexer nela só com allowActive:true e pedido explícito do dono nesta ação; por padrão janela pré-existente não perde foco nem é sobreposta`;

async function findWindowId(s, needle) {
  if (s.session !== "x11" || !needle) return null;
  const r = await exec("wmctrl", ["-l"], { timeout: 8000, env: xenv(s) });
  if (r.code !== 0) return null;
  const n = String(needle).toLowerCase();
  for (const ln of String(r.so || "").split("\n")) {
    const m = ln.match(/^(0x[0-9a-fA-F]+)\s+.*?\s(\S.*?)\s*$/) || ln.match(/^(0x[0-9a-fA-F]+)\s+-?\d+\s+(.*)$/);
    if (m && m[2] && m[2].toLowerCase().includes(n)) return m[1];
  }
  return null;
}

// Catálogo de apps instalados (.desktop) — p/ reusar o que já está aberto antes de
// abrir janela nova (janela nova nasce na frente e rouba a cena por padrão).
function parseDesktopApps() {
  const dirs = ["/usr/share/applications", join(homedir(), ".local/share/applications"), "/var/lib/snapd/desktop/applications"];
  const apps = [];
  const seen = new Set();
  for (const dir of dirs) {
    let files = [];
    try { files = readdirSync(dir).filter((f) => f.endsWith(".desktop")).slice(0, 500); } catch { continue; }
    for (const f of files) {
      try {
        const p = join(dir, f);
        if (statSync(p).size > 131072) continue;
        const txt = readFileSync(p, "utf8");
        const entry = {};
        let inEntry = false;
        for (const ln of txt.split("\n")) {
          const t = ln.trim();
          if (t.startsWith("[")) { inEntry = t === "[Desktop Entry]"; continue; }
          if (!inEntry) continue;
          const eq = t.indexOf("=");
          if (eq > 0) entry[t.slice(0, eq)] = t.slice(eq + 1);
        }
        if (!entry.Name || entry.NoDisplay === "true" || entry.Hidden === "true") continue;
        const toks = [...String(entry.Exec || "").matchAll(/"([^"]+)"|(\S+)/g)].map((m) => m[1] || m[2]).filter(Boolean);
        let first = toks[0] || "";
        if (first === "env") first = toks.find((t) => !t.includes("=") && t !== "env") || "";
        const execBase = first.split("/").pop().replace(/\.desktop$/, "");
        const key = `${execBase}|${entry.Name.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        apps.push({
          name: entry.Name.slice(0, 80),
          exec: first.slice(0, 120),
          execBase,
          ...(entry.Icon ? { icon: entry.Icon.slice(0, 80) } : {}),
          categories: String(entry.Categories || "").split(";").filter(Boolean).slice(0, 6),
          terminal: entry.Terminal === "true",
        });
      } catch {}
    }
  }
  return apps.sort((a, b) => a.name.localeCompare(b.name));
}

async function listWindows(s) {
  if (s.session === "x11") {
    const r = await exec("wmctrl", ["-lG"], { timeout: 8000, env: xenv(s) });
    if (r.code === 0) {
      return (r.so || "").trim().split("\n").filter(Boolean).map((ln) => {
        const m = ln.match(/^(0x[0-9a-fA-F]+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/);
        return m ? { id: m[1], desktop: Number(m[2]), x: Number(m[3]), y: Number(m[4]), w: Number(m[5]), h: Number(m[6]), host: m[7], title: m[8].slice(0, 160) } : { raw: ln.slice(0, 160) };
      });
    }
  }
  return [];
}

reg("cv_desktop", {
  description: "Controla o PC inteiro do dono (X11/Wayland universal): status|windows|activate|screenshot|snapshot|click|move|drag|scroll|type|key|pointer|wait|vcursor-*. vcursor = 2º cursor virtual: desliza suave, muda de forma por contexto (I-beam no texto, setinhas na borda, seta na barra) e clica/arrasta/rola/faz hover (Enter+Motion) via XSendEvent SEM mover o cursor real do dono. snapshot = captura otimizada (janela ou tela, escala+JPEG, ms medido); screenshot = PNG tela cheia. Clique valida coordenadas. Ex: {action:\"vcursor-click\",x:960,y:540}.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["status", "windows", "apps", "activate", "screenshot", "snapshot", "click", "move", "drag", "scroll", "type", "key", "pointer", "wait", "vcursor-status", "vcursor-move", "vcursor-click", "vcursor-hover", "vcursor-drag", "vcursor-scroll", "vcursor-hide", "close-window", "open-app"], default: "status" },
      onlyRunning: { type: "boolean", description: "apps: listar só os que já têm janela aberta" },
      command: { type: "string", description: "open-app: binário a abrir (spawn direto, sem shell)" },
      args: { type: "array", items: { type: "string" }, description: "open-app: argumentos do comando" },
      minimize: { type: "boolean", default: true, description: "open-app: minimizar a janela nova e devolver o foco à anterior (default true)" },
      durationMs: { type: "number", description: "vcursor-*: duração do deslize suave (default proporcional à distância)" },
      wid: { type: "string", description: "snapshot: id da janela (0x...) p/ capturar SÓ ela, mesmo sobreposta" },
      focus: { type: "boolean", description: "type/key com window: true ativa a janela antes (rouba foco, opt-in); default false digita em segundo plano sem focar" },
      allowActive: { type: "boolean", description: "permite mexer na janela ATIVA do dono (alvo dela só com pedido explícito dele nesta ação); sem isto a tool recusa" },
      show: { type: "boolean", default: false, description: "vcursor-*: true mostra a seta virtual deslizando (só quando o dono quer ver); default false = silencioso, seta nunca aparece" },
      dwellMs: { type: "number", description: "vcursor-hover: pausa no alvo p/ apps reagirem ao hover (default 900, máx 5000)" },
      style: { type: "string", enum: ["ease", "linear"], description: "vcursor-move*: ease cúbica do navegador (default) ou linear contínuo" },
      width: { type: "number", description: "snapshot: largura alvo px (default 1280)" },
      format: { type: "string", enum: ["jpg", "png"], description: "snapshot: formato (default jpg)" },
      quality: { type: "number", description: "snapshot jpg: qualidade ffmpeg 1-31 menor=melhor (default 4)" },
      window: { type: "string", description: "activate/snapshot: \"focused\" ou trecho do título da janela" },
      x: { type: "number" }, y: { type: "number" }, x2: { type: "number" }, y2: { type: "number" },
      button: { type: "number", description: "1 esquerdo|2 meio|3 direito (click)" },
      double: { type: "boolean", description: "clique duplo (click)" },
      dy: { type: "number", description: "linhas de scroll (scroll; sinal = direção)" },
      text: { type: "string", description: "texto p/ type" },
      key: { type: "string", description: "tecla ou atalho xdotool (ex: Return, ctrl+s, alt+Tab)" },
      out: { type: "string", description: "arquivo do screenshot (default /tmp/canivete-desktop-<ts>.png)" },
      ms: { type: "number", description: "espera do wait (máx 10000)" },
    },
    required: [],
  },
  run: async (a = {}) => {
    const t0 = Date.now();
    const action = a.action || "status";
    const s = sessionInfo(action === "status"); // status re-sonda; o resto usa cache (era ~300ms/call)
    if (s.session === "x11" && !ownerMainId) { try { ownerMainId = await activeWindowId(s); } catch {} }
    const fail = (summary, data = {}) => devOut({ status: "error", summary, data: { action, session: s.session, ...data }, telemetry: { execution_time_ms: Date.now() - t0 } });
    try {
      if (action === "status") {
        const [geo, active, wins] = await Promise.all([geometry(s), activeWindow(s), listWindows(s)]);
        return devOut({
          summary: `desktop ${s.session} (${s.display})${geo ? ` ${geo.width}x${geo.height}` : ""} — ${wins.length} janela(s)${active ? `, ativa: ${active}` : ""}`,
          data: { action, session: s.session, display: s.display, geometry: geo, activeWindow: active, windows: wins.length, capabilities: s.caps },
          telemetry: { execution_time_ms: Date.now() - t0 },
        });
      }
      if (action === "windows") {
        const wins = await listWindows(s);
        return devOut({ summary: `${wins.length} janela(s) no desktop ${s.session}`, data: { action, session: s.session, windows: wins }, telemetry: { execution_time_ms: Date.now() - t0 } });
      }
      if (action === "apps") {
        const installed = parseDesktopApps();
        const wins = await listWindows(s);
        const winInfo = [];
        for (const w of wins.slice(0, 30)) {
          let cls = "";
          if (s.session === "x11" && s.caps.xdotool && w.id) {
            try { const r = await exec("xdotool", ["getwindowclassname", String(w.id)], { timeout: 4000, env: xenv(s) }); cls = (r.so || "").trim(); } catch {}
          }
          winInfo.push({ ...w, class: cls });
        }
        const apps = installed.map((a) => {
          const eb = (a.execBase || "").toLowerCase();
          const ws = winInfo.filter((w) => {
            const c = String(w.class || "").toLowerCase();
            const t = String(w.title || "").toLowerCase();
            return (c && eb && (c.includes(eb) || eb.includes(c))) || t.includes(a.name.toLowerCase());
          });
          return { ...a, running: ws.length > 0, windows: ws.map((w) => ({ id: w.id, title: w.title })) };
        });
        const running = apps.filter((a) => a.running);
        const shown = a.onlyRunning ? running : apps;
        return devOut({
          summary: `${apps.length} app(s) instalado(s), ${running.length} com janela aberta${running.length ? ` (${running.map((a) => a.name).slice(0, 8).join(", ")}${running.length > 8 ? "…" : ""})` : ""} — REUSE as abertas; janela nova nasce na frente por padrão`,
          data: { action, totalInstalled: apps.length, totalRunning: running.length, apps: shown.slice(0, 300) },
          telemetry: { execution_time_ms: Date.now() - t0 },
        });
      }
      if (action === "pointer") {
        if (s.session !== "x11" || !s.caps.xdotool) return fail(`pointer exige X11+xdotool (sessão ${s.session})`, { capabilities: s.caps });
        const r = await exec("xdotool", ["getmouselocation", "--shell"], { timeout: 8000, env: xenv(s) });
        if (r.code !== 0) return fail(`getmouselocation falhou: ${(r.se || "").trim().slice(0, 160)}`);
        const get = (k) => { const m = (r.so || "").match(new RegExp(`${k}=(\\d+)`)); return m ? Number(m[1]) : null; };
        return devOut({ summary: `cursor em (${get("X")},${get("Y")})`, data: { action, x: get("X"), y: get("Y") }, telemetry: { execution_time_ms: Date.now() - t0 } });
      }
      if (action === "wait") {
        const ms = Math.min(Math.max(Number(a.ms) || 500, 0), 10000);
        await new Promise((r) => setTimeout(r, ms));
        return devOut({ summary: `esperou ${ms}ms`, data: { action, waitedMs: ms }, telemetry: { execution_time_ms: Date.now() - t0 } });
      }
      if (action === "screenshot") {
        const out = a.out ? String(a.out) : join(tmpdir(), `canivete-desktop-${Date.now().toString(36)}.png`);
        let r;
        if (s.session === "x11" && s.caps.scrot) r = await exec("scrot", [out], { timeout: 20000, env: xenv(s) });
        else if (s.session === "wayland" && s.caps.grim) r = await exec("grim", [out], { timeout: 20000 });
        else return fail(`screenshot indisponível nesta sessão (${s.session}) — instale scrot (X11) ou grim (Wayland)`, { capabilities: s.caps });
        if (r.code !== 0 || !existsSync(out)) return fail(`screenshot falhou: ${(r.se || r.error || "sem arquivo").trim().slice(0, 200)}`);
        return devOut({ summary: `screenshot do desktop (${s.session}) salvo`, data: { action, file: out }, telemetry: { execution_time_ms: Date.now() - t0 } });
      }
      if (action === "snapshot") {
        const started = Date.now();
        const width = Math.min(Math.max(Math.round(Number(a.width) || 1280), 160), 3840);
        const fmt = a.format === "png" ? "png" : "jpg";
        const quality = Math.min(Math.max(Math.round(Number(a.quality) || 4), 1), 31);
        const ts = Date.now().toString(36);
        const rawPng = join(tmpdir(), `canivete-snap-raw-${ts}.png`);
        const out = a.out ? String(a.out) : join(tmpdir(), `canivete-snap-${ts}.${fmt}`);
        // Caminho rápido (medido: ~75ms vs ~420ms do PNG+ffmpeg): scrot já captura em
        // JPEG e gera o thumbnail escalado num processo só. Vale p/ tela cheia em jpg.
        if (s.session === "x11" && s.caps.scrot && fmt === "jpg" && !a.window && !a.wid) {
          const geo0 = await geometry(s);
          const pct = geo0 ? Math.min(100, Math.max(1, Math.round((width * 100) / geo0.width))) : 100;
          const scrotQ = Math.min(98, Math.max(30, 100 - (quality - 1) * 3));
          const args = ["-p", "-z", "--format", "jpg", "-q", String(scrotQ)];
          if (pct < 100) args.push("-t", String(pct)); // scrot quer inteiro pelado ("67"), % quebra
          args.push(out);
          const r = await exec("scrot", args, { timeout: 20000, env: xenv(s) });
          if (r.code === 0 && existsSync(out)) {
            const final = pct < 100 ? out.replace(/\.jpg$/, "-thumb.jpg") : out;
            if (existsSync(final)) {
              const bytes = statSync(final).size;
              const ms = Date.now() - started;
              return devOut({ summary: `snapshot otimizado jpg ${width}px ${bytes}B em ${ms}ms (scrot direto c/ thumbnail) → ${final}`, data: { action, file: final, bytes, ms, width, format: fmt, session: s.session, optimized: "scrot-jpeg-thumb" }, telemetry: { execution_time_ms: Date.now() - t0 } });
            }
          }
        }
        let shot = null;
        if (s.session === "x11" && s.caps.scrot) {
          const baseArgs = [];
          if (a.wid && !/^0x[0-9a-fA-F]+$/.test(String(a.wid))) return fail(`wid inválido: ${String(a.wid).slice(0, 40)} (use o id 0x... de cv_desktop windows)`);
          if (a.wid) {
            // janela sobreposta: scrot -w devolve quem está por cima; o caminho certo é
            // o pixmap do servidor via Composite (helper, redirect temporário+restaura)
            const r = await vcCall(s, { cmd: "capture", wid: String(a.wid), out: rawPng }, 30000);
            shot = r.ok ? { code: 0, se: "" } : { code: 1, se: r.error || "capture composite falhou" };
          } else {
            if (a.window === "focused") baseArgs.push("-u");
            else if (a.window) {
              const wins = await listWindows(s);
              const hit = wins.find((w) => String(w.title || "").toLowerCase().includes(String(a.window).toLowerCase()));
              if (hit && Number.isFinite(hit.x)) baseArgs.push("-a", `${hit.x},${hit.y},${hit.w},${hit.h}`);
            }
            shot = await exec("scrot", ["--pointer", ...baseArgs, rawPng], { timeout: 20000, env: xenv(s) });
            if (shot.code !== 0) shot = await exec("scrot", [...baseArgs, rawPng], { timeout: 20000, env: xenv(s) });
            if (shot.code !== 0 && baseArgs.length) shot = await exec("scrot", [rawPng], { timeout: 20000, env: xenv(s) });
          }
        } else if (s.session === "wayland" && s.caps.grim) {
          shot = await exec("grim", [rawPng], { timeout: 20000 });
        } else return fail(`snapshot indisponível nesta sessão (${s.session}) — instale scrot (X11) ou grim (Wayland)`, { capabilities: s.caps });
        if (!shot || shot.code !== 0 || !existsSync(rawPng)) return fail(`snapshot falhou na captura: ${String((shot && (shot.se || shot.error)) || "sem arquivo").trim().slice(0, 200)}`);
        const encArgs = ["-hide_banner", "-loglevel", "error", "-i", rawPng, "-vf", `scale='min(${width},iw)':-2`];
        if (fmt === "jpg") encArgs.push("-qscale:v", String(quality));
        encArgs.push("-y", out);
        const enc = await exec("ffmpeg", encArgs, { timeout: 30000 });
        if (enc.code !== 0 || !existsSync(out)) return fail(`snapshot falhou ao escalar/codificar: ${String(enc.se || "").trim().slice(0, 200)} (raw: ${rawPng})`);
        const bytes = statSync(out).size;
        const ms = Date.now() - started;
        return devOut({ summary: `snapshot otimizado ${fmt} ${width}px ${bytes}B em ${ms}ms${a.window ? ` (janela: ${a.window})` : ""} → ${out}`, data: { action, file: out, rawFile: rawPng, bytes, ms, width, format: fmt, session: s.session }, telemetry: { execution_time_ms: Date.now() - t0 } });
      }
      if (action === "activate") {
        if (!a.window) return fail("activate exige window (trecho do título)");
        if (s.session !== "x11") return fail(`activate exige X11/wmctrl (sessão ${s.session})`);
        const r = await exec("wmctrl", ["-a", String(a.window)], { timeout: 8000, env: xenv(s) });
        if (r.code !== 0) return fail(`janela "${a.window}" não ativada (sem match ou wmctrl falhou)`);
        const active = await activeWindow(s);
        try { const nid = await activeWindowId(s); if (nid) ownerMainId = nid; } catch {}
        return devOut({ summary: `janela ativada: ${active || a.window}`, data: { action, activeWindow: active }, telemetry: { execution_time_ms: Date.now() - t0 } });
      }
      if (action === "close-window") {
        // Fecha via WM_DELETE (wmctrl -c) — o equivalente sem mouse ao botão X, que o
        // clique sintético não aciona (xfwm4 ignora ButtonPress forjado na moldura).
        if (!a.window) return fail("close-window exige window (trecho do título ou id 0x...)");
        if (s.session !== "x11") return fail(`close-window exige X11/wmctrl (sessão ${s.session})`);
        const wid = /^0x[0-9a-fA-F]+$/.test(String(a.window)) ? String(a.window) : await findWindowIdWait(s, a.window, 3000);
        if (!wid) return fail(`janela "${a.window}" não encontrada em 3s — nada fechado`);
        const args = ["-i", "-c", wid];
        const r = await exec("wmctrl", args, { timeout: 8000, env: xenv(s) });
        if (r.code !== 0) return fail(`janela "${a.window}" não fechada (sem match ou wmctrl falhou)`);
        // poll curto: pode sumir na hora ou abrir diálogo (não-salvo) — reporta sem insistir
        let gone = false;
        for (let i = 0; i < 5 && !gone; i++) {
          const wins = await listWindows(s);
          gone = !wins.some((w) => String(w.title || "").toLowerCase().includes(String(a.window).toLowerCase()));
          if (!gone) await new Promise((res) => setTimeout(res, 300));
        }
        return devOut({ summary: gone ? `janela "${a.window}" fechada via WM_DELETE (sem tocar no cursor)` : `WM_DELETE enviado p/ "${a.window}" mas a janela segue aberta (diálogo de confirmação?) — feche pelo diálogo, não pelo cursor real`, data: { action, window: a.window, closed: gone }, telemetry: { execution_time_ms: Date.now() - t0 } });
      }
      if (action === "open-app") {
        // Janela nova nasce na frente por padrão (X11): o melhor possível é abrir,
        // minimizar no primeiro poll e devolver o foco à janela anterior na mesma
        // operação — flash de ~1 frame em vez de janela plantada na frente.
        if (s.session !== "x11") return fail(`open-app exige X11 (sessão ${s.session})`);
        const cmd = String(a.command || "").trim();
        if (!cmd || /[;&|$`<>\\]/.test(cmd)) return fail("open-app exige command sem metacaracteres de shell (spawn direto, sem shell)");
        const rawArgs = Array.isArray(a.args) ? a.args.map(String).slice(0, 20) : [];
        const isChrome = /chrom(e|ium)/i.test(cmd);
        const finalArgs = isChrome && !rawArgs.includes("--start-minimized") ? ["--start-minimized", ...rawArgs] : rawArgs;
        const prevActive = await activeWindow(s);
        let prevId = null;
        try { const pr = await exec("xdotool", ["getactivewindow"], { timeout: 4000, env: xenv(s) }); prevId = (pr.so || "").trim() || null; } catch {}
        let beforeIds = new Set();
        try { beforeIds = new Set((await listWindows(s)).map((w) => w.id).filter(Boolean)); } catch {}
        // Caça-janela desde ANTES do spawn: poll de ~5ms no _NET_CLIENT_LIST e
        // hide+below no ato em que a janela nova surge — antes ela mapeava na
        // frente e só voltava depois (flash visível repetido, medido pelo dono).
        let wid = null;
        let pollBusy = false;
        const hideWid = async (id) => { try { await exec("bash", ["-lc", `wmctrl -i -b add,hidden -r ${id} && wmctrl -i -b add,below -r ${id}`], { timeout: 4000, env: xenv(s) }); } catch {} };
        const poller = setInterval(() => {
          if (pollBusy || wid) return;
          pollBusy = true;
          exec("xprop", ["-root", "_NET_CLIENT_LIST"], { timeout: 2000, env: xenv(s) }).then(async (r) => {
            try {
              const ids = (String(r.so || "").match(/0x[0-9a-fA-F]+/g) || []).map((x) => x.toLowerCase());
              const nw = ids.find((id) => ![...beforeIds].some((b) => String(b).toLowerCase() === id));
              if (nw && !wid) { wid = nw; await hideWid(nw); }
            } catch {} finally { pollBusy = false; }
          }).catch(() => { pollBusy = false; });
        }, 5);
        poller.unref?.();
        let pid = null;
        try {
          const ch = spawn(cmd, finalArgs, { detached: true, stdio: "ignore", env: { ...process.env, ...xenv(s) } });
          ch.once("error", () => {});
          ch.unref();
          pid = ch.pid;
        } catch (e) { clearInterval(poller); return fail(`open-app falhou ao iniciar "${cmd}": ${e.message}`); }
        const dl = Date.now() + 6000;
        while (Date.now() < dl && !wid) {
          try {
            const r = await exec("xdotool", ["search", "--pid", String(pid)], { timeout: 3000, env: xenv(s) });
            wid = (r.so || "").trim().split("\n")[0] || null;
            if (wid) await hideWid(wid);
          } catch {}
          // Reuso (Chrome já aberto): o pid é o launcher que morre — a janela nova
          // é a que aparece no diff de janelas desde antes do spawn.
          if (!wid) {
            try { const nw = (await listWindows(s)).find((w) => w.id && !beforeIds.has(w.id)); if (nw) { wid = nw.id; await hideWid(wid); } } catch {}
          }
          if (!wid) await new Promise((res) => setTimeout(res, 50));
        }
        clearInterval(poller);
        let minimized = false;
        if (wid && a.minimize !== false) {
          try { const r = await exec("wmctrl", ["-i", "-b", "add,hidden", "-r", wid], { timeout: 4000, env: xenv(s) }); minimized = r.code === 0; } catch {}
          // destaque secundário desde a abertura: abaixo da janela ativa do dono
          if (prevId) { try { await exec("wmctrl", ["-i", "-b", "add,below", "-r", wid], { timeout: 4000, env: xenv(s) }); } catch {} }
        }
        if (prevId) { try { await exec("wmctrl", ["-i", "-a", prevId], { timeout: 4000, env: xenv(s) }); } catch {} }
        // Verificação pós-restore: ativação atrasada da janela nova (raça X11
        // medida: Chrome reusado e Mousepad subiam mesmo minimizando) — se outra
        // janela assumiu, minimiza a nossa e devolve o foco. Vigia os 2s inteiros
        // (sair no 1º check correto era o bug: a ativação chega depois).
        if (prevId && a.minimize !== false) {
          const dl2 = Date.now() + 2000;
          let restores = 0;
          while (Date.now() < dl2) {
            const nowId = await activeWindowId(s);
            if (nowId && nowId !== String(parseInt(prevId, 10))) {
              if (wid) { try { await exec("wmctrl", ["-i", "-b", "add,hidden", "-r", wid], { timeout: 4000, env: xenv(s) }); } catch {} }
              try { await exec("wmctrl", ["-i", "-a", prevId], { timeout: 4000, env: xenv(s) }); } catch {}
              if (++restores >= 3) break; // dono alternando na mão: a troca manual dele vence
            }
            await new Promise((res) => setTimeout(res, 150));
          }
        }
        const active = await activeWindow(s);
        return devOut({
          summary: `app aberto em segundo plano: ${cmd} pid=${pid}${wid ? ` janela=${wid}` : " (janela ainda não mapeou)"}${minimized ? " minimizada" : ""} — ativa continua: ${active || prevActive || "?"} (flash inevitável do 1º frame; reuso de janela aberta dispensa abrir)`,
          data: { action, pid, wid, minimized, activeWindow: active, command: cmd },
          telemetry: { execution_time_ms: Date.now() - t0 },
        });
      }
      if (action.startsWith("vcursor-")) {
        if (s.session !== "x11") return fail(`cursor virtual exige X11 (sessão ${s.session}); em Wayland o cursor é do compositor`, { capabilities: s.caps });
        const dur = Number.isFinite(Number(a.durationMs)) && a.durationMs !== undefined ? Math.min(Math.max(Math.round(Number(a.durationMs)), 0), 3000) : undefined;
        if (action === "vcursor-status" || action === "vcursor-hide") {
          const r = await vcCall(s, { cmd: action === "vcursor-hide" ? "hide" : "status" });
          if (!r.ok) return fail(`cursor virtual indisponível: ${r.error || "?"} (python-xlib em ~/.local/share/canivete/pylib)`);
          return devOut({ summary: `cursor virtual em (${r.pos.x},${r.pos.y})${r.visible ? " visível" : " oculto"} — cursor real em (${r.real.x},${r.real.y}) intocado`, data: { action, pos: r.pos, visible: !!r.visible, real: r.real }, telemetry: { execution_time_ms: Date.now() - t0 } });
        }
        const geo = await geometry(s);
        const vx = Math.round(Number(a.x)), vy = Math.round(Number(a.y));
        if (!Number.isFinite(vx) || !Number.isFinite(vy)) return fail(`${action} exige x e y`);
        if (!inBounds(geo, vx, vy)) return fail(`coordenada (${vx},${vy}) fora do display ${geo ? `${geo.width}x${geo.height}` : "?"}`);
        if (action === "vcursor-move") {
          const r = await vcCall(s, { cmd: "move", x: vx, y: vy, ...(a.style ? { style: a.style } : {}), ...(dur !== undefined ? { durationMs: dur } : {}), show: a.show === true });
          if (!r.ok) return fail(`cursor virtual não deslizou: ${r.error || "?"}`);
          return devOut({ summary: `cursor virtual deslizou suave p/ (${vx},${vy}) em ${r.durationMs}ms — seu cursor real segue em (${r.real.x},${r.real.y}), parado`, data: { action, pos: r.pos, durationMs: r.durationMs, real: r.real }, telemetry: { execution_time_ms: Date.now() - t0 } });
        }
        // wid explícito (ou via window:) endereça o evento na JANELA ESCOLHIDA mesmo
        // coberta por outra — é o "trabalhar atrás da janela do dono" sem focar nada.
        let wid = a.wid && /^0x[0-9a-fA-F]+$/.test(String(a.wid)) ? String(a.wid) : null;
        if (!wid && a.window && ["vcursor-click", "vcursor-hover", "vcursor-drag", "vcursor-scroll"].includes(action)) {
          wid = await findWindowIdWait(s, a.window, 3000);
          if (!wid) return fail(`janela "${a.window}" não encontrada em 3s — evento não enviado`, { window: a.window });
        }
        if (wid && !a.allowActive && ["vcursor-click", "vcursor-hover", "vcursor-drag", "vcursor-scroll"].includes(action)) {
          if (await isProtectedWin(s, wid)) return fail(activeGuardMsg(wid), { wid, protectedWindow: ownerMainId });
        }
        if (action === "vcursor-drag" || action === "vcursor-scroll") {
          if (action === "vcursor-drag") {
            const x2 = Math.round(Number(a.x2)), y2 = Math.round(Number(a.y2));
            if (!Number.isFinite(x2) || !Number.isFinite(y2) || !inBounds(geo, x2, y2)) return fail(`drag exige x2/y2 dentro do display (x2=${a.x2}, y2=${a.y2})`);
            const btn = [1, 2, 3].includes(a.button) ? a.button : 1;
            const r = await vcCall(s, { cmd: "drag", x: vx, y: vy, x2, y2, button: btn, ...(wid ? { wid } : {}), ...(dur !== undefined ? { durationMs: dur } : {}), show: a.show === true }, 30000);
            if (!r.ok) return fail(`drag virtual falhou: ${r.error || "?"}`);
            return devOut({ summary: `drag sintético (${vx},${vy})→(${x2},${y2}) via ${r.method} na janela "${(r.target && r.target.title) || "?"} — cursor real intocado em (${r.realAfter.x},${r.realAfter.y})`, data: { action, pos: r.pos, durationMs: r.durationMs, method: r.method, target: r.target, realBefore: r.realBefore, realAfter: r.realAfter, realMoved: !!r.realMoved, focusRestored: !!r.focusRestored }, telemetry: { execution_time_ms: Date.now() - t0 } });
          }
          const dy = Math.round(Number(a.dy) || -3);
          const r = await vcCall(s, { cmd: "scroll", x: vx, y: vy, dy, ...(wid ? { wid } : {}), ...(dur !== undefined ? { durationMs: dur } : {}), show: a.show === true }, 30000);
          if (!r.ok) return fail(`scroll virtual falhou: ${r.error || "?"}`);
          return devOut({ summary: `scroll sintético ${r.clicks}× (botão ${r.button}) em (${vx},${vy}) na janela "${(r.target && r.target.title) || "?"} — cursor real intocado em (${r.realAfter.x},${r.realAfter.y})`, data: { action, pos: r.pos, clicks: r.clicks, button: r.button, method: r.method, target: r.target, realBefore: r.realBefore, realAfter: r.realAfter, realMoved: !!r.realMoved, focusRestored: !!r.focusRestored }, telemetry: { execution_time_ms: Date.now() - t0 } });
        }
        if (action === "vcursor-hover") {
          const dwell = a.dwellMs === undefined ? 900 : Math.min(Math.max(Math.round(Number(a.dwellMs) || 0), 0), 5000);
          const r = await vcCall(s, { cmd: "hover", x: vx, y: vy, dwellMs: dwell, ...(wid ? { wid } : {}), ...(dur !== undefined ? { durationMs: dur } : {}), show: a.show === true }, 30000);
          if (!r.ok) return fail(`hover virtual falhou: ${r.error || "?"}`);
          return devOut({
            summary: `hover sintético em (${vx},${vy}) por ${r.dwellMs}ms (glide ${r.durationMs}ms, janela "${(r.target && r.target.title) || "?"}") — Enter+Motion repetido durante a pausa e Leave no fim (sequência de hover real); cursor real intocado em (${r.realAfter.x},${r.realAfter.y})`,
            data: { action, pos: r.pos, durationMs: r.durationMs, dwellMs: r.dwellMs, method: r.method, target: r.target, realBefore: r.realBefore, realAfter: r.realAfter, realMoved: !!r.realMoved, focusRestored: !!r.focusRestored },
            telemetry: { execution_time_ms: Date.now() - t0 },
          });
        }
        const btn = [1, 2, 3].includes(a.button) ? a.button : 1;
        const r = await vcCall(s, { cmd: "click", x: vx, y: vy, button: btn, double: !!a.double, ...(wid ? { wid } : {}), ...(dur !== undefined ? { durationMs: dur } : {}), show: a.show === true });
        if (!r.ok) return fail(`clique virtual falhou: ${r.error || "?"}`);
        return devOut({
          summary: `clique sintético em (${vx},${vy}) via ${r.method} na janela "${(r.target && r.target.title) || "?"} — seu cursor real intocado (${r.realBefore.x},${r.realBefore.y} → ${r.realAfter.x},${r.realAfter.y})`,
          data: { action, pos: r.pos, durationMs: r.durationMs, method: r.method, target: r.target, realBefore: r.realBefore, realAfter: r.realAfter, realMoved: !!r.realMoved, focusRestored: !!r.focusRestored },
          telemetry: { execution_time_ms: Date.now() - t0 },
        });
      }
      // --- ações que movem mouse/teclado (cursor REAL) ---
      const geo = await geometry(s);
      const coords = [a.x, a.y].map((v) => (v === undefined ? null : Math.round(Number(v))));
      if (["click", "move", "scroll"].includes(action) && (coords[0] == null || coords[1] == null || Number.isNaN(coords[0]) || Number.isNaN(coords[1])))
        return fail(`${action} exige x e y`);
      if (["click", "move", "scroll"].includes(action) && !inBounds(geo, coords[0], coords[1]))
        return fail(`coordenada (${coords[0]},${coords[1]}) fora do display ${geo ? `${geo.width}x${geo.height}` : "?"}`, { geometry: geo });
      // cursor REAL sobre a janela principal/focada do dono só com allowActive
      // explícito — clique físico levantaria/focaria a janela dela.
      if (["click", "move", "drag", "scroll"].includes(action) && !a.allowActive) {
        // Protegidas: principal do dono + ativa AGORA (+ alvo por título, se houver).
        // Ponto (e destino do drag) dentro do frame de qualquer uma ⇒ recusa: o
        // clique real levantaria/focaria a janela dela e moveria o cursor do dono.
        const hitId = a.window ? await findWindowId(s, a.window) : null;
        const protIds = new Set([ownerMainId, hitId, await activeWindowId(s)].filter(Boolean).map(String));
        let protHit = null;
        if (protIds.size) {
          try {
            const pts = [[coords[0], coords[1]]];
            if (action === "drag") pts.push([Math.round(Number(a.x2)), Math.round(Number(a.y2))]);
            const wins = await listWindows(s);
            for (const w of wins) {
              if (!w.id || ![...protIds].some((pid) => String(parseInt(w.id, 16)) === pid)) continue;
              if (pts.some(([px, py]) => Number.isFinite(px) && px >= (w.x ?? 0) && py >= (w.y ?? 0) && px < (w.x ?? 0) + (w.w ?? 0) && py < (w.y ?? 0) + (w.h ?? 0))) { protHit = w.id; break; }
            }
          } catch {}
        }
        if (protHit) return fail(activeGuardMsg(protHit), { x: coords[0], y: coords[1], protectedWindow: ownerMainId });
      }
      if (s.session === "x11" && s.caps.xdotool) {
        const env = xenv(s);
        let r;
        if (action === "move") r = await exec("xdotool", ["mousemove", String(coords[0]), String(coords[1])], { timeout: 8000, env });
        else if (action === "click") {
          const btn = [1, 2, 3].includes(a.button) ? a.button : 1;
          const args = a.double ? ["mousemove", String(coords[0]), String(coords[1]), "click", "--repeat", "2", String(btn)] : ["mousemove", String(coords[0]), String(coords[1]), "click", String(btn)];
          r = await exec("xdotool", args, { timeout: 8000, env });
        } else if (action === "drag") {
          const dx = Math.round(Number(a.x2)), dy2 = Math.round(Number(a.y2));
          if (!Number.isFinite(dx) || !Number.isFinite(dy2)) return fail("drag exige x,y,x2,y2");
          if (!inBounds(geo, dx, dy2)) return fail(`destino (${dx},${dy2}) fora do display`);
          r = await exec("xdotool", ["mousemove", String(coords[0]), String(coords[1]), "mousedown", "1", "mousemove", String(dx), String(dy2), "mouseup", "1"], { timeout: 10000, env });
        } else if (action === "scroll") {
          const dy = Math.round(Number(a.dy) || -3);
          const clicks = Math.min(Math.abs(dy), 50) || 1;
          const btn = dy >= 0 ? 5 : 4;
          r = await exec("xdotool", ["mousemove", String(coords[0]), String(coords[1]), "click", "--repeat", String(clicks), String(btn)], { timeout: 10000, env });
        } else if (action === "type") {
          if (!a.text) return fail("type exige text");
          // multilinha de verdade: 1 invocação xdotool (activate --sync + type/Return
          // por linha, delay 2ms) — o type cru perdia os \n e ia tudo numa linha só,
          // e o delay 12ms custava ~4s p/ 350 chars. Com window=, o foco é garantido
          // na mesma invocação (nada digitado na janela errada).
          // xdotool type é ganancioso (consome o resto da invocação como texto), então
          // cada linha vira uma invocação própria unida por && num único bash -lc.
          const q = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
          const parts = [];
          let wid = null;
          if (a.window) {
            wid = await findWindowIdWait(s, a.window);
            if (!wid) return fail(`janela "${a.window}" não encontrada em 6s — type abortado (nada digitado)`, { window: a.window });
            if (!a.allowActive) {
              if (await isProtectedWin(s, wid)) return fail(activeGuardMsg(wid), { window: a.window, protectedWindow: ownerMainId });
              if (a.focus) return fail("focus:true exige allowActive:true (pedido explícito do dono p/ mexer na janela alvo)", { window: a.window });
            }
            // SEM focus:true, digita em segundo plano (--window): a janela do dono
            // continua ativa e nada é sobreposto/roubado. focus:true é a exceção opt-in.
            if (a.focus) parts.push(`xdotool windowactivate --sync ${wid}`);
          }
          const tgt = wid && !a.focus ? ` --window ${wid}` : "";
          const lines = String(a.text).split(/\r?\n/).slice(0, 200);
          lines.forEach((ln, i) => {
            if (i > 0) parts.push(`xdotool key${tgt} --clearmodifiers Return`);
            if (ln) parts.push(`xdotool type${tgt} --clearmodifiers --delay 2 -- ${q(ln.slice(0, 4000))}`);
          });
          if (!parts.length) parts.push("true");
          // Sentinel: xdotool --window pode levantar a janela alvo (minimizada
          // então desminimiza/foca — medido no Mousepad); sem focus opt-in,
          // devolve o foco à janela ativa anterior ao fim do type.
          const prevWinId = (a.window && !a.focus) ? await activeWindowId(s) : null;
          r = await exec("bash", ["-lc", parts.join(" && ")], { timeout: 30000, env });
          if (r.code === 0 && prevWinId) {
            const nowId = await activeWindowId(s);
            if (nowId && nowId !== prevWinId) await exec("wmctrl", ["-i", "-a", "0x" + parseInt(prevWinId, 10).toString(16)], { timeout: 4000, env }).catch(() => {});
          }
          if (r.code === 0 && a.window && a.focus) {
            const aw = await activeWindow(s);
            if (aw && !aw.toLowerCase().includes(String(a.window).toLowerCase()))
              return fail(`type executado mas foco conferido divergiu (ativa: "${aw}") — revise antes de redigitar`, { window: a.window, activeWindow: aw });
          }
        } else if (action === "key") {
          if (!a.key || !KEY_RE.test(String(a.key))) return fail(`key inválida (use nome xdotool: Return, ctrl+s, alt+Tab): ${String(a.key || "").slice(0, 60)}`);
          const chain = [];
          let kwid = null;
          if (a.window) {
            kwid = await findWindowIdWait(s, a.window);
            if (!kwid) return fail(`janela "${a.window}" não encontrada em 6s — key abortada (nada pressionado)`, { window: a.window });
            if (!a.allowActive) {
              if (await isProtectedWin(s, kwid)) return fail(activeGuardMsg(kwid), { window: a.window, protectedWindow: ownerMainId });
              if (a.focus) return fail("focus:true exige allowActive:true (pedido explícito do dono p/ mexer na janela alvo)", { window: a.window });
            }
            if (a.focus) chain.push("windowactivate", "--sync", kwid);
          }
          chain.push("key", ...(kwid && !a.focus ? ["--window", kwid] : []), "--clearmodifiers", String(a.key));
          const prevKeyWinId = (a.window && !a.focus) ? await activeWindowId(s) : null;
          r = await exec("xdotool", chain, { timeout: 8000, env });
          if (r.code === 0 && prevKeyWinId) {
            const nowKeyId = await activeWindowId(s);
            if (nowKeyId && nowKeyId !== prevKeyWinId) await exec("wmctrl", ["-i", "-a", "0x" + parseInt(prevKeyWinId, 10).toString(16)], { timeout: 4000, env }).catch(() => {});
          }
        } else return fail(`action "${action}" não suportada`);
        if (r.code !== 0) return fail(`${action} falhou: ${(r.se || r.error || "").trim().slice(0, 200)}`);
        const active = await activeWindow(s);
        return devOut({ summary: `${action} ok no desktop (${s.session})${coords[0] != null ? ` em (${coords[0]},${coords[1]})` : ""}${active ? ` — janela ativa: ${active}` : ""}`, data: { action, session: s.session, x: coords[0], y: coords[1], activeWindow: active }, telemetry: { execution_time_ms: Date.now() - t0 } });
      }
      if (s.session === "wayland") {
        const missing = [];
        if (["click", "move", "drag", "scroll"].includes(action) && !s.caps.ydotool) missing.push("ydotool");
        if (["type", "key"].includes(action) && !s.caps.wtype) missing.push("wtype");
        return fail(`Wayland sem ${missing.join("/") || "backend de input"} — instale ${missing.join(" e ")} e rode o daemon com acesso ao compositor (ou use X11)`, { capabilities: s.caps });
      }
      return fail(`desktop não controlável nesta sessão (${s.session}) — instale xdotool (X11)`, { capabilities: s.caps });
    } catch (e) {
      return fail(`desktop falhou: ${String(e && e.message ? e.message : e).slice(0, 200)}`);
    }
  },
});
