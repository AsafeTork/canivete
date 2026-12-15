// id: acdp — CDP do Chrome Android via adb forward (targets, evaluate, screencast)
// Mesmo contrato do CDP do dono (9222/extensão): attach por página via WS,
// Runtime.evaluate imune a CSP, eventos entregues (screencastFrame com ack).
// Fonte: socket abstract chrome_devtools_remote do Chrome Android + /json/list.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exec } from "./ctx.mjs";
import { sleep, navTransientErr } from "../core/retry.mjs";

const ADB_BIN = () => process.env.CANIVETE_ADB_BIN || "adb";
const ACDP_BASE_PORT = 19222;
const fwdCache = new Map(); // serial → porta local do forward

async function adbFwdRun(serial, args, tmo = 15000) {
  const r = await exec(ADB_BIN(), ["-s", serial, ...args], { timeout: tmo });
  return { code: r.code, so: (r.so || "").trim(), se: (r.se || "").trim() };
}

// Porta local do forward p/ chrome_devtools_remote (reusa se já houver p/ este serial).
export async function acdpPort(serial) {
  if (fwdCache.has(serial)) return fwdCache.get(serial);
  const list = await adbFwdRun(serial, ["forward", "--list"]);
  const used = new Map();
  for (const ln of String(list.so || "").split("\n")) {
    const m = ln.trim().match(/^(\S+)\s+tcp:(\d+)\s+(\S+)$/);
    if (m) used.set(Number(m[2]), { serial: m[1], remote: m[3] });
  }
  for (const [port, v] of used) {
    if (v.serial === serial && /chrome_devtools_remote/.test(v.remote)) { fwdCache.set(serial, port); return port; }
  }
  for (let port = ACDP_BASE_PORT; port < ACDP_BASE_PORT + 10; port++) {
    if (used.has(port)) continue;
    const r = await adbFwdRun(serial, ["forward", `tcp:${port}`, "localabstract:chrome_devtools_remote"]);
    if (r.code === 0) { fwdCache.set(serial, port); return port; }
  }
  throw new Error("adb forward p/ chrome_devtools_remote falhou nas portas 19222-19231 — confira o device (cv_android_status) e se o Chrome está aberto no celular");
}

export async function acdpTargets(serial) {
  const port = await acdpPort(serial);
  let list;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    list = await r.json();
  } catch (e) {
    throw new Error(`sem resposta do DevTools do Chrome Android (:${port}): ${String(e?.cause?.code || e?.message || e).slice(0, 120)} — abra o Chrome no celular (a aba precisa existir) e tente de novo`);
  }
  return Array.isArray(list) ? list : [];
}

// Puro: casa trecho em título/URL entre páginas; sem match ou ambíguo → null.
export function acdpPickTarget(targets, match) {
  const pages = (Array.isArray(targets) ? targets : []).filter((t) => t && t.type === "page" && t.webSocketDebuggerUrl);
  const needle = String(match || "").trim().toLowerCase();
  const hits = needle ? pages.filter((t) => String(t.url || "").toLowerCase().includes(needle) || String(t.title || "").toLowerCase().includes(needle)) : pages;
  return hits.length === 1 ? hits[0] : null;
}

// Puro: amostra uniforme com tetos de contagem/bytes (espelha o da extensão).
export function acdpSampleFrames(frames, want = 48) {
  let sampled = Array.isArray(frames) ? frames : [];
  const w = Math.min(96, Math.max(1, Math.round(Number(want) || 48)));
  if (sampled.length > w) {
    const picked = [];
    for (let i = 0; i < w; i++) picked.push(sampled[Math.round((i * (sampled.length - 1)) / Math.max(1, w - 1))]);
    sampled = picked;
  }
  let totalB = sampled.reduce((s, f) => s + String(f?.data || "").length, 0);
  while (sampled.length > 12 && totalB > 2500000) {
    sampled = sampled.filter((_, i) => i % 2 === 0);
    totalB = sampled.reduce((s, f) => s + String(f?.data || "").length, 0);
  }
  return sampled;
}

