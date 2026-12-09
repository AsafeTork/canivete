// canivete — contexto compartilhado: config universal (env), registro, helpers.
// Universal: sem fallback de projeto; CWD = CANIVETE_CWD || cwd().
import { spawn, execSync } from "node:child_process";
import { mkdir, writeFile, unlink, stat, rename, open, chmod } from "node:fs/promises";
import { readFileSync, readdirSync, statSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { homedir, tmpdir } from "node:os";
import { DEFAULT_PROFILE, normalizeProfile, charterText } from "../core/agent-profile.mjs";

const HOME = homedir();
function envStr(name, def) {
  return process.env[name] || def;
}
function envNum(name, def) {
  return Number(process.env[name]) || def;
}
function envBool(name, def) {
  const raw = process.env[name];
  if (raw == null || raw === "") return def;
  const s = String(raw).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return def;
}
const KNOWN_CANIVETE_ENVS = new Set([
  "CANIVETE_CWD",
  "CANIVETE_CONFIG_DIR",
  "CANIVETE_NO_AUTOUPDATE",
  "CANIVETE_AUTOUPDATE_MS",
  "CANIVETE_CTX_BUDGET",
  "CANIVETE_WALK_CAP",
  "CANIVETE_WALK_DEPTH",
  "CANIVETE_SERVE_PORT",
  "CANIVETE_SERVE_URL",
  "CANIVETE_TASK_MODE",
  "CANIVETE_TASK_ENABLE",
  "CANIVETE_RUNNER",
  "CANIVETE_RUN_TEMPLATE",
  "CANIVETE_SERVER_NAME",
  "CANIVETE_GH_CONFIG_DIR",
  "CANIVETE_CS_EXEC_TMO",
  "CANIVETE_CS_SCOPES",
  "CANIVETE_LLM_BASE_URL",
  "CANIVETE_LLM_API_KEY",
  "CANIVETE_LLM_MODEL",
  "CANIVETE_LLM_PROVIDER",
  "CANIVETE_LLM_2_BASE_URL",
  "CANIVETE_LLM_2_API_KEY",
  "CANIVETE_LLM_2_MODEL",
  "CANIVETE_LLM_3_BASE_URL",
  "CANIVETE_LLM_3_API_KEY",
  "CANIVETE_LLM_3_MODEL",
  "CANIVETE_LLM_4_BASE_URL",
  "CANIVETE_LLM_4_API_KEY",
  "CANIVETE_LLM_4_MODEL",
  "CANIVETE_LLM_5_BASE_URL",
  "CANIVETE_LLM_5_API_KEY",
  "CANIVETE_LLM_5_MODEL",
  "CANIVETE_LLM_TIMEOUT",
  "CANIVETE_LLM_MAX_TOKENS",
  "CANIVETE_LLM_TOTAL_TIMEOUT",
  "CANIVETE_AGENTS",
  "CANIVETE_BRIDGE_PORT",
  "CANIVETE_BROWSER_ALLOW_PRIVATE",
  "CANIVETE_BROWSER_FULLRENDER",
  "CANIVETE_BROWSER_PDF_TIMEOUT_MS",
  "CANIVETE_BROWSER_TIMEOUT_MS",
  "CANIVETE_CDP_PORT",
  "CANIVETE_CDP_TIMEOUT",
  "CANIVETE_CDP_OWNER_PORT",
  "CANIVETE_CDP_OWNER_DIR",
  "CANIVETE_CHROME_BIN",
  "CANIVETE_CHROME_IDLE_MS",
  "CANIVETE_CHROME_LOWMEM",
  "CANIVETE_CHROME_PROFILE",
  "CANIVETE_DB_TIMEOUT_MS",
  "CANIVETE_ELEMREPORTS_FILE",
  "CANIVETE_EXPORT_TIMEOUT_MS",
  "CANIVETE_HOST_GUARD_MS",
  "CANIVETE_MAX_BODY",
  "CANIVETE_MAX_MSG_CHARS",
  "CANIVETE_MAX_MSGS",
  "CANIVETE_MAX_POLLS",
  "CANIVETE_MODELS_FILE",
  "CANIVETE_SEARCH_MAX",
  "CANIVETE_TASK_PREFIX",
  "CANIVETE_TOKEN",
  "CANIVETE_TOKEN_FILE",
  "CANIVETE_UB_CHUNK",
  "CANIVETE_UB_MAXPAY",
  "CANIVETE_UB_MON_QUIET",
  "CANIVETE_UB_TIMEOUT",
  "CANIVETE_WATCH",
  "CANIVETE_WATCH_MAIN",
]);
try {
  const unknown = Object.keys(process.env).filter((k) => k.startsWith("CANIVETE_") && !KNOWN_CANIVETE_ENVS.has(k));
  if (unknown.length) console.error(`[canivete] unknown CANIVETE_* env var(s) (possible typo): ${unknown.join(", ")}`);
} catch {}
let CWD = envStr("CANIVETE_CWD", process.cwd());
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "coverage", ".next", ".cache"]);
const MAX_OUT = 30000;
const UA = "Mozilla/5.0 (X11; Linux x86_64) Canivete/1.0";

