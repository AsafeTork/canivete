// id: browser — Chrome headless próprio via CDP (:19xxx)
import { mkdir, writeFile, unlink, stat, rename } from "node:fs/promises";
import { readFileSync, readdirSync, statSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { tmpdir, homedir } from "node:os";
import { reg, devOut, trimOut, fpath, humanSize, exec } from "./ctx.mjs";
import { sleep } from "../core/retry.mjs";
import { probeMeta, mainContent } from "./web.mjs";
import { withCdp, cdpGoto, cdpState, shotFile, cdpDrainConsole, cdpElementClip, cdpCookies, cdpSetTextFirst, cdpSetFullRender, cdpSetViewport, cdpClearViewport, PAGE_SNAPSHOT_JS, RESOLVE_JS, pageExtractJs, CHROME_BIN as CHROME_BIN_CDP } from "./cdp.mjs";

// canvas do extract: dataURL (gráfico raster) → arquivo PNG no /tmp; o agente LÊ a imagem
// (view de imagem) em vez de receber MB de base64 no contexto. Tainted canvas segue como nota.
async function salvaCanvasPng(ex) {
  const g = ex && ex.graficos;
  if (!g || !Array.isArray(g.canvas)) return ex;
  for (let i = 0; i < g.canvas.length; i++) {
    const c = g.canvas[i];
    if (c && typeof c.png === "string" && c.png.startsWith("data:image/png;base64,")) {
      try {
        const f = join(tmpdir(), `opencode-canvas-${Date.now().toString(36)}-${i}.png`);
        const b = Buffer.from(c.png.slice(22), "base64");
        await writeFile(f, b);
        g.canvas[i] = { n: c.n, w: c.w, h: c.h, file: f, bytes: b.length };
      } catch {}
    }
  }
  return ex;
}

// --- Otimizações locais (sem tocar cdp.mjs) ---// 1) CHROME_BIN autodetect: env > candidatos comuns > export do cdp.mjs > PATH.
const CHROME_BIN = (() => {
  const fromEnv = (process.env.CANIVETE_CHROME_BIN || process.env.CHROME_BIN || "").trim();
  if (fromEnv) return fromEnv;
  for (const p of [
    "/opt/google/chrome/chrome",
    "/opt/google/chrome/google-chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
  ]) {
    try { if (existsSync(p)) return p; } catch {}
  }
  // Playwright cache DEPOIS dos paths de sistema (prioridade preservada; env sempre vence acima).
  try {
    const pwBase = join(homedir(), ".cache", "ms-playwright");
    const dirs = readdirSync(pwBase).filter((d) => d.startsWith("chromium-")).sort().reverse();
    for (const d of dirs) {
      const p = join(pwBase, d, "chrome-linux", "chrome");
      try { if (existsSync(p)) return p; } catch {}
    }
  } catch {}
  return CHROME_BIN_CDP || "google-chrome";
})();

// 5) #62: cache ref→selector do snapshot headless — MESMO padrão do ubrowser
// (ubSnapCacheStore/ubSnapCacheResolve em tools-owner.mjs), com chave por URL
// (aba headless é única). Refs morrem na navegação — sem detector barato, miss
// vira erro acionável (re-snapshot).
const BR_SNAP_CACHE = new Map();
export function brSnapCacheKey(url) {
  return `url:${String(url || "about:blank")}`;
}
export function brSnapCacheStore(key, elements) {
  try {
    BR_SNAP_CACHE.set(key, (Array.isArray(elements) ? elements : []).map((el) => ({ ref: el.ref, selector: el.selector })).filter((e) => e.ref !== undefined && e.selector));
    if (BR_SNAP_CACHE.size > 5) BR_SNAP_CACHE.delete(BR_SNAP_CACHE.keys().next().value);
  } catch {}
}
export function brSnapCacheResolve(key, ref) {
  const box = BR_SNAP_CACHE.get(key);
  if (!box) return { ok: false, error: "sem snapshot em cache p/ esta URL — rode cv_browser_snapshot antes de usar ref" };
  const hit = box.find((e) => String(e.ref) === String(ref));
  if (!hit) return { ok: false, error: `ref ${ref} expirada (snapshot mudou/navegou) — re-snapshot e use a ref nova` };
  return { ok: true, selector: hit.selector };
}

// 2) Timeouts configuráveis (evita 40-60s fixos).
const BROWSER_TIMEOUT_MS = Number(process.env.CANIVETE_BROWSER_TIMEOUT_MS) || 40000;
const BROWSER_PDF_TIMEOUT_MS =
  Number(process.env.CANIVETE_BROWSER_PDF_TIMEOUT_MS) ||
  Number(process.env.CANIVETE_BROWSER_TIMEOUT_MS) || 60000;

// 3) Guarda SSRF: só http(s); bloqueia file:// e hosts privados/intranet.
//    Loopback (localhost/127.0.0.1/::1) permitido p/ dev (ex.: http://localhost:5173);
//    demais privados exigem CANIVETE_BROWSER_ALLOW_PRIVATE=1.
const ALLOW_PRIVATE = /^(1|true|yes)$/i.test(String(process.env.CANIVETE_BROWSER_ALLOW_PRIVATE || ""));
function isPrivateIPv4(host) {
  const m = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = o;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 0) return true;
  return false;
}
function isBlockedHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  if (!host) return true;
  if (host === "localhost") return false; // loopback p/ dev
  const bare = host.replace(/^\[|\]$/g, "");
  if (bare === "::1" || bare === "::") return true;
  if (isPrivateIPv4(bare)) return true;
  if (/^(fc|fd)[0-9a-f]{0,4}:/i.test(bare) || /^fe80:/i.test(bare)) return true;
  if (host === "metadata.google.internal" || host.endsWith(".internal")) return true;
  return false;
}
function assertSafeUrl(raw) {
  if (!raw || typeof raw !== "string") throw new Error("URL inválida/bloqueada: use http(s):// pública (file:// e intranet bloqueados p/ SSRF)");
  let u;
  try { u = new URL(raw); } catch { throw new Error(`URL inválida/bloqueada: ${raw} — use http(s):// pública (file:// e intranet bloqueados p/ SSRF)`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`SSRF bloqueado: esquema ${u.protocol} não permitido (${raw}) — use http(s)://; file://, data:, javascript: bloqueados`);
  if (u.username || u.password) throw new Error(`SSRF bloqueado: credenciais na URL não permitidas (${u.hostname}) — remova userinfo`);
  const host = u.hostname.toLowerCase();
  const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  if (isLoopback) return u; // dev local permitido
  if (!ALLOW_PRIVATE && isBlockedHost(host)) throw new Error(`SSRF bloqueado: host privado/intranet (${u.hostname}) — use URL pública ou defina CANIVETE_BROWSER_ALLOW_PRIVATE=1 p/ permitir intranet`);
  return u;
}

// 4) Retry 1x em falha CDP transitória, com erro acionável.
function isRetryableCdpError(e) {
  return /timeout|closed|econn|epipe|socket|ws\b|target|session|cdp|enable|navigate/i.test(String(e?.message || ""));
}
function actionableCdpError(e, label, retried) {
  const hint = `dica acionável: confira CHROME_BIN (CANIVETE_CHROME_BIN/CHROME_BIN) [bin=${CHROME_BIN}], porta CDP livre e tente com waitMs menor; se persistir, rode cv_browser_snapshot p/ validar a aba`;
  const err = new Error(`${label} falhou${retried ? " (após 1 retry)" : ""}: ${e?.message || e} — ${hint}`);
  err.cause = e;
  return err;
}
async function withCdpRetry(fn, opts, label = "CDP") {
  try {
    return await withCdp(fn, opts);
  } catch (e1) {
    if (!isRetryableCdpError(e1)) throw e1;
    try {
      return await withCdp(fn, opts);
    } catch (e2) {
      throw actionableCdpError(e2, label, true);
    }
  }
}

reg("cv_browser_extract", {
  description: "EXTRAÇÃO COMPLETA em 1 call: texto principal (escolhe <article>/<main> sozinho) + títulos hierárquicos + TABELAS estruturadas (rows + markdown) + listas + links dedupe + imagens com alt + FORMULÁRIOS (campos/label/tipo/valor/opções de select) + GRÁFICOS/visuais: canvas de gráfico salvo em PNG no disco (leia o arquivo p/ VER o gráfico), svg com labels/textos/fills (valores de gráfico SVG), figcaption, background-image, video/iframe + meta/OG + JSON-LD. Fim da era de 3-5 calls + evaluate ad-hoc pra achar dado estruturado. url opcional (navega na mesma call); selector CSS escopa tudo (ex: \"#app\", \"table.turmas\"); caps por arg. SPA renderiza (Chrome headless). Quer ver a página inteira? cv_browser_screenshot; quer clicar? cv_browser_act; estática sem JS? cv_webfetch.",
  inputSchema: { type: "object", properties: { url: { type: "string", description: "opcional: navega antes de extrair — 1 call = goto + extract completo" }, selector: { type: "string", description: "CSS p/ escopar a extração a um container (ex: \"#app\", \"table.turmas\", \"main .produtos\"); sem seletor = <article>/<main> automático (fallback body)" }, maxChars: { type: "number", default: 12000, description: "cap do texto principal (500-40000)" }, maxTables: { type: "number", default: 10 }, maxLinks: { type: "number", default: 50 }, maxImages: { type: "number", default: 20 }, maxForms: { type: "number", default: 10 } }, required: [] },
  run: async ({ url, selector, maxChars, maxTables, maxLinks, maxImages, maxForms }) => {
    const t0 = Date.now();
    if (url) { try { assertSafeUrl(url); } catch (e) { return devOut({ status: "error", summary: e.message, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } }); } }
    try {
      const ex = await withCdpRetry(async ({ send }) => {
        await cdpSetTextFirst(send); // imagens bloqueadas na rede = carrega MAIS rápido (src segue no DOM)
        if (url) await cdpGoto(send, url, 4000);
        const r = await send("Runtime.evaluate", { expression: pageExtractJs({ selector, maxChars, maxTables, maxLinks, maxImages, maxForms }), returnByValue: true }, 20000);
        return r.result?.value || null;
      }, { url: url || "aba atual" }, "cv_browser_extract");
      if (!ex || !ex.url) return devOut({ status: "error", summary: "extract sem resultado: aba vazia (about:blank)? passe {url:...}", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
      await salvaCanvasPng(ex);
      const cnv = (ex.graficos?.canvas || []).filter((c) => c.file);
      return devOut({ summary: `${ex.title || "(sem título)"} — ${ex.url} · texto ${(ex.text || "").length} chars${ex.tables?.length ? ` · ${ex.tables.length} tabela(s)` : ""}${ex.forms?.length ? ` · ${ex.forms.length} form(s)` : ""}${ex.jsonld?.length ? ` · JSON-LD` : ""}${cnv.length ? ` · ${cnv.length} canvas→PNG (${cnv.map((c) => c.file).join(", ")})` : ""}${ex.graficos?.svg?.length ? ` · ${ex.graficos.svg.length} svg` : ""} [escopo: ${ex.scope}]`, data: ex, telemetry: { execution_time_ms: Date.now() - t0 }, next: ex.tables?.length || ex.forms?.length ? [] : [{ tool: "cv_browser_snapshot", reason: "Sem tabelas/forms — mapear elementos interativos" }] });
    } catch (e) {
      return devOut({ status: "error", summary: `extract falhou: ${e.message} — confira CHROME_BIN/porta CDP ou use cv_webfetch (estático)`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
  },
});

reg("cv_browser_navigate", {
  description: "Navega com Chrome headless (renderiza JS/SPA) e retorna título+texto+links. extract:true TROCA o blob por extração completa (tabelas md/forms/meta/JSON-LD — igual cv_browser_extract; 1 call total). cookies:true inclui cookies da página. Sem JS? cv_webfetch é mais barato. Página logada do dono? cv_ubrowser_read (headless não tem sessão). Ex: {url:\"http://localhost:5173\", waitMs:5000, cookies:true} · {url, extract:true}.",
  inputSchema: { type: "object", properties: { url: { type: "string" }, waitMs: { type: "number", default: 4000 }, cookies: { type: "boolean", description: "Retorna cookies da página via CDP" }, extract: { type: "boolean", description: "true = extração completa no lugar do blob de texto (tabelas/listas/forms/meta/JSON-LD — 1 call total)" } }, required: ["url"] },
  run: async ({ url, waitMs, cookies, extract }) => {
    const t0 = Date.now();
    if (!url) return devOut({ status: "error", summary: "url obrigatória — chame cv_browser_navigate com {url:\"https://exemplo.com\", waitMs:5000}", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    try { assertSafeUrl(url); } catch (e) { return devOut({ status: "error", summary: e.message, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } }); }
    try {
      const state = await withCdpRetry(async ({ send }) => {
        await cdpSetTextFirst(send); await cdpGoto(send, url, waitMs);
        const st = await cdpState(send);
        if (cookies) { try { st.cookies = await cdpCookies(send); } catch (e) { st.cookiesError = e.message; } }
        if (extract) { try { const er = await send("Runtime.evaluate", { expression: pageExtractJs({}), returnByValue: true }, 20000); st.extract = er.result?.value || null; await salvaCanvasPng(st.extract); } catch (e) { st.extractError = e.message; } }
        return st;
      }, { url }, "cv_browser_navigate");
      const ms = Date.now() - t0;
      const ex = state.extract;
      if (ex && ex.url) {
        return devOut({ summary: `${ex.title || "(sem título)"} — ${ex.url} · texto ${(ex.text || "").length} chars${ex.tables?.length ? ` · ${ex.tables.length} tabela(s)` : ""}${ex.forms?.length ? ` · ${ex.forms.length} form(s)` : ""}${ex.jsonld?.length ? ` · JSON-LD` : ""} [extração completa]`, data: { extract: ex, ms }, telemetry: { execution_time_ms: ms }, next: ex.tables?.length || ex.forms?.length ? [] : [{ tool: "cv_browser_snapshot", reason: "Sem tabelas/forms — mapear elementos interativos" }], refs: [] });
      }
      const { extract: _ex, ...stRest } = state;
      return devOut({ summary: `${state.title || "(sem título)"} — ${state.url || url} (${(state.text || state.ogDesc || state.desc || "").length} chars)${state.extractError ? ` | extract falhou: ${state.extractError}` : ""}`, data: { ...stRest, text: trimOut(state.text || state.ogDesc || state.desc || "", 6000), ogTitle: state.ogTitle || null, ogDesc: state.ogDesc || null, ms }, telemetry: { execution_time_ms: ms }, next: [{ tool: "cv_browser_snapshot", reason: "Mapear elementos clicáveis" }, { tool: "cv_browser_screenshot", reason: "Evidência visual" }], refs: [] });
    } catch (e) {
      // fallback: dump-dom single-shot (sem CDP)
      const r = await exec(CHROME_BIN, ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--virtual-time-budget=5000", "--dump-dom", url], { timeout: BROWSER_TIMEOUT_MS });
      if (!r.so) return devOut({ status: "error", summary: `falha: ${e.message} ${(r.se || "").slice(0, 300)}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
      const core = mainContent(r.so);
      const text = core.replace(/<[^>]+>/g, "\n").split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter((l) => l.length > 1).join("\n").slice(0, 6000);
      const msFb = Date.now() - t0;
      return devOut({ summary: `${probeMeta(r.so)} — ${url} (fallback dump-dom)`, data: { title: probeMeta(r.so), url, text, ms: msFb }, telemetry: { execution_time_ms: msFb } });
    }
  },
});

// --- cv_browser_snapshot: rank por importância (lógica pura, sem Chrome) ---
// Score = viewport (acima-da-dobra) + área clicável + tem nome + papel interativo-real.
// Descarte vai p/ `omitted` com motivo (display:none, oculto, zero-area, genérico-sem-nome).
// REGRA DURA: sem nerf — max default 60 / cap 120 intactos; rank só reordena + filtra junk.
const SNAPSHOT_GEOM_JS = `(() => {
  const SEL = 'a,button,input,select,textarea,h1,h2,h3,h4,h5,h6,[role="button"],[role="link"],[role="heading"],[role="checkbox"],[role="radio"],[role="switch"],[onclick]';
  const els = [...document.querySelectorAll(SEL)].slice(0,120);
  const vh = window.innerHeight || 800;
  return els.map((el) => {
    try {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const w = Math.max(0, r.width || 0), h = Math.max(0, r.height || 0);
      return { display: cs.display || "", visibility: cs.visibility || "", opacity: cs.opacity ?? "1", w: Math.round(w*10)/10, h: Math.round(h*10)/10, top: Math.round(r.top), bottom: Math.round(r.bottom), inViewport: r.bottom > 0 && r.top < vh, area: Math.round(w*h) };
    } catch (e) { return {}; }
  });
})()`;
const SNAPSHOT_REAL_TAGS = new Set(["a", "button", "input", "select", "textarea"]);
const SNAPSHOT_REAL_ROLES = new Set(["button", "link", "textbox", "combobox", "checkbox", "radio", "switch", "searchbox"]);
export function snapshotScore(el = {}, g = {}) {
  const tag = String(el.tag || "").toLowerCase();
  const role = String(el.role || "").toLowerCase();
  const name = String(el.name ?? "").trim();
  const text = String(el.text ?? "").trim();
  const state = String(el.state || "");
  const measured = g && typeof g === "object" && ("display" in g || "w" in g || "area" in g);
  if (measured) {
    if (String(g.display || "").toLowerCase() === "none") return { score: -Infinity, omit: "display:none" };
    const vis = String(g.visibility || "").toLowerCase();
    if (vis === "hidden" || vis === "collapse") return { score: -Infinity, omit: `hidden:${vis}` };
    const op = Number.parseFloat(g.opacity);
    if (String(g.opacity ?? "") !== "" && !Number.isNaN(op) && op <= 0) return { score: -Infinity, omit: "hidden:opacity:0" };
    const w = Number(g.w), h = Number(g.h), area = Number(g.area ?? (Number(g.w) * Number(g.h)));
    if ((Number.isFinite(w) && Number.isFinite(h) && (w <= 1 || h <= 1)) || (Number.isFinite(area) && area <= 1)) return { score: -Infinity, omit: "zero-area" };
  }
  const isReal = SNAPSHOT_REAL_TAGS.has(tag) || SNAPSHOT_REAL_ROLES.has(role);
  const isHeading = /^h[1-6]$/.test(tag) || role === "heading";
  const hasName = name.length > 0;
  const hasText = text.length > 0;
  if (!isReal && !hasName && !hasText) return { score: -Infinity, omit: "unnamed-generic" };
  let score = 0;
  if (g.inViewport === true) score += 50;
  else if (g.inViewport === false) score -= 20;
  if (measured) {
    const area = Number(g.area ?? (Number(g.w) * Number(g.h))) || 0;
    if (area >= 20000) score += 20;
    else if (area >= 5000) score += 15;
    else if (area >= 1000) score += 12;
    else if (area >= 200) score += 8;
    else if (area >= 16) score += 4;
    else score -= 5;
  }
  if (hasName) score += 30;
  else if (hasText) score += 12;
  else if (isReal) score -= 10;
  if (isReal) score += 40;
  else if (isHeading) score -= 10;
  else score += 5;
  if (/(^|\s)disabled(\s|$)/.test(state)) score -= 30;
  return { score, omit: null };
}
// #58: divergência viewport PEDIDO vs REAL (medido innerWidth/innerHeight) — puro, testável.
// >2px de diferença = WARN (não é mais sucesso cego: render/layout forçou outro tamanho).
export function viewportMismatch(real = {}, width, height) {
  const rw = Number(real?.width), rh = Number(real?.height);
  const req = { width: Number(width), height: Number(height) };
  if (!Number.isFinite(rw) || !Number.isFinite(rh) || rw <= 0 || rh <= 0) return { off: false, real: req, measured: false };
  const off = Math.abs(rw - req.width) > 2 || Math.abs(rh - req.height) > 2;
  return { off, real: { width: rw, height: rh }, measured: true };
}
export function rankSnapshotElements(els = [], geoms = []) {
  const ranked = [];
  const omitted = [];
  (els || []).forEach((el, i) => {
    const g = (geoms || [])[i] || {};
    const { score, omit } = snapshotScore(el, g);
    if (omit) omitted.push({ ref: el?.ref ?? i, tag: el?.tag || "", reason: omit });
    else ranked.push({ el, score, idx: i, inVp: g.inViewport === true });
  });
  ranked.sort((a, b) => (b.score - a.score) || (Number(b.inVp) - Number(a.inVp)) || (a.idx - b.idx));
  return { ranked: ranked.map((s) => ({ ...s.el, score: s.score })), omitted };
}

reg("cv_browser_snapshot", {
  description: "Lista elementos interativos da página (ref, tag, texto, selector) para usar em cv_browser_act. compact:true retorna só ref|tag|texto sem selector (~60% menos tokens). Ex: {compact:true}.",
  inputSchema: { type: "object", properties: { url: { type: "string" }, max: { type: "number", default: 60 }, compact: { type: "boolean", default: false, description: "Compacto: só ref|tag|texto, sem selector (~60% menos tokens)" } }, required: [] },
  run: async ({ url, max, compact }) => {
    const t0 = Date.now();
    if (url) { try { assertSafeUrl(url); } catch (e) { return devOut({ status: "error", summary: e.message, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } }); } }
    try {
      const { base, geoms, url: pageUrl } = await withCdpRetry(async ({ send }) => {
        await cdpSetTextFirst(send);
        if (url) await cdpGoto(send, url);
        const r = await send("Runtime.evaluate", { expression: PAGE_SNAPSHOT_JS, returnByValue: true }, 15000);
        const base = r.result?.value || [];
        let geoms = [];
        try {
          const g = await send("Runtime.evaluate", { expression: SNAPSHOT_GEOM_JS, returnByValue: true }, 15000);
          if (Array.isArray(g.result?.value)) geoms = g.result.value;
        } catch {}
        const u = await send("Runtime.evaluate", { expression: "location.href", returnByValue: true }, 5000);
        return { base, geoms, url: u.result?.value || "" };
      }, { url }, "cv_browser_snapshot");
      const { ranked, omitted } = rankSnapshotElements(base, geoms);
      const list = ranked.slice(0, Math.min(Number(max) || 60, 120));
      brSnapCacheStore(brSnapCacheKey(pageUrl || url), list); // #62: ref→selector p/ act por ref
      const omittedOut = { count: omitted.length, items: omitted.slice(0, 30) };
      const isCompact = compact === true;
      const elements = isCompact ? list.map((e) => ({ ref: e.ref, tag: e.tag, text: e.text })) : list;
      const txt = isCompact
        ? list.map((e) => `[${e.ref}] <${e.tag}> ${e.text || "(sem texto)"}`).join("\n") || "(nenhum elemento interativo)"
        : list.map((e) => `[${e.ref}] <${e.tag}> ${e.text || "(sem texto)"} :: ${e.selector}`).join("\n") || "(nenhum elemento interativo)";
      if (list.length === 0) return devOut({ summary: `0 elemento(s) interativo(s) — (nenhum elemento interativo)${omitted.length ? ` — ${omitted.length} junk omitido(s)` : ""}`, data: { count: 0, elements, compact: isCompact, empty: true, ranked: true, omitted: omittedOut, recovery: "wait/reload ou cv_browser_navigate {url} ou {max:120}" }, telemetry: { execution_time_ms: Date.now() - t0 }, next: [] });
      return devOut({ summary: `${list.length} elemento(s) interativo(s)${isCompact ? " (compact)" : ""}${omitted.length ? ` — ${omitted.length} junk omitido(s)` : ""}`, data: { count: list.length, elements, compact: isCompact, ranked: true, omitted: omittedOut }, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_browser_act", reason: "Clicar/preencher com selector do snapshot" }] });
    } catch (e) { const msg = /dica acionável/.test(String(e?.message || "")) ? e.message : `${e.message} — dica acionável: confira CHROME_BIN/porta CDP e tente de novo`; return devOut({ status: "error", summary: `snapshot falhou: ${msg}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } }); }
  },
});

reg("cv_browser_act", {
  description: "Interage via CDP: goto/back/forward/reload/click/fill/press/scroll/wait/wait_selector/evaluate. ref:<n> do cv_browser_snapshot vira selector (refs expiram ao navegar — re-snapshot). console:true anexa últimos 30 logs (só pós-enable, ~1.5s). Ex: {action:\"wait_selector\", selector:\"#app\"}.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["goto", "back", "forward", "reload", "click", "fill", "press", "scroll", "wait", "wait_selector", "evaluate"] },
      url: { type: "string" }, selector: { type: "string", description: "CSS (wait_selector só CSS; evaluate: pré-valida e lança 'elemento não encontrado' se ausente)" }, text: { type: "string" },
      ref: { type: "number", description: "ref do cv_browser_snapshot (resolve p/ selector via cache por URL; expira se navegar — re-snapshot)" },
      key: { type: "string", description: "Enter|Tab|Escape|ArrowDown..." }, js: { type: "string" },
      ms: { type: "number" }, direction: { type: "string", enum: ["up", "down", "top", "bottom"] },
      submit: { type: "boolean" }, waitMs: { type: "number" },
      console: { type: "boolean", description: "Anexa últimos 30 logs console via CDP Log/Runtime (só pós-enable)" },
    },
    required: ["action"],
  },
  run: async (a) => {
    const t0 = Date.now();
    const VALID_ACTS = ["goto", "back", "forward", "reload", "click", "fill", "press", "scroll", "wait", "wait_selector", "evaluate"];
    if (!a?.action) return devOut({ status: "error", summary: `action obrigatória — ações válidas: ${VALID_ACTS.join(", ")}. Ex: {action:"goto", url:"https://...", waitMs:5000}`, data: { action: a?.action ?? null }, telemetry: { execution_time_ms: Date.now() - t0 } });
    if (!VALID_ACTS.includes(a.action)) return devOut({ status: "error", summary: `action desconhecida: ${a.action} — ações válidas: ${VALID_ACTS.join(", ")}. Ex: {action:"goto", url:"https://...", waitMs:5000}`, data: { action: a.action }, telemetry: { execution_time_ms: Date.now() - t0 } });
    if (a.action === "goto" && a.url) { try { assertSafeUrl(a.url); } catch (e) { return devOut({ status: "error", summary: e.message, data: { action: a.action }, telemetry: { execution_time_ms: Date.now() - t0 } }); } }
    try {
      let beforeClickUrl = null; // URL pré-click já coletada (sem roundtrip extra)
      const result = await withCdpRetry(async ({ send, ws }) => {
        await cdpSetTextFirst(send);
        // #62: ref do snapshot → selector (mesmo padrão do ubrowser; cache por URL da aba).
        // Resolve com a URL REAL da aba (não a intenção) p/ miss em navegação JS também.
        if (a.ref !== undefined && a.ref !== null && String(a.ref) !== "" && !a.selector) {
          let curUrl = a.url || "";
          try {
            const cur = await send("Runtime.evaluate", { expression: "location.href", returnByValue: true }, 5000);
            curUrl = cur.result?.value || curUrl;
          } catch {}
          const res = brSnapCacheResolve(brSnapCacheKey(curUrl), a.ref);
          if (!res.ok) throw new Error(`${res.error} — passe selector CSS ou rode cv_browser_snapshot p/ refs novos da URL atual`);
          a = { ...a, selector: res.selector, refUsed: a.ref };
        }
        const withConsole = async (base) => {
          if (!a.console) return base;
          try {
            const logs = await cdpDrainConsole(send, ws, { timeoutMs: 1500, limit: 30 });
            return { ...base, console: logs };
          } catch (e) { return { ...base, console: [], consoleError: `console indisponível: ${e.message} (limite: só logs pós Log/Runtime.enable)` }; }
        };
        const act = a.action;
        if (act === "wait_selector") {
          if (!a.selector) throw new Error("selector obrigatório p/ wait_selector (CSS)");
          const deadline = Date.now() + 15000;
          let found = false;
          while (Date.now() < deadline) {
            const r = await send("Runtime.evaluate", { expression: `!!document.querySelector(${JSON.stringify(a.selector)})`, returnByValue: true }, 5000);
            if (r.result?.value) { found = true; break; }
            await new Promise((r2) => setTimeout(r2, 500));
          }
          if (!found) throw new Error(`timeout 15s esperando: ${a.selector}`);
          return await withConsole({ ...(await cdpState(send)), waited_selector: a.selector });
        }
        if (act === "goto") { if (!a.url) throw new Error("url obrigatória p/ goto"); await cdpGoto(send, a.url, a.waitMs); return await withConsole(await cdpState(send)); }
        if (act === "back" || act === "forward") { const hist = await send("Page.getNavigationHistory"); const i = hist.currentIndex + (act === "back" ? -1 : 1); const e = hist.entries?.[i]; if (!e) throw new Error(`sem histórico p/ ${act}`); await send("Page.navigateToHistoryEntry", { entryId: e.id }); await new Promise((r) => setTimeout(r, 1500)); return await withConsole(await cdpState(send)); }
        if (act === "reload") { await send("Page.reload"); await new Promise((r) => setTimeout(r, 2000)); return await withConsole(await cdpState(send)); }
        if (act === "wait") { await new Promise((r) => setTimeout(r, Math.min(Number(a.ms) || 2000, 15000))); return await withConsole(await cdpState(send)); }
        if (act === "evaluate") {
          if (!a.js) throw new Error("js obrigatório p/ evaluate");
          if (a.selector) {
            const chk = await send("Runtime.evaluate", { expression: RESOLVE_JS(a.selector), returnByValue: true }, 5000);
            if (String(chk.result?.value).startsWith("NOTFOUND")) throw new Error(`elemento não encontrado: ${a.selector} — rode cv_browser_snapshot`);
          }
          const r = await send("Runtime.evaluate", { expression: a.js, returnByValue: true, awaitPromise: true, allowUnsafeEvalBlockedByCSP: true }, 15000);
          if (r.exceptionDetails) throw new Error(`evaluate threw: ${r.exceptionDetails.text || r.exceptionDetails.exception?.description || JSON.stringify(r.exceptionDetails).slice(0, 300)}`);
          const v = r.result?.value ?? r.result?.description;
          if (v == null) return await withConsole({ value: v ?? null, empty: true, note: "seletor não casou ou JS sem return — confira cv_browser_snapshot", type: r.result?.type });
          return await withConsole({ value: v, type: r.result?.type });
        }
        if (act === "press") {
          const keyMap = { Enter: { key: "Enter", code: "Enter", winCode: 13 }, Tab: { key: "Tab", code: "Tab", winCode: 9 }, Escape: { key: "Escape", code: "Escape", winCode: 27 } };
          const k = keyMap[a.key] || { key: a.key || "Enter", code: a.key || "Enter", winCode: 13 };
          for (const t of ["rawKeyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type: t === "rawKeyDown" ? "rawKeyDown" : "keyUp", key: k.key, code: k.code, windowsVirtualKeyCode: k.winCode, nativeVirtualKeyCode: k.winCode });
          await new Promise((r) => setTimeout(r, 800));
          return await withConsole(await cdpState(send));
        }
        if (act === "scroll") {
          const dir = a.direction || "down";
          const expr = a.selector
            ? `document.querySelector(${JSON.stringify(a.selector)})?.scrollIntoView({block:'center'})`
            : dir === "top" ? "scrollTo(0,0)" : dir === "bottom" ? "scrollTo(0,document.body.scrollHeight)" : dir === "up" ? "scrollBy(0,-innerHeight*0.8)" : "scrollBy(0,innerHeight*0.8)";
          await send("Runtime.evaluate", { expression: expr, returnByValue: true });
          await new Promise((r) => setTimeout(r, 600));
          return await withConsole(await cdpState(send));
        }
        if (act === "click") {
          if (!a.selector || !String(a.selector).trim()) throw new Error("selector vazio p/ click (CSS ou text=... obrigatório) — rode cv_browser_snapshot p/ obter selector válido");
          // #60: estado pré-click (dialog[open], alvo, url, titulo) p/ verificar depósito
          const clickStateExpr = `(() => {
            const s = ${JSON.stringify(a.selector)};
            let el = null;
            try {
              if (s.startsWith('text=')) { const t = s.slice(5).toLowerCase(); el = [...document.querySelectorAll('a,button,input,select,textarea,[role="button"]')].find(e => (e.innerText || e.value || '').toLowerCase().includes(t)) || null; }
              else el = document.querySelector(s);
            } catch {}
            return { url: location.href, title: document.title,
              dialog: !!document.querySelector('a.dialog[open],dialog[open],[role="dialog"][open]'),
              target: !!el,
              targetState: el ? [(el.getAttribute('aria-expanded') || ''), (el.getAttribute('aria-checked') || ''), (el.getAttribute('aria-selected') || '')].join('|') : null };
          })()`;
          let beforeUrl = "";
          const beforeSnap = {};
          try {
            const b = await send("Runtime.evaluate", { expression: clickStateExpr, returnByValue: true }, 5000);
            Object.assign(beforeSnap, b.result?.value || {});
            beforeUrl = beforeSnap.url || "";
          } catch {}
          beforeClickUrl = beforeUrl || null;
          const chk = await send("Runtime.evaluate", { expression: RESOLVE_JS(a.selector), returnByValue: true });
          if (String(chk.result?.value).startsWith("NOTFOUND")) throw new Error(`elemento não encontrado: ${a.selector} — rode cv_browser_snapshot`);
          await send("Runtime.evaluate", { expression: `({
            s: ${JSON.stringify(a.selector)},
            el: null,
            find() { const s=this.s; if (s.startsWith('text=')) { const t=s.slice(5).toLowerCase(); return [...document.querySelectorAll('a,button,input,select,textarea,[role="button"]')].find(e=>(e.innerText||e.value||'').toLowerCase().includes(t)); } return document.querySelector(s); }
          }.find()?.click(), 'clicked')`, returnByValue: true });
          // Aguarda navegação eventual: poll url até 3s, sai cedo se mudou (sem sleep cego).
          if (beforeUrl) {
            const tEnd = Date.now() + 3000;
            while (Date.now() < tEnd) {
              await new Promise((r) => setTimeout(r, 150));
              try {
                const cur = await send("Runtime.evaluate", { expression: "location.href", returnByValue: true }, 5000);
                if (cur.result?.value && cur.result.value !== beforeUrl) break;
              } catch {}
            }
          }
          // #60: verificação limitada — "click ok" só se ALGO mudou de verdade
          const afterSnap = {};
          try {
            const af = await send("Runtime.evaluate", { expression: clickStateExpr, returnByValue: true }, 5000);
            Object.assign(afterSnap, af.result?.value || {});
          } catch {}
          const evidence = [];
          if ((beforeSnap.dialog === true) !== (afterSnap.dialog === true)) evidence.push(`dialog[open]: ${beforeSnap.dialog ? "aberto" : "fechado"} → ${afterSnap.dialog ? "aberto" : "fechado"}`);
          if ((beforeSnap.target === true) !== (afterSnap.target === true)) evidence.push(`alvo ${a.selector}: ${beforeSnap.target ? "presente" : "ausente"} → ${afterSnap.target ? "presente" : "ausente"}`);
          if ((beforeSnap.url || "") !== (afterSnap.url || "")) evidence.push(`url: ${beforeSnap.url || "?"} → ${afterSnap.url || "?"}`);
          if ((beforeSnap.title || "") !== (afterSnap.title || "")) evidence.push(`titulo: ${JSON.stringify(beforeSnap.title || "")} → ${JSON.stringify(afterSnap.title || "")}`);
          if ((beforeSnap.targetState ?? "") !== (afterSnap.targetState ?? "")) evidence.push(`estado do alvo: ${JSON.stringify(beforeSnap.targetState)} → ${JSON.stringify(afterSnap.targetState)}`);
          const verified = evidence.length > 0;
          return await withConsole({ ...(await cdpState(send)), verified, evidence, verify: { before: beforeSnap, after: afterSnap } });
        }
        if (act === "fill") {
          if (!a.selector || !String(a.selector).trim()) throw new Error("selector vazio p/ fill (CSS obrigatório) — rode cv_browser_snapshot p/ obter selector válido");
          if (a.text === undefined) throw new Error("text obrigatório p/ fill");
          // #61: setter NATIVO + input+change bubbles (caminho que o React enxerga;
          // value= direto não atualiza o estado do app e submit segue disabled).
          const fillRes = String((await send("Runtime.evaluate", { expression: `(() => {
            const s = ${JSON.stringify(a.selector)};
            const v = ${JSON.stringify(String(a.text))};
            const el = s.startsWith('text=') ? null : document.querySelector(s);
            if (!el) return 'NOTFOUND';
            el.focus();
            const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) {
              setter.call(el, v);
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              return 'NATIVA:' + el.tagName + ':' + String(el.value).slice(0, 40);
            }
            return 'SEM-SETTER:' + el.tagName;
          })()`, returnByValue: true }, 10000)).result?.value || "");
          if (fillRes.startsWith("NOTFOUND")) throw new Error(`fill: elemento não encontrado: ${a.selector} — selector stale (a página mudou)? rode cv_browser_snapshot p/ obter selector válido`);
          if (fillRes.startsWith("SEM-SETTER")) {
            // sem setter nativo (contenteditable etc.): caminho antigo preservado
            await send("Input.insertText", { text: String(a.text) });
            await send("Runtime.evaluate", { expression: `(() => { const a=document.activeElement; if(a){ a.dispatchEvent(new Event('input',{bubbles:true})); a.dispatchEvent(new Event('change',{bubbles:true})); } return 'ok'; })()`, returnByValue: true });
          }
          if (a.submit) {
            for (const t of ["rawKeyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type: t === "rawKeyDown" ? "rawKeyDown" : "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
            await new Promise((r) => setTimeout(r, 1500));
          }
          return await withConsole({ ...(await cdpState(send)), value: true, stateAware: fillRes.startsWith("NATIVA") ? "setter-nativo+input+change" : "insertText+input+change" });
        }
        throw new Error(`action desconhecida: ${act} — ações válidas: goto, back, forward, reload, click, fill, press, scroll, wait, wait_selector, evaluate. Ex: {action:"goto", url:"https://...", waitMs:5000}`);
      }, { url: a.action === "goto" ? a.url : undefined }, "cv_browser_act");
      // state-diff barato (sem round-trip extra, mesmo padrão do cv_ubrowser_act): antes = intenção (a.url p/ goto) ou URL pré-click já coletada; depois = cdpState já coletado (result.url/title, fallback p/ a.url).
      const afterUrl = result?.url ?? a.url ?? null;
      const afterTitle = result?.title ?? null;
      const beforeUrl = (a.action === "goto" && a.url) ? String(a.url) : (beforeClickUrl || null);
      const urlChanged = !!beforeUrl && !!afterUrl && beforeUrl !== afterUrl;
      const navNewDoc = ["goto", "back", "forward", "reload"].includes(a.action);
      const titleChanged = !!afterTitle && (urlChanged || navNewDoc);
      const afterLabel = String(afterTitle ? `${afterTitle} — ${afterUrl || ""}` : (afterUrl || `${a.action} ok`)).slice(0, 120);
      const diff = urlChanged ? `${beforeUrl}→${afterUrl}` : (navNewDoc && afterUrl ? `navegou para ${afterLabel}` : `mesma página: ${afterLabel} — URL não mudou; nem todo click navega, confirme o efeito (cv_browser_snapshot/evaluate) antes de repetir`);
      const summary = `${a.action} ok — ${diff}`;
      const msAct = Date.now() - t0;
      // #60: click sem nada verificável = WARN (não sucesso cego)
      const unverifiedClick = a.action === "click" && result?.verified === false;
      return devOut({
        ...(unverifiedClick ? { status: "warn" } : {}),
        summary: unverifiedClick ? "click ok (NAO CONFIRMADO: nada mudou)" : summary,
        data: {
          action: a.action, ...result,
          text: result?.text ? trimOut(result.text, 3000) : (typeof result?.value === "string" ? result.value : ""),
          after: { url: afterUrl, title: afterTitle }, changed: { url: urlChanged, title: titleChanged }, ms: msAct,
          ...(a.action === "click" ? { verified: !!result?.verified, evidence: result?.evidence || [] } : {}),
          ...(unverifiedClick ? { hint: "nada mudou em dialog[open]/alvo/url/titulo após o click — confira evidence; re-snapshot (a página pode ter mudado) e tente de novo" } : {}),
          ...(a.refUsed !== undefined ? { refUsed: a.refUsed } : {}),
        },
        telemetry: { execution_time_ms: msAct },
        next: [{ tool: "cv_browser_snapshot", reason: unverifiedClick ? "Re-snapshot: o click não confirmou mudança" : "Confirmar visualmente a ação" }],
      });
    } catch (e) { const msErr = Date.now() - t0; const msg = /dica acionável/.test(String(e?.message || "")) ? e.message : `${e.message} — dica acionável: rode cv_browser_snapshot p/ validar seletores e confira CHROME_BIN/porta CDP`; return devOut({ status: "error", summary: `act falhou: ${msg}`, data: { action: a.action, ms: msErr }, telemetry: { execution_time_ms: msErr } }); }
  },
});

reg("cv_browser_screenshot", {
  description: "Captura PNG da página ou só de um elemento (selector CSS via clip). Ex: {url:\"http://localhost:5173\", selector:\"#app\"}. Sem url = aba atual.",
  inputSchema: { type: "object", properties: { url: { type: "string" }, width: { type: "number", default: 1280 }, height: { type: "number", default: 800 }, fullPage: { type: "boolean", default: false }, selector: { type: "string", description: "CSS do elemento p/ screenshot recortado (clip via DOM.getBoxModel)" }, scale: { type: "number", enum: [0.5, 1], default: 1, description: "deviceScaleFactor: 0.5 = metade dos bytes" } }, required: [] },
  run: async ({ url, width, height, fullPage, selector, scale }) => {
    const t0 = Date.now();
    // scale opcional: undefined => 1; 0.5 => metade dos bytes (screenshots pesados).
    const w = Math.min(Math.max(Number(width) || 1280, 320), 2560);
    const h = Math.min(Math.max(Number(height) || 800, 320), 2560);
    const dsf = Number(scale) === 0.5 ? 0.5 : 1;
    if (selector && fullPage) return devOut({ status: "error", summary: "use selector ou fullPage, não ambos — passe só um: {selector:\"#app\"} OU {fullPage:true}", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    if (url) { try { assertSafeUrl(url); } catch (e) { return devOut({ status: "error", summary: e.message, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } }); } }
    try {
      const { b64, state, vp } = await withCdpRetry(async ({ send }) => {
        await cdpSetFullRender(send);
        if (url) await cdpGoto(send, url);
        // #58: viewport REAL via Emulation.setDeviceMetricsOverride (não --window-size)
        const vp = await cdpSetViewport(send, w, h, dsf);
        // settle: 2 rAF + 120ms — animação/repaint pendente não vira PNG branco (report rmwqd8267)
        try { await send("Runtime.evaluate", { expression: "new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>setTimeout(r,120))))", awaitPromise: true }, 6000); } catch {}
        try {
          if (selector) {
            const clip = await cdpElementClip(send, selector);
            const shot = await send("Page.captureScreenshot", { format: "png", clip, captureBeyondViewport: true, fromSurface: true }, 20000);
            return { b64: shot.data, state: { ...(await cdpState(send)), clip }, vp };
          }
          const shot = await send("Page.captureScreenshot", fullPage ? { format: "png", captureBeyondViewport: true, fromSurface: true } : { format: "png", fromSurface: true }, 20000);
          return { b64: shot.data, state: await cdpState(send), vp };
        } finally {
          await cdpClearViewport(send); // override não vaza p/ atos seguintes na mesma aba
        }
      }, { url }, "cv_browser_screenshot");
      const file = shotFile();
      await writeFile(file, Buffer.from(b64, "base64"));
      // #58: viewport EFETIVO vs pedido — divergência >2px = WARN (não é mais sucesso cego)
      const vpCheck = viewportMismatch(vp?.real, w, h);
      const vpWarn = vpCheck.off ? ` — WARN: viewport real ${vpCheck.real.width}x${vpCheck.real.height} != pedido ${w}x${h} (>2px; render/layout da página forçou outro tamanho)` : "";
      const payload = { status: "success", summary: `Screenshot ${w}x${h}@${dsf}x${selector ? ` [${selector}]` : ""} — ${state.title || state.url || url || "aba atual"}${vpWarn} → ${file}`, data: { file, width: w, height: h, scale: dsf, viewportReal: vpCheck.real, viewportMatch: !vpCheck.off, title: state.title, url: state.url, selector: selector || null, clip: state.clip || null }, telemetry: { execution_time_ms: Date.now() - t0 }, next_suggested_actions: [{ tool: "cv_browser_act", reason: "Interagir após ver o layout" }], context_refs: [] };
      return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }, { type: "image", data: b64.length > 1500000 ? b64.slice(0, 1500000) : b64, mimeType: "image/png" }] };
    } catch (e) {
      // fallback: --screenshot single-shot
      const file = shotFile();
      const r = await exec(CHROME_BIN, ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", `--window-size=${w},${h}`, `--force-device-scale-factor=${dsf}`, `--screenshot=${file}`, url || "about:blank"], { timeout: BROWSER_TIMEOUT_MS });
      try {
        const st = await stat(file);
        if (st.size > 1000) {
          const b64 = readFileSync(file).toString("base64");
          // fallback single-shot (--window-size é knob aproximado: viewport real NÃO medido aqui)
          const payload = { status: "success", summary: `Screenshot (fallback, página cheia — selector ignorado: ${selector || "n/a"}) ${w}x${h}@${dsf}x → ${file} — dica: caminho CDP falhou (${(e.message || "").slice(0, 120)}); viewport real não medido no fallback (--window-size é aproximado) — confira CANIVETE_CHROME_BIN/porta CDP`, data: { file, width: w, height: h, scale: dsf, viewportReal: null, viewportMatch: null, fallback: true, selectorIgnored: selector || null }, telemetry: { execution_time_ms: Date.now() - t0 }, next_suggested_actions: [], context_refs: [] };
          return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }, { type: "image", data: b64.length > 1500000 ? b64.slice(0, 1500000) : b64, mimeType: "image/png" }] };
        }
      } catch {}
      return devOut({ status: "error", summary: `screenshot falhou: ${e.message} ${(r.se || "").slice(0, 300)}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
  },
});

reg("cv_browser_screencast", {
  description: "Grava a página headless DURANTE uma interação (Page.startScreencast + ações input-trusted): frames com timestamps reais → WebM/MP4 via ffmpeg (sem ffmpeg = só frames) + meta.json. Viewport/escala definidos. Tudo LOCAL. Ex: {url, actions:[{click:\"#btn\"},{wait:600}]}.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "página inicial (sem url = aba atual do headless)" },
      width: { type: "number", default: 1280 },
      height: { type: "number", default: 800 },
      scale: { type: "number", enum: [0.5, 1], default: 1, description: "deviceScaleFactor: 0.5 = metade dos pixels/bytes" },
      format: { type: "string", enum: ["jpeg", "png"], default: "jpeg", description: "jpeg=leve (padrão p/ vídeo); png=sem perda (frames grandes)" },
      actions: { type: "array", items: { type: "object" }, description: "executadas durante a gravação, em ordem — cada item: {click:selector} | {type:texto, into:selector?} | {press:tecla} | {scroll:px} | {focus:selector} | {wait:ms} (teto: 20 ações, 30s de wait somados)" },
    },
    required: [],
  },
  run: async ({ url, width, height, scale, format, actions } = {}) => {
    const t0 = Date.now();
    const w = Math.min(Math.max(Number(width) || 1280, 320), 2560);
    const h = Math.min(Math.max(Number(height) || 800, 320), 2560);
    const dsf = Number(scale) === 0.5 ? 0.5 : 1;
    const fmt = format === "png" ? "png" : "jpeg";
    const acts = Array.isArray(actions) ? actions : [{ wait: 800 }]; // sem ações: ~1s da página parada
    if (acts.length > 20) return devOut({ status: "error", summary: `teto de 20 ações (recebi ${acts.length}) — divida em duas gravações`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    const waitTotal = acts.reduce((s, a) => s + (a && "wait" in a ? Math.min(Number(a.wait) || 0, 10000) : 0), 0);
    if (waitTotal > 30000) return devOut({ status: "error", summary: `teto de 30s de wait somado (recebi ${waitTotal / 1000}s) — gravação longa demais p/ uma chamada`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    if (url) { try { assertSafeUrl(url); } catch (e) { return devOut({ status: "error", summary: e.message, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } }); } }
    // teclas suportadas no {press} — Input.dispatchKeyEvent precisa de code+virtualKeyCode
    const KEY_CODES = { Enter: [13, "Enter"], Tab: [9, "Tab"], Escape: [27, "Escape"], Backspace: [8, "Backspace"], ArrowDown: [40, "ArrowDown"], ArrowUp: [38, "ArrowUp"], ArrowLeft: [37, "ArrowLeft"], ArrowRight: [39, "ArrowRight"] };
    const act = async (send, a) => {
      if (!a || typeof a !== "object") throw new Error("ação inválida (use objetos: {click:...} | {type:...} | {press:...} | {scroll:...} | {focus:...} | {wait:...})");
      if ("wait" in a) { await sleep(Math.min(Math.max(Number(a.wait) || 200, 10), 10000)); return `wait ${a.wait}ms`; }
      if ("click" in a) {
        const sel = String(a.click);
        // rect via DOM vivo (coords de VIEWPORT — exatas pro Input.dispatchMouseEvent; getBoxModel não é confiável aqui no 156)
        const r = await send("Runtime.evaluate", { expression: `(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({ block: "center", inline: "center" }); const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; })()`, returnByValue: true }, 8000);
        const v = r?.result?.value;
        if (!v || !v.w) throw new Error(`elemento não encontrado ou sem caixa p/ click no screencast: ${sel}`);
        const x = Math.round(v.x + v.w / 2), y = Math.round(v.y + v.h / 2);
        await sleep(150);
        await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
        return `click [${sel}] @ ${x},${y}`;
      }
      if ("type" in a) {
        if (a.into) await act(send, { focus: a.into });
        await send("Input.insertText", { type: "insertText", text: String(a.type) });
        return `type ${String(a.type).length} chars${a.into ? ` em [${a.into}]` : ""}`;
      }
      if ("focus" in a) {
        const sel = String(a.focus);
        await send("Runtime.evaluate", { expression: `(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return "sem-el"; e.focus(); return "ok"; })()` });
        await sleep(100);
        return `focus [${sel}]`;
      }
      if ("press" in a) {
        const kc = KEY_CODES[String(a.press)] || [String(a.press).charCodeAt(0) || 0, String(a.press)];
        for (const type of ["rawKeyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: String(a.press), code: kc[1], windowsVirtualKeyCode: kc[0], nativeVirtualKeyCode: kc[0] });
        return `press ${a.press}`;
      }
      if ("scroll" in a) {
        const dy = Number(a.scroll) || 0;
        await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: Math.round(w / 2), y: Math.round(h / 2), deltaX: 0, deltaY: dy });
        return `scroll ${dy}px`;
      }
      throw new Error(`ação desconhecida "${Object.keys(a).join(",")}" — use click | type | press | scroll | focus | wait`);
    };
    try {
      const { frames, state, vp } = await withCdpRetry(async ({ send, ws }) => {
        await cdpSetFullRender(send);
        if (url) await cdpGoto(send, url);
        const vp = await cdpSetViewport(send, w, h, dsf);
        const frames = [];
        const onMsg = (e) => { // eventos Page.* chegam no mesmo WS — este listener é nosso (cdpSend usa addEventListener, não sobrescreve)
          let m; try { m = JSON.parse(e.data); } catch { return; }
          if (m?.method === "Page.screencastFrame" && m.params?.data) {
            frames.push({ data: m.params.data, ts: m.params.metadata?.timestamp ?? null });
            send("Page.screencastFrameAck", { sessionId: m.params.sessionId }).catch(() => {}); // sem ack o Chrome para de mandar
          }
        };
        ws.addEventListener("message", onMsg);
        try {
          await send("Page.startScreencast", { format: fmt, quality: 80, everyNthFrame: 1 });
          for (const a of acts) await act(send, a);
          await sleep(500); // cauda: render do último estado entra no vídeo
        } finally {
          try { await send("Page.stopScreencast"); } catch {}
          await sleep(150); // drenar frames em voo
          try { ws.removeEventListener("message", onMsg); } catch {}
          try { await cdpClearViewport(send); } catch {}
        }
        return { frames, state: await cdpState(send), vp };
      }, { url }, "cv_browser_screencast");
      if (!frames.length) return devOut({ status: "error", summary: "nenhum frame capturado — página estática sem repaint não emite frame; adicione uma ação (click/scroll/wait) ou confira a url", data: { url: state.url || url || null }, telemetry: { execution_time_ms: Date.now() - t0 } });
      const dir = join(tmpdir(), `opencode-screencast-${Date.now().toString(36)}`);
      mkdirSync(dir, { recursive: true });
      const files = [];
      for (let i = 0; i < Math.min(frames.length, 400); i++) {
        const f = join(dir, `frame-${String(i + 1).padStart(5, "0")}.${fmt === "png" ? "png" : "jpg"}`);
        await writeFile(f, Buffer.from(frames[i].data, "base64"));
        files.push({ file: f, ts: frames[i].ts });
      }
      // vídeo: durações reais pelos timestamps do CDP; fallback 0.5s; webm (vp9) → mp4 (h264) → só frames
      let video = null, videoErr = null;
      if (files.length >= 2) {
        const lines = ["ffconcat version 1.0"];
        for (let i = 0; i < files.length; i++) {
          const dur = i < files.length - 1 && files[i].ts != null && files[i + 1].ts != null ? Math.max(files[i + 1].ts - files[i].ts, 0.04) : 0.5;
          lines.push(`file '${basename(files[i].file)}'`, `duration ${dur.toFixed(3)}`);
        }
        lines.push(`file '${basename(files[files.length - 1].file)}'`); // concat exige o último repetido sem duration
        await writeFile(join(dir, "list.ffconcat"), lines.join("\n") + "\n");
        const tenta = (out, codecArgs) => exec("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", "list.ffconcat", ...codecArgs, basename(out)], { timeout: 180000, cwd: dir });
        try {
          const vfWebm = join(dir, "screencast.webm");
          const r1 = await tenta(vfWebm, ["-c:v", "libvpx-vp9", "-b:v", "1M", "-pix_fmt", "yuv420p"]);
          if (r1.code === 0) video = vfWebm;
          else {
            const vfMp4 = join(dir, "screencast.mp4");
            const r2 = await tenta(vfMp4, ["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p"]);
            if (r2.code === 0) video = vfMp4; else videoErr = ((r2.se || "") + (r1.se || "")).slice(-200) || "ffmpeg indisponível";
          }
        } catch (e) { videoErr = e.message; }
      } else videoErr = "menos de 2 frames — sem vídeo, só frames";
      if (video) { // vídeo pronto: frames eram matéria-prima — limpa (a não ser que pediram explícito... default enxuto)
        for (const f of files) { try { await unlink(f.file); } catch {} }
        try { await unlink(join(dir, "list.ffconcat")); } catch {}
      }
      await writeFile(join(dir, "meta.json"), JSON.stringify({ url: state.url || url || null, title: state.title || null, viewport: { width: w, height: h, dsf }, frames: files.length, video, timestamps: video ? null : files.map((f) => f.ts) }, null, 2));
      const durVid = files.length >= 2 && files[files.length - 1].ts != null && files[0].ts != null ? (files[files.length - 1].ts - files[0].ts).toFixed(1) : "?";
      return devOut({
        status: "success",
        summary: `screencast: ${files.length} frames em ${w}x${h}@${dsf}x${video ? ` → ${video === join(dir, "screencast.webm") ? "screencast.webm" : "screencast.mp4"} (~${durVid}s)` : " (sem ffmpeg — frames mantidos)"} → ${dir}${videoErr ? ` | vídeo falhou: ${String(videoErr).slice(0, 90)}` : ""}`,
        data: { dir, video, frames: files.length, duracao_s: durVid, viewport: { width: w, height: h, dsf }, url: state.url || url || null, title: state.title || null, videoErro: videoErr || null, processamento: "local (CDP+ffmpeg) — proveniência: nenhum byte saiu da máquina" },
        telemetry: { execution_time_ms: Date.now() - t0 },
        next: [{ tool: "cv_bash", reason: "Juntar com áudio: ffmpeg -i screencast.webm -i narração.mp3 -c:v copy -c:a aac demo.mp4" }],
      });
    } catch (e) {
      return devOut({ status: "error", summary: `screencast falhou: ${e.message}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_browser_screenshot", reason: "Evidência estática como alternativa" }] });
    }
  },
});

reg("cv_browser_pdf", {
  description: "Gera PDF da página via Chrome headless. Quando usar: exportar relatório/página, arquivar evidência. Ex: {url:\"https://example.com\"}. Retorna caminho em /tmp.",
  inputSchema: { type: "object", properties: { url: { type: "string" }, output: { type: "string" } }, required: ["url"] },
  run: async ({ url, output }) => {
    const t0 = Date.now();
    if (!url) return devOut({ status: "error", summary: "url obrigatória — chame cv_browser_navigate com {url:\"https://exemplo.com\", waitMs:5000}", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    try { assertSafeUrl(url); } catch (e) { return devOut({ status: "error", summary: e.message, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } }); }
    const file = output ? fpath(output) : join(tmpdir(), `opencode-page-${Date.now().toString(36)}.pdf`);
    // TEXT-FIRST: pdf é full render — single-shot sem flags de economia (sem imagesEnabled=false / sem setBlockedURLs).
    const r = await exec(CHROME_BIN, ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--no-pdf-header-footer", `--print-to-pdf=${file}`, url], { timeout: BROWSER_PDF_TIMEOUT_MS });
    try {
      const st = await stat(file);
      if (st.size > 1000) return devOut({ summary: `PDF ${humanSize(st.size)} → ${file}`, data: { file, size: st.size, url }, telemetry: { execution_time_ms: Date.now() - t0 } });
    } catch {}
    return devOut({ status: "error", summary: `pdf falhou: ${(r.se || r.so || "arquivo vazio").trim().slice(0, 200)} — confira CHROME_BIN (CANIVETE_CHROME_BIN/CHROME_BIN) [bin=${CHROME_BIN}]`, data: { url }, telemetry: { execution_time_ms: Date.now() - t0 } });
  },
});

// Mesma ponte do MCP "ubrowser" separado (agora fundido aqui): extensão MV3 em
// ~/Downloads/ubrowser-extension fala HTTP long-poll em 127.0.0.1:19422 com token
// (~/.config/opencode/ubrowser/token.txt). Doutrina: acesso TOTAL quando o dono pedir,
// A execução segue o pedido do usuário; não há confirmação por chamada.


// --- cv_browser_contrast: contraste REAL por pixel (FIX #12) ---
// O DOM media errado 2x: (1) só convertia rgb() e a cor computada volta oklch()
// → tratava texto e fundo como iguais; (2) gradiente deixa background-color transparente
// → ratio 1.0. Aqui: Page.captureScreenshot do CLIP do elemento → PNG decodificado em JS
// puro (node:zlib + unfilter, zero deps) → mediana do anel da borda vs. miolo → razao
// WCAG 2.1 dos pixels de verdade. Aditivo: nenhuma tool existente muda de comportamento.
// FIX #13: o que eu ESCREVO passa por latin1Clean (só summary).
import { inflateSync } from "node:zlib";

// FIX #13 — saneamento final do texto que eu escrevo (só summary desta tool).
export function latin1Clean(s) {
  return String(s ?? "").replace(/[^\x20-\x7E\xA0-\xFF\u2013\u2014\u2018\u2019\u201C\u201D\u2026\u2192\u2022]/g, "").replace(/\s{2,}/g, " ").trim();
}
const contrastHex = (c) => "#" + [c.r, c.g, c.b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");

// PNG 8-bit RGBA/RGB nao-interlacado (o que o Chrome emite) -> {width,height,channels,pixels}.
export function pngPixels(buf) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error("PNG invalido: assinatura");
  let off = 8, w = 0, h = 0, depth = 0, ctype = 0, inter = 0;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off), type = buf.toString("latin1", off + 4, off + 8), d = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") { w = d.readUInt32BE(0); h = d.readUInt32BE(4); depth = d[8]; ctype = d[9]; inter = d[12]; } else if (type === "IDAT") idat.push(Buffer.from(d)); else if (type === "IEND") break;
    off += 12 + len;
  }
  if (depth !== 8 || (ctype !== 6 && ctype !== 2) || inter !== 0) throw new Error(`PNG nao suportado: depth=${depth} color=${ctype} interlace=${inter} — o Chrome emite 8-bit RGBA nao-interlacado`);
  if (w * h > 8388608) throw new Error(`PNG grande demais p/ medir (${w}x${h}) — passe selector p/ recortar`);
  const ch = ctype === 6 ? 4 : 3, stride = w * ch, out = Buffer.alloc(h * stride), raw = inflateSync(Buffer.concat(idat));
  if (raw.length < h * (stride + 1)) throw new Error("PNG truncado: IDAT nao cobre todas as scanlines");
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const base = y * (stride + 1), f = raw[base], line = raw.subarray(base + 1, base + 1 + stride), cur = out.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? cur[i - ch] : 0, b = prev[i], c = i >= ch ? prev[i - ch] : 0;
      let v = line[i];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;                    // Sub / Up / Average
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; } // Paeth
      cur[i] = v & 255;
    }
    prev = cur;
  }
  return { width: w, height: h, channels: ch, pixels: out };
}
const srgbLin = (v) => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
export function relLuminance(c) { return 0.2126 * srgbLin(c.r) + 0.7152 * srgbLin(c.g) + 0.0722 * srgbLin(c.b); } // luminancia relativa WCAG 2.1
export function wcagRatio(fg, bg) { const a = relLuminance(fg), b = relLuminance(bg); return Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 100) / 100; }