async function withPage(target, fn) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`WS CDP não abriu p/ "${target.title || target.url || "?"}" (8s)`)), 8000);
    ws.onopen = () => { clearTimeout(t); res(); };
    ws.onerror = () => { clearTimeout(t); rej(new Error(`WS CDP recusou p/ "${target.title || target.url || "?"}"`)); };
  });
  let seq = 0;
  const pend = new Map();
  const evCbs = new Set();
  const failAll = (err) => { for (const [, p] of pend) { clearTimeout(p.t); p.rej(err); } pend.clear(); };
  ws.onmessage = (e) => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m && typeof m.id === "number" && pend.has(m.id)) {
      const p = pend.get(m.id); pend.delete(m.id); clearTimeout(p.t);
      if (m.error) p.rej(new Error(`CDP ${p.method}: ${m.error.message || JSON.stringify(m.error)}`));
      else p.res(m.result || {});
      return;
    }
    if (m && m.method) for (const cb of [...evCbs]) { try { cb(m.method, m.params || {}); } catch {} }
  };
  ws.onclose = () => failAll(new Error("Transport closed (CDP Android)"));
  ws.onerror = () => failAll(new Error("Transport closed (CDP Android)"));
  const send = (method, params = {}, timeout = 20000) => new Promise((res, rej) => {
    const id = ++seq;
    const t = setTimeout(() => { pend.delete(id); rej(new Error(`CDP timeout: ${method} (${timeout}ms)`)); }, timeout);
    pend.set(id, { res, rej, t, method });
    try { ws.send(JSON.stringify({ id, method, params })); }
    catch (e) { pend.delete(id); clearTimeout(t); rej(e); }
  });
  try {
    return await fn({ send, onEvent: (cb) => { evCbs.add(cb); return () => evCbs.delete(cb); } });
  } finally {
    try { ws.close(); } catch {}
  }
}

async function pickOrThrow(serial, match) {
  const targets = await acdpTargets(serial);
  const pages = targets.filter((t) => t.type === "page");
  const hit = acdpPickTarget(targets, match);
  if (!hit) {
    const list = pages.slice(0, 8).map((t) => `${String(t.title || "").slice(0, 40) || "(sem título)"} — ${String(t.url || "").slice(0, 50)}`).join(" · ");
    throw new Error(match
      ? `nenhuma aba do Chrome Android casa "${String(match).slice(0, 40)}" (abas: ${list || "nenhuma — abra uma aba no Chrome do celular"})`
      : `sem tab:"trecho" e há ${pages.length} abas — passe tab:"trecho" (${list || "nenhuma — abra uma aba no Chrome do celular"})`);
  }
  return hit;
}

// Comando CDP genérico numa aba do Chrome Android (1 retry em transitório de
// navegação/transporte: reabre targets+WS e repete — avaliado como seguro).
export async function acdpSend(serial, match, method, params = {}, timeoutMs = 25000) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const target = await pickOrThrow(serial, match);
      const result = await withPage(target, ({ send }) => send(String(method), params || {}, timeoutMs));
      return { ok: true, method: String(method), result: result ?? null, target: { id: target.id, title: target.title || "", url: target.url || "" } };
    } catch (e) {
      lastErr = e;
      if (attempt === 0 && navTransientErr({ error: e?.message || "" })) { await sleep(800); continue; }
      throw e;
    }
  }
  throw lastErr;
}

export async function acdpEvaluate(serial, match, expression) {
  const oc = await acdpSend(serial, match, "Runtime.evaluate", { expression: String(expression || ""), returnByValue: true, awaitPromise: true }, 30000);
  const r = oc.result || {};
  if (r.exceptionDetails) {
    const ex = r.exceptionDetails;
    const msg = ex.exception?.description || ex.text || "exceção no evaluate";
    throw new Error(String(msg).slice(0, 300));
  }
  return { value: r.result?.value ?? null, type: r.result?.type || null, target: oc.target };
}