// REGRA DO DONO (global): sleep é PROIBIDO — NÃO ESPERA, MONITORE. Nenhum caminho de comando
// pode esperar cego (bash local, gh/codespace remoto, background): dispare a ação e confirme
// com polling curto de status/log. Fonte única: SLEEP_RE + SLEEP_BLOCK (exportados; guard nas
// entradas dos tools + rede no funil exec()).
export const SLEEP_RE = /\bsleep\b/i;
export const SLEEP_BLOCK = "sleep PROIBIDO (regra do dono, global) — NÃO ESPERA, MONITORE: dispare a ação e confirme com polling curto de status/log (ex: cv_manage_background_process read_logs, tail do log via exec curta; tarefa longa: nohup cmd > log 2>&1 & e leia o log em chamada nova). Para BUSCAR a palavra \"sleep\" em código, use cv_grep (não bash).";

// Perfil autônomo persistente do dono (fonte única — ver core/agent-profile.mjs):
// ~/.config/canivete/agent-profile.json, lido por chamada (mtime cache) para valer já
// na próxima sessão/task sem restart. Ausente/inválido cai no DEFAULT (nível 1).
export function caniveteConfigDir() { return envStr("CANIVETE_CONFIG_DIR", join(HOME, ".config/canivete")); }
export function agentProfilePath() { return join(caniveteConfigDir(), "agent-profile.json"); }
export function secretsPath() { return join(caniveteConfigDir(), "secrets.json"); }
export function servicesPath() { return join(caniveteConfigDir(), "services.json"); }
let _profileCache = { mtime: -1, value: null };
export function loadAgentProfile() {
  try {
    const p = agentProfilePath();
    const mtime = statSync(p).mtimeMs;
    if (_profileCache.value && _profileCache.mtime === mtime) return _profileCache.value;
    const raw = readFileSync(p, "utf8");
    if (raw.length > 20000) throw new Error("perfil grande demais");
    const value = normalizeProfile(JSON.parse(raw));
    _profileCache = { mtime, value };
    return value;
  } catch { return _profileCache.value && _profileCache.mtime >= 0 ? _profileCache.value : normalizeProfile(DEFAULT_PROFILE); }
}
export function agentCharter() { return charterText(loadAgentProfile()); }
// Anti-auto-amplificação: perfil/vault/registro só mudam pelas tools próprias
// (cv_agent_profile/cv_secrets/cv_services), nunca por escrita genérica de arquivo.
export function isProtectedConfigPath(p) {
  try {
    const abs = String(p || "").startsWith("/") ? String(p) : join(CWD, String(p || ""));
    const targets = [agentProfilePath(), secretsPath(), servicesPath()];
    return targets.some((t) => abs === t);
  } catch { return false; }
}

const TOOLS = new Map();