// oklch -> oklab -> lms -> sRGB linear -> 8-bit (a cor computada volta oklch()).
export function oklchToSrgb(L, C, H) {
  const a = C * Math.cos((H * Math.PI) / 180), b = C * Math.sin((H * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const enc = (v) => { const e = v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055; return Math.round(Math.min(1, Math.max(0, e)) * 255); };
  return { r: enc(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s), g: enc(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s), b: enc(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s) };
}
// dE oklab: detecta "cor == fundo" de verdade (era o falso-negativo do DOM).
export function oklabDelta(c1, c2) {
  const oklab = (c) => { const r = srgbLin(c.r), g = srgbLin(c.g), b = srgbLin(c.b);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s]; };
  const [l1, a1, b1] = oklab(c1), [l2, a2, b2] = oklab(c2);
  return Math.round(Math.hypot(l1 - l2, a1 - a2, b1 - b2) * 10000) / 10000;
}

// rgb()/rgba()/#hex/oklch()/oklab() -> {r,g,b,a}; getComputedStyle pode devolver oklch().
export function cssColorToSrgb(t) {
  const s = String(t || "").trim();
  let m;
  if ((m = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i))) { const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join("") : m[1]; return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: 1 }; }
  if ((m = s.match(/^rgba?\(([^)]+)\)$/i))) { const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number); return { r: p[0] || 0, g: p[1] || 0, b: p[2] || 0, a: p.length > 3 ? p[3] : 1 }; }
  if ((m = s.match(/^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)/i))) return { ...oklchToSrgb(Number(m[1]) / (m[2] ? 100 : 1), Number(m[3]), Number(m[4])), a: 1 };
  if ((m = s.match(/^oklab\(\s*([\d.-]+)(%?)\s+([\d.-]+)\s+([\d.-]+)/i))) return { ...oklchToSrgb(Number(m[1]) / (m[2] ? 100 : 1), Math.hypot(Number(m[3]), Number(m[4])), Math.atan2(Number(m[4]), Number(m[3])) * 180 / Math.PI), a: 1 };
  return null;
}