export async function acdpScreencast(serial, match, opts = {}) {
  const clampN = (v, dflt, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : dflt; };
  const durMs = clampN(opts.durationMs, 2500, 250, 15000);
  const maxFrames = clampN(opts.maxFrames, 240, 1, 600);
  const target = await pickOrThrow(serial, match);
  return withPage(target, async ({ send, onEvent }) => {
    let vis = {};
    try {
      const vr = await send("Runtime.evaluate", { expression: "({hidden:document.hidden,vs:document.visibilityState})", returnByValue: true }, 8000);
      vis = (vr.result && vr.result.value) || {};
    } catch {}
    const frames = [];
    let ackChain = Promise.resolve();
    const off = onEvent((method, params) => {
      if (method !== "Page.screencastFrame" || !params?.data) return;
      if (frames.length < maxFrames) frames.push({ data: params.data, ts: params.metadata?.timestamp ?? null });
      ackChain = ackChain.then(() => send("Page.screencastFrameAck", { sessionId: params.sessionId }, 5000).catch(() => {})).catch(() => {});
    });
    try {
      await send("Page.enable").catch(() => {});
      await send("Page.startScreencast", {
        format: "jpeg",
        quality: clampN(opts.quality, 60, 10, 100),
        maxWidth: clampN(opts.width, 640, 160, 1920),
        everyNthFrame: Math.max(1, clampN(opts.everyNthFrame, 1, 1, 60)),
      });
      await sleep(durMs);
      await ackChain.catch(() => {});
    } finally {
      try { await send("Page.stopScreencast", {}, 5000); } catch {}
      try { off(); } catch {}
    }
    await ackChain.catch(() => {});
    return {
      frames: acdpSampleFrames(frames, opts.returnFrames ?? 48),
      count: frames.length,
      vis,
      tab: { id: target.id, title: target.title || "", url: target.url || "" },
    };
  });
}

// Salva quadros + meta.json + folha de contato (ffmpeg tile, mesmo padrão do dono).
export function acdpSaveScreencast(sampled, meta) {
  const dir = join(tmpdir(), `canivete-android-screencast-${Date.now().toString(36)}`);
  mkdirSync(dir, { recursive: true });
  const files = [];
  for (let i = 0; i < sampled.length; i++) {
    const f = join(dir, `frame-${String(i + 1).padStart(5, "0")}.jpg`);
    try { writeFileSync(f, Buffer.from(String(sampled[i].data || ""), "base64")); files.push({ file: f, ts: sampled[i].ts ?? null }); } catch {}
  }
  const tsList = files.map((f) => f.ts).filter((v) => typeof v === "number");
  const fps = tsList.length >= 2 && tsList[tsList.length - 1] > tsList[0] ? Math.round(((tsList.length - 1) / (tsList[tsList.length - 1] - tsList[0])) * 10) / 10 : null;
  let sheet = null, sheetErr = null;
  try {
    const want = Math.min(12, files.length);
    if (want) {
      const cols = want <= 1 ? 1 : want <= 4 ? want : 4;
      const rows = Math.max(1, Math.ceil(want / cols));
      const total = cols * rows;
      for (let i = 0; i < total; i++) {
        const srcF = files[Math.min(Math.round((i * (files.length - 1)) / Math.max(1, want - 1)), files.length - 1)].file;
        writeFileSync(join(dir, `sheet-in-${String(i + 1).padStart(2, "0")}.jpg`), readFileSync(srcF));
      }
      const out = join(dir, "sheet.jpg");
      const ff = spawnSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-pattern_type", "glob", "-framerate", "1", "-i", join(dir, "sheet-in-*.jpg"), "-vf", `tile=${cols}x${rows}:margin=4:padding=4`, "-frames:v", "1", out], { timeout: 60000 });
      if (ff.status === 0 && existsSync(out)) sheet = out;
      else sheetErr = String(ff.stderr || "ffmpeg falhou").slice(-160);
    }
  } catch (e) { sheetErr = String(e?.message || e).slice(0, 120); }
  try { writeFileSync(join(dir, "meta.json"), JSON.stringify({ ...meta, fps, returned: files.length, sheet }, null, 2)); } catch {}
  return { dir, files, sheet, sheetErr, fps };
}