const CTX = { calls: 0, chars: 0, byTool: new Map(), t0: Date.now() };
const CTX_BUDGET = envNum("CANIVETE_CTX_BUDGET", 200000); // chars de saída nesta sessão
// Chamadas idênticas com resultado idêntico não precisam reenviar o mesmo texto
// ao contexto da IA na terceira repetição. Só vale para resposta puramente textual.
let DOOM_LAST = "";
let DOOM_STREAK = 0;
function doomHash(s) {
  s = String(s ?? "");
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (((h << 5) + h + s.charCodeAt(i)) >>> 0);
  return h.toString(36);
}
function doomSig(name, args, resultText) {
  return `${name}:${doomHash(JSON.stringify(args ?? null))}:${doomHash(resultText)}`;
}
function reg(name, definition) {
  const orig = definition.run;
  definition.run = async (args, context) => {
    const r = await orig(args, context);
    try {
      // FIX 2: catálogo ganha lista de params por tool (ver annotateToolLines) — ANTES do cap p/ o teto valer no texto enriquecido.
      if (name === "cv_tools_info" && r?.content?.[0] && typeof r.content[0].text === "string") {
        r.content[0].text = capOut(annotateToolLines(r.content[0].text));
      }
    } catch {}
    try {
      if (r?.content?.length === 1 && r.content[0]?.type === "text") {
        const resultText = String(r.content[0].text ?? "");
        const sig = doomSig(name, args, resultText);
        DOOM_STREAK = sig === DOOM_LAST ? DOOM_STREAK + 1 : 1;
        DOOM_LAST = sig;
        if (DOOM_STREAK >= 3) {
          r.content[0].text = `[REPETIÇÃO ${DOOM_STREAK}×] ${name} devolveu o mesmo resultado para os mesmos argumentos. Consulte a resposta anterior ou mude a consulta.`;
        }
      } else { DOOM_LAST = ""; DOOM_STREAK = 0; }
    } catch { DOOM_LAST = ""; DOOM_STREAK = 0; }
    try {
      CTX.calls++;
      CTX.chars += JSON.stringify(r).length;
      CTX.byTool.set(name, (CTX.byTool.get(name) || 0) + 1);
    } catch {}
    return r;
  };
  TOOLS.set(name, { name, ...definition, public: definition.public !== false, _run: orig });
}

function out(text, error) {
  const result = { content: [{ type: "text", text: String(text) }] };
  if (error) result.isError = true;
  return result;
}

function trimOut(s, n = MAX_OUT) {
  s = String(s);
  return s.length > n ? s.slice(0, n) + `\n...[truncated ${s.length - n} chars]` : s;
}

function capOut(s) {
  return trimOut(s, 8000);
}

function fpath(p) {
  if (typeof p !== "string" || !p) throw new Error("path is required (string)");
  if (p.startsWith("/")) return p;
  if (p.startsWith("~")) return join(HOME, p.slice(1));
  return join(CWD, p);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const WALK_CAP = envNum("CANIVETE_WALK_CAP", 8000); // culpa do dev se varrer o disco (era ilimitado)
const WALK_MAX_DEPTH = envNum("CANIVETE_WALK_DEPTH", 8); // teto de profundidade: evita varrer disco no hot-path (sync readdir por nível)
// binários/mídias que nunca contêm símbolo pesquisável (culpa do dev se ler lixo)
const BIN_EXT = new Set("png,jpg,jpeg,gif,bmp,ico,webp,mp4,mkv,webm,mp3,ogg,wav,flac,ttf,otf,woff,woff2,zip,tar,gz,xz,7z,bz2,deb,rpm,exe,msi,dmg,iso,img,so,dll,dylib,a,o,class,pyc,pyo,db,sqlite,sqlite-journal,dat,bin,pdf,doc,docx,xls,xlsx,ppt,pptx,epub,torrent,lock,map".split(","));
function isSkippable(f) {
  const i = String(f).toLowerCase().lastIndexOf(".");
  return i >= 0 && BIN_EXT.has(String(f).toLowerCase().slice(i + 1));
}
function walkFiles(root, outArr, rel = "", depth = 0) {
  if (outArr.length >= WALK_CAP) return;
  if (depth > WALK_MAX_DEPTH) return; // hot-path: readdirSync recursivo limitado
  let entries;
  try {
    entries = readdirSync(join(root, rel), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (outArr.length >= WALK_CAP) return;
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      if (rel && e.name.startsWith(".")) continue; // ocultas aninhadas (top-level explícito passa)
      walkFiles(root, outArr, rel ? join(rel, e.name) : e.name, depth + 1);
    } else if (e.isFile()) {
      const fname = rel ? join(rel, e.name) : e.name;
      if (isSkippable(fname)) continue; // binário nunca tem símbolo pesquisável — poupa readFileSync a jusante
      outArr.push(fname);
    }
  }
}

function humanSize(n) {
  if (n < 1024) return `${n}B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)}K`;
  return `${(n / 1048576).toFixed(1)}M`;
}

async function exec(cmd, args, { timeout = 120000, cwd = CWD, env = {} } = {}) {
  // rede global do guard sleep (regra do dono): cobre TODO caminho que passa pelo funil —
  // inclusive cmd remoto do codespace (chega como args do gh) e call sites futuros. RESOLVE
  // (não lança) com sentinel code=-2 p/ nunca quebrar o contrato do callers.
  const atext = String(cmd) + " " + (args || []).map(String).join(" ");
  if (SLEEP_RE.test(atext))
    return { code: -2, so: "", se: SLEEP_BLOCK, killed: false, error: "sleep-denied" };
  // perfil/vault/serviços só via tools próprias — shell não escreve neles (anti-auto-amplificação).
  if ([agentProfilePath(), secretsPath(), servicesPath()].some((p) => atext.includes(p)))
    return { code: -2, so: "", se: "caminho protegido (perfil/vault/serviços): use cv_agent_profile/cv_secrets/cv_services", killed: false, error: "protected-config-denied" };
  return new Promise((resolveP) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let so = "";
    let se = "";
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill("SIGKILL");
    }, timeout);
    child.stdout.on("data", (d) => (so += d));
    child.stderr.on("data", (d) => (se += d));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveP({ code, so, se, killed, error: null });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolveP({ code: -1, so, se, killed, error: err.message });
    });
  });
}