// Amostragem em fracoes 0-1 do clip: anel da borda (inseto 6%) vs. miolo 3x3.
export function contrastPoints(img, cx = 0.5, cy = 0.5) {
  const ring = [], center = [], ix = Math.max(1, Math.round(img.width * 0.06)), iy = Math.max(1, Math.round(img.height * 0.06)), n = 12;
  for (let i = 0; i <= n; i++) {
    const x = (ix + ((img.width - 1 - 2 * ix) * i) / n) / img.width, y = (iy + ((img.height - 1 - 2 * iy) * i) / n) / img.height;
    ring.push([x, iy / img.height], [x, (img.height - 1 - iy) / img.height], [ix / img.width, y], [(img.width - 1 - ix) / img.width, y]);
  }
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) center.push([cx + dx * 0.12, cy + dy * 0.12]);
  return { ring, center };
}
// Mediana por canal (robusta a texto/anti-serrilado) dos pontos sorteados.
export function medianColor(img, pts) {
  const px = (fx, fy) => {
    const x = Math.min(img.width - 1, Math.max(0, Math.round(fx * img.width))), y = Math.min(img.height - 1, Math.max(0, Math.round(fy * img.height))), i = (y * img.width + x) * img.channels;
    return { r: img.pixels[i], g: img.pixels[i + 1], b: img.pixels[i + 2], a: img.channels === 4 ? img.pixels[i + 3] : 255 };
  };
  const rs = [], gs = [], bs = [], as = [];
  for (const [fx, fy] of pts) { const c = px(fx, fy); rs.push(c.r); gs.push(c.g); bs.push(c.b); as.push(c.a); }
  if (!rs.length) return null;
  const med = (arr) => { arr.sort((p, q) => p - q); const m = arr.length >> 1; return arr.length % 2 ? arr[m] : Math.round((arr[m - 1] + arr[m]) / 2); };
  return { r: med(rs), g: med(gs), b: med(bs), a: med(as), samples: rs.length };
}