async function httpJson(url, { timeout = 30000, headers = {}, method, body } = {}) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeout);
  try {
    const res = await fetch(url, {
      signal: ac.signal,
      redirect: "follow",
      method: method || "GET",
      headers: { "user-agent": UA, ...headers },
      body: body || undefined,
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { status: res.status, data, text };
  } catch (e) {
    return { status: 0, data: null, text: e.message };
  } finally {
    clearTimeout(t);
  }
}

// escrita ATÔMICA (#49: disco cheio zerava arquivo — writeFile direto trunca antes de falhar).
// tmp no MESMO dir (rename atômico, mesmo fs) + fsync (ENOSPC aparece antes do rename)
// + preserva mode/uid/gid do original (rename trocaria o dono p/ o escritor).
async function atomicWriteFile(p, content, encoding = "utf8") {
  const tmp = `${p}.tmp-${process.pid}-${Date.now().toString(36)}`;
  let st = null;
  try { st = statSync(p); } catch {}
  const fh = await open(tmp, "w", st ? st.mode & 0o777 : 0o666);
  try {
    await fh.writeFile(content, encoding);
    await fh.sync();
    if (st) {
      try { await fh.chown(st.uid, st.gid); } catch {}
      try { await fh.chmod(st.mode & 0o777); } catch {}
    }
  } catch (e) {
    try { await fh.close(); } catch {}
    try { await unlink(tmp); } catch {}
    throw e;
  }
  await fh.close();
  await rename(tmp, p);
}

// FIX 1 (regra do feedback: a recuperação não pode ser enterrada no fim de uma linha run-on):
// `hint` (array de strings curtas) renderiza como linhas PRÓPRIAS `→ DICA: ...` ANTES do resumo/JSON —
// a primeira coisa que o agente lê num erro. Campo opcional: sem hint a saída é byte-idêntica ao formato antigo.
function hintPrefix(hint) {
  const items = Array.isArray(hint) ? hint : hint == null || hint === "" ? [] : [hint];
  const lines = [];
  for (const h of items) {
    if (h == null) continue;
    const t = String(h).trim();
    if (t) lines.push(`${HINT_PREFIX}${t}`);
  }
  return lines.length ? `${lines.join("\n")}\n` : "";
}
// Alternativa de recuperação pronta p/ espalhar no devOut: devOut({ status:"error", summary:..., ...fallbackHint("use cv_browser_snapshot") }).
function fallbackHint(alt) {
  const items = Array.isArray(alt) ? alt : [alt];
  return { hint: items.map((s) => String(s ?? "").trim()).filter(Boolean) };
}

function devOut({ status = "success", summary = "", data = {}, telemetry = {}, next = [], refs = [], hint = [] }) {
  const usefulTelemetry = Object.fromEntries(Object.entries(telemetry).filter(([key, value]) =>
    key !== "execution_time_ms" && !(key === "tokens_saved" && !value)));
  const payload = {
    status,
    summary,
    ...(data && Object.keys(data).length ? { data } : {}),
    ...(next.length ? { next_suggested_actions: next } : {}),
    ...(refs.length ? { context_refs: refs } : {}),
    ...(Object.keys(usefulTelemetry).length ? { telemetry: usefulTelemetry } : {}),
  };
  return out(hintPrefix(hint) + JSON.stringify(payload), status === "error");
}

// FIX 2: signature truncada no harness some com o catálogo — cada tool do cv_tools_info lista seus params.
// cv_x [a|b|c] — desc : property names top-level do inputSchema, na ordem de declaração.
// Cap por contagem (nenhum nome é cortado); tool sem params fica byte-idêntica.
const HINT_PREFIX = "\u2192 DICA: "; // → DICA:
const TOOL_LINE_SEP = " \u2014 "; // mesmo separador de server.mjs g(): `${t.name} — ${first(desc)}`
const PARAM_SEP = "|";
const PARAMS_PER_LINE = 12; // cobre toda tool real (maior schema: 42 em cv_ubrowser_act → corta só a cauda)
function paramNames(inputSchema) {
  const props = inputSchema && typeof inputSchema === "object" ? inputSchema.properties : null;
  if (!props || typeof props !== "object" || Array.isArray(props)) return [];
  return Object.keys(props).filter((k) => typeof k === "string" && k.length > 0);
}
function paramsSuffix(inputSchema, cap = PARAMS_PER_LINE) {
  const names = paramNames(inputSchema);
  if (!names.length) return "";
  const lim = Math.max(1, Number(cap) || PARAMS_PER_LINE);
  const shown = names.slice(0, lim);
  const rest = names.length - shown.length;
  return ` [${shown.join(PARAM_SEP)}${rest > 0 ? `${PARAM_SEP}\u2026+${rest}` : ""}]`; // …+N = quantos params restam sem listar
}
// Reescreve as linhas `<tool> — <desc>` do catálogo inserindo a lista de params antes do separador.
// Linhas sem tool conhecida (cabeçalho, grupos, hint) passam intactas.
function annotateToolLines(text, tools = TOOLS, cap = PARAMS_PER_LINE) {
  const map = tools instanceof Map ? tools : new Map(Object.entries(tools || {}));
  const get = (n) => (map && typeof map.get === "function" ? map.get(n) : undefined);
  return String(text ?? "")
    .split("\n")
    .map((line) => {
      const i = line.indexOf(TOOL_LINE_SEP);
      if (i <= 0) return line;
      const name = line.slice(0, i);
      const t = get(name);
      if (!t) return line;
      const suffix = paramsSuffix(t.inputSchema, cap);
      return suffix ? `${name}${suffix}${line.slice(i)}` : line;
    })
    .join("\n");
}
function estTokens(s) {
  return Math.ceil(String(s || "").length / 4);
}
function ctxStatusText() {
  const pct = CTX_BUDGET ? (CTX.chars / CTX_BUDGET) * 100 : 0;
  const base = `ctx: ${CTX.calls} calls, ${CTX.chars}/${CTX_BUDGET} chars (${pct.toFixed(1)}%)`;
  return pct > 80 ? `${base} — dica: uso >80%, prefira mode:distill/compact` : base;
}

function sendToHost(obj) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");
}

// Rotação de JSONL (cap de linhas, descarta as mais antigas) — ÚNICA impl (inbox do
// cv_report e mon-log da ponte; elemreports tem variante própria p/ preservar abertos).
// Atômica: disco cheio NUNCA trunca o original (#49).
export function pruneJsonl(p, cap) {
  try {
    if (!existsSync(p)) return;
    const raw = readFileSync(p, "utf8");
    if (!raw) return;
    const lines = raw.split("\n").filter((l) => l.length > 0);
    if (lines.length >= cap) atomicWriteFile(p, lines.slice(-(cap - 1)).join("\n") + "\n", "utf8");
  } catch {}
}
const visibleTools = () => [...TOOLS.values()].filter((tool) => tool.public !== false);
const toolCount = () => visibleTools().length;

export { HOME, CWD, SKIP_DIRS, MAX_OUT, UA, TOOLS, reg, out, trimOut, fpath, escapeRe, walkFiles, humanSize, exec, httpJson, sendToHost, devOut, fallbackHint, PARAMS_PER_LINE, estTokens, ctxStatusText, WALK_CAP, isSkippable, CTX, CTX_BUDGET, atomicWriteFile, visibleTools, toolCount };