// Sonda read-only: cor/fonte computadas + fundo ancestral (cruzamento pixel x DOM e gradiente).
export const CONTRAST_PROBE_JS = (sel) => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null;
  const cs = getComputedStyle(el), out = (bg, img, grad) => ({ color: cs.color, font: cs.fontSize + "/" + cs.fontWeight, background: bg, backgroundImage: img, gradient: grad });
  for (let n = el; n && n !== document.documentElement; n = n.parentElement) { const c = getComputedStyle(n);
    if (c.backgroundImage !== "none") return out(c.backgroundColor, c.backgroundImage, true);
    if (c.backgroundColor !== "rgba(0, 0, 0, 0)") return out(c.backgroundColor, "none", false); }
  return out("rgb(255, 255, 255)", "none", false); })()`;
reg("cv_browser_contrast", {
  description: "Contraste REAL medido em PIXEL (nao no DOM): captura o clip do elemento, decodifica o PNG em JS puro e compara a mediana do anel da borda com a do miolo -> razao WCAG 2.1. Conserta os 2 furos do DOM: cor computada em oklch() (achava texto==fundo) e background-color transparente em gradiente (ratio 1.0). Gradiente devolve ratio:null + warning. Ex: {url:\"http://localhost:5173\", selector:\"button.cta\"}. Sem selector = viewport.",
  inputSchema: { type: "object", properties: { url: { type: "string" }, selector: { type: "string", description: "CSS do elemento a recortar; sem selector mede o viewport inteiro" }, points: { type: "array", description: "Pares [fx,fy] em frações 0-1 do clip, amostrados no miolo (substitui a grade 3x3 do centro). Ex: [[0.5,0.4]]", items: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 } } }, required: [] },
  run: async ({ url, selector, points }) => {
    const t0 = Date.now();
    const fail = (summary, extra = {}) => devOut({ status: "error", summary: latin1Clean(summary), data: { selector: selector || null, ...extra }, telemetry: { execution_time_ms: Date.now() - t0 } });
    if (url) { try { assertSafeUrl(url); } catch (e) { return fail(e.message); } }
    if (points !== undefined && (!Array.isArray(points) || !points.every((p) => Array.isArray(p) && p.length >= 2 && p.every((n) => Number.isFinite(Number(n)))))) return fail("points deve ser array de pares [fx,fy] em fracoes 0-1. Ex: {points:[[0.5,0.4]]}");
    const norm = (p) => [Math.min(1, Math.max(0, Number(p[0]))), Math.min(1, Math.max(0, Number(p[1])))];
    try {
      const m = await withCdpRetry(async ({ send }) => {
        await cdpSetFullRender(send);
        if (url) await cdpGoto(send, url);
        let probe = null, clip = null;
        if (selector) {
          try { const pr = await send("Runtime.evaluate", { expression: CONTRAST_PROBE_JS(selector), returnByValue: true }, 10000); probe = pr.result?.value || null; } catch {}
          clip = await cdpElementClip(send, selector);
        }
        // settle: 2 rAF + 120ms antes do pixel (repaint pendente não vira medição falsa)
        try { await send("Runtime.evaluate", { expression: "new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>setTimeout(r,120))))", awaitPromise: true }, 6000); } catch {}
        const shot = await send("Page.captureScreenshot", clip ? { format: "png", clip, captureBeyondViewport: true, fromSurface: true } : { format: "png", fromSurface: true }, 20000);
        return { img: pngPixels(Buffer.from(shot.data, "base64")), probe, clip };
      }, { url }, "cv_browser_contrast");
      const img = m.img, warnings = [], gradient = m.probe?.gradient === true;
      const { ring, center } = contrastPoints(img, 0.5, 0.5);
      const outer = medianColor(img, ring), inner = medianColor(img, Array.isArray(points) && points.length ? points.map(norm) : center);
      if (!outer || !inner) return fail("nenhum pixel amostravel — clip fora da viewport? confira com cv_browser_screenshot", { clip: m.clip || null });
      const ratio = gradient ? null : wcagRatio(outer, inner), delta = oklabDelta(outer, inner);
      if (gradient) warnings.push("fundo em gradiente — medir por pixel nao e valido aqui, use cv_browser_screenshot");
      if (delta < 0.005) warnings.push(`cor do anel e do miolo praticamente identicas (deltaE oklab ${delta}) — o pixel nao diferencia texto de fundo; confira com cv_browser_screenshot`);
      if (Math.min(outer.a, inner.a) < 250) warnings.push(`pixels translucidos (alpha ${Math.min(outer.a, inner.a)}/255) — a mediana pode incluir o que esta atras`);
      let domCheck = null; // cruzamento pixel x DOM: oklch()/oklab() -> sRGB antes de comparar
      try {
        const fg = cssColorToSrgb(m.probe?.color), bg = cssColorToSrgb(m.probe?.background);
        if (fg && bg && !gradient) {
          const dd = oklabDelta(fg, bg), dr = wcagRatio(fg, bg);
          domCheck = { fg: contrastHex(fg), bg: contrastHex(bg), ratio: dr, deltaE: dd, concordaComPixel: ratio == null ? null : Math.abs(dr - ratio) < 2 };
          if (dd < 0.005 && delta >= 0.005) warnings.push("DOM (apos oklch->sRGB) diria cor==fundo — o pixel discorda: use a medicao por pixel");
        }
      } catch {}
      // pixel degenerado (anel==miolo) com DOM confiável discordando = falso positivo do sampling:
      // o resumo usa o DOM (report rmwqc5vt9)
      const pixelSuspeito = ratio != null && domCheck && domCheck.ratio != null && Math.abs(domCheck.ratio - ratio) >= 2 && (ratio <= 1.2 || delta < 0.01);
      const ratioFinal = pixelSuspeito ? domCheck.ratio : ratio;
      if (pixelSuspeito) warnings.push(`pixel degenerado (${ratio}:1, anel==miolo) — DOM mede ${domCheck.ratio}:1; resumo usa o DOM`);
      const level = ratioFinal == null ? "n/a (gradiente)" : ratioFinal >= 7 ? "AAA" : ratioFinal >= 4.5 ? "AA" : ratioFinal >= 3 ? "AA-large" : "FAIL";
      return devOut({ status: "success", summary: latin1Clean(`Contraste ${pixelSuspeito ? "DOM (pixel degenerado)" : "por pixel"} ${ratioFinal == null ? "indisponivel (gradiente)" : `${ratioFinal}:1 (${level})`} — ${selector ? `[${selector}] ` : "viewport "}${contrastHex(outer)} x ${contrastHex(inner)} (deltaE ${delta}, ${outer.samples}+${inner.samples} px${warnings.length ? `, ${warnings.length} aviso(s)` : ""})`), data: { ratio, ratio_efetivo: ratioFinal, origem: pixelSuspeito ? "dom" : "pixel", level, limiares: { AA: 4.5, AAA: 7 }, anel: { hex: contrastHex(outer), amostras: outer.samples, alpha: outer.a }, miolo: { hex: contrastHex(inner), amostras: inner.samples, alpha: inner.a }, deltaE_oklab: delta, clip: m.clip || null, imagem: { width: img.width, height: img.height, channels: img.channels }, domCheck, warnings }, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_browser_screenshot", reason: "Confirmar o que foi medido" }] });
    } catch (e) { return fail(`contrast falhou: ${/dica acionavel/.test(String(e?.message || "")) ? e.message : `${e.message} — dica acionavel: confira o selector com cv_browser_snapshot, CHROME_BIN/porta CDP, ou meça sem selector`}`); }
  },
});
