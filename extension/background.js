// id: bg — ponte MV3: long-poll, grupos, CDP e despacho de comandos
// UBrowser Bridge — service worker.
// Conecta no bridge local (MCP) via long-poll HTTP e executa comandos NESTE Chrome logado.
// Kill switch: enabled=false pausa tudo (popup).
const DEFAULT_URL = "http://127.0.0.1:19422";
let settings = { token: "", enabled: true, url: DEFAULT_URL, actionMode: "full", accessMode: "all", allowedSites: [] };
let running = false;

// Log verboso opt-in: chrome.storage.local { UB_DEBUG: true } (default off).
// Transições online/offline usam logd(); erros mantêm console.* / diag.lastError.
let UB_DEBUG = false;
function logd(...args) { if (UB_DEBUG) console.log(...args); }

// mon-hook quiet: NÃO wrappa console.* da página → extension-Inspector limpo.
// Fonte: cfg.monQuiet da ponte (/hello; env CANIVETE_UB_MON_QUIET, default 1).
let UB_MON_QUIET = true;

async function load() {
  const s = await chrome.storage.local.get(["token", "enabled", "url", "UB_DEBUG", "profileLabel", "ubMonQuiet", "actionMode", "accessMode", "allowedSites", "telemetryMode"]);
  settings = { token: s.token || "", enabled: s.enabled !== false, url: s.url || DEFAULT_URL };
  settings.profileLabel = String(s.profileLabel || "").slice(0, 60); // rotas p/ perfil (ubResolveProfile na ponte)
  settings.actionMode = ["observe", "navigate", "full"].includes(s.actionMode) ? s.actionMode : "full";
  settings.accessMode = s.accessMode === "selected" ? "selected" : "all";
  settings.allowedSites = cleanSites(s.allowedSites);
  settings.telemetryMode = s.telemetryMode === "diagnostic" ? "diagnostic" : "fast";
  UB_DEBUG = s.UB_DEBUG === true;
  UB_MON_QUIET = settings.telemetryMode !== "diagnostic";
}
chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== "local") return;
  if (ch.token) settings.token = ch.token.newValue || "";
  if (ch.enabled) settings.enabled = ch.enabled.newValue !== false;
  if (ch.url) settings.url = ch.url.newValue || DEFAULT_URL;
  if (ch.UB_DEBUG) UB_DEBUG = ch.UB_DEBUG.newValue === true;
  if (ch.actionMode) settings.actionMode = ["observe", "navigate", "full"].includes(ch.actionMode.newValue) ? ch.actionMode.newValue : "full";
  if (ch.accessMode) settings.accessMode = ch.accessMode.newValue === "selected" ? "selected" : "all";
  if (ch.allowedSites) settings.allowedSites = cleanSites(ch.allowedSites.newValue);
  if (ch.telemetryMode) {
    settings.telemetryMode = ch.telemetryMode.newValue === "diagnostic" ? "diagnostic" : "fast";
    UB_MON_QUIET = settings.telemetryMode !== "diagnostic";
    chrome.storage.local.set({ ubMonQuiet: UB_MON_QUIET }).catch(() => {});
  }
  if (ch.actionMode || ch.accessMode || ch.allowedSites || ch.telemetryMode) {
    try { setTimeout(() => { if (settings.enabled && settings.token) hello(true).catch(() => {}); }, 300); } catch {}
  }
  if (ch.profileLabel !== undefined) {
    settings.profileLabel = String(ch.profileLabel.newValue || "").slice(0, 60);
    // label novo → /hello forçado (bypass da janela de 3s): a ponte roteia agora,
    // sem depender de reinício do SW.
    try { setTimeout(() => { hello(true).catch(() => {}); }, 300); } catch {}
  }
});
function cleanSites(value) {
  return [...new Set((Array.isArray(value) ? value : []).map((s) => String(s || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/:\d+$/, "")).filter((s) => s && /^[a-z0-9.-]+$/.test(s) && !s.startsWith(".") && !s.endsWith(".")))].slice(0, 100);
}
function siteAllowed(url) {
  if (settings.accessMode !== "selected") return true;
  let host; try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  return settings.allowedSites.some((site) => host === site || host.endsWith("." + site));
}
function modeAllowed(cmd) {
  if (settings.actionMode === "full" || cmd === "ping" || cmd === "tab.diag") return true;
  if (cmd === "tabs.list" || /^(tab\.(overview|read|snapshot|scan|shot|count|attr|html|state|wait|waittext))$/.test(cmd)) return true;
  return settings.actionMode === "navigate" && /^(tab\.(goto|new|back|forward|reload|activate|focus|scroll|select))$/.test(cmd);
}
// cursor-remoto: detach best-effort ao fechar aba (evita sessão zombie que bloquearia o próximo attach).
try {
  chrome.tabs.onRemoved.addListener((tabId) => {
    try { chrome.debugger.detach({ tabId }).catch(() => {}); } catch {}
    try { chrome.storage.session.remove([`ubProgressPanel:${tabId}`, `ubCompanion:${tabId}`]).catch(() => {}); } catch {}
  });
} catch {}

const UB_EXPECTED = "28"; // versão do content.js — mismatch = AUTO-REINJETA do disco (sem reload, sem tela)
// Versão do próprio worker (manifest): reportada no /hello + tab.diag → cv_ubrowser_status
// mostra o que está RODANDO aí (acaba com o adivinhar "será que recarregou?").
const UB_BG = (() => { try { return chrome.runtime.getManifest().version; } catch { return "?"; } })();
// Identidade persistente deste perfil/instância da extensão — permite à ponte
// rotear comandos ao perfil certo quando vários perfis estão ativos.
let UB_CLIENT_ID = null;
let UB_CLIENT_P = null; // chamada em curso: 2+ chamadas concorrentes (hello+poll) compartilham UM id
async function ubClientId() {
  if (UB_CLIENT_ID) return UB_CLIENT_ID;
  if (!UB_CLIENT_P) {
    UB_CLIENT_P = (async () => {
      let id = null;
      try {
        const s = await chrome.storage.local.get("ubClientId");
        if (s && s.ubClientId) id = s.ubClientId; // persistente: sobrevive ao SW
      } catch {}
      if (!id) { // storage indisponível: id estável NO BOOT (antes: id novo a cada call = lixo no bridge)
        id = (typeof crypto !== "undefined" && crypto.randomUUID) ? crypto.randomUUID() : (Math.random().toString(36).slice(2) + Date.now().toString(36));
        try { await chrome.storage.local.set({ ubClientId: id }); } catch {}
      }
      return id;
    })();
    try { UB_CLIENT_ID = await UB_CLIENT_P; } catch { UB_CLIENT_ID = "anon-" + Date.now().toString(36); }
  } else {
    UB_CLIENT_ID = await UB_CLIENT_P;
  }
  return UB_CLIENT_ID;
}
const injectedTabs = new Set(); // fallback manual 1x por aba/sessão (registro cobre o resto)
const ubPushLast = new Map(); // debounce do /ubpush por tabId (4s)
// ubpush trailing-edge (v14): 1ª borda envia na hora (leading); rajada dentro da
// janela de 4s acumula (última vale) e descarrega na borda com `dropped:N` —
// nada some em silêncio. Puro agendamento + I/O isolado em ubPushSend; nunca lança.
const ubPushPend = new Map(); // tabId → {entry, dropped, timer}
async function ubPushSend(tabId, entry, dropped) {
  try {
    let tab = null;
    try { tab = await chrome.tabs.get(tabId); } catch {}
    await fetch(settings.url + "/ubpush", {
      method: "POST",
      headers: { "content-type": "application/json", "x-token": settings.token || "" },
      body: JSON.stringify({ tabId, title: (tab && tab.title) || "", url: (tab && tab.url) || "", entries: [entry].slice(0, 3), ...((dropped || 0) > 0 ? { dropped } : {}) }),
      signal: AbortSignal.timeout(8000),
    }).catch(() => {});
  } catch {}
}
function ubPushFlush(tabId) {
  try {
    const p = ubPushPend.get(tabId);
    if (!p) return;
    ubPushPend.delete(tabId);
    ubPushLast.set(tabId, Date.now());
    if (ubPushLast.size > 20) ubPushLast.delete(ubPushLast.keys().next().value);
    ubPushSend(tabId, p.entry, p.dropped || 0);
  } catch {}
}

// ---- elem reports (marcação humana de elemento) — cache por origin + sync c/ a ponte ----
// Fonte canônica = ~/.config/canivete/reports-elementos.jsonl (servidor). Aqui só um espelho
// em chrome.storage.local p/ o content re-aplicar os highlights no boot sem rede; staleness
// 60s + job "elem.changed" (notify do servidor) + sync de segurança no alarm de 1 min.
const UB_ELEM_TTL = 60000;
async function ubElemOrigin(url) {
  try { return new URL(String(url || "")).origin; } catch { return null; }
}
async function ubElemCacheGet() {
  try {
    const s = await chrome.storage.local.get("ubElemReports");
    const c = s && s.ubElemReports;
    return (c && typeof c === "object" && !Array.isArray(c)) ? c : {};
  } catch { return {}; }
}
async function ubElemCacheSet(cache) {
  try {
    const keys = Object.keys(cache).sort((a, b) => (cache[b].fetchedAt || 0) - (cache[a].fetchedAt || 0));
    for (const k of keys.slice(30)) delete cache[k]; // cap de origins (os mais frescos ficam)
    await chrome.storage.local.set({ ubElemReports: cache });
  } catch {}
}
async function ubElemFetch(origin, force) {
  // busca os reports da origin na ponte (GET /elemreports, slim) e atualiza o cache.
  // Nunca lança: ponte fora = devolve o cache atual (highlights antigos batem certo).
  try {
    if (!origin) return [];
    const cache = await ubElemCacheGet();
    const cur = cache[origin];
    if (!force && cur && Date.now() - (cur.fetchedAt || 0) < UB_ELEM_TTL) return Array.isArray(cur.reports) ? cur.reports : [];
    const r = await fetch(settings.url + "/elemreports?base_url=" + encodeURIComponent(origin), {
      headers: { "x-token": settings.token || "" }, signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) return (cur && Array.isArray(cur.reports)) ? cur.reports : [];
    const j = await r.json().catch(() => null);
    const reports = (j && Array.isArray(j.items)) ? j.items : [];
    cache[origin] = { fetchedAt: Date.now(), reports };
    await ubElemCacheSet(cache);
    return reports;
  } catch { return []; }
}
async function ubElemApplyToTabs(origin, reports) {
  // empurra os reports para as abas da origin (content re-aplica: some o resolvido, entra o novo)
  try {
    const tabs = await chrome.tabs.query({});
    for (const t of tabs) {
      try {
        if (!t.id) continue;
        if ((await ubElemOrigin(t.url)) !== origin) continue;
        chrome.tabs.sendMessage(t.id, { cmd: "elem.apply", args: { reports } }).catch(() => {});
      } catch {}
    }
  } catch {}
}

// registra content.js permanente: injeta sozinho em toda página http/https (sobrevive a F5/navegação)
(async () => {
  try {
    await chrome.scripting.unregisterContentScripts({ ids: ["ub-main"] }).catch(() => {});
    await chrome.scripting.registerContentScripts([
      { id: "ub-main", matches: ["http://*/*", "https://*/*"], js: ["content.js"], runAt: "document_start", persistAcrossSessions: true },
    ]);
  } catch (e) { diag.lastError = "regcs: " + String(e.message || e).slice(0, 100); }
})();
// mon-hook (MAIN, observabilidade console+rede): mesmo padrão do ub-main acima —
// páginas novas já nascem com `hooked:true` sem precisar de ping-falha prévio.
(async () => {
  try {
    await chrome.scripting.unregisterContentScripts({ ids: ["ub-mon"] }).catch(() => {});
    await chrome.scripting.registerContentScripts([
      { id: "ub-mon", matches: ["http://*/*", "https://*/*"], js: ["mon-hook.js"], runAt: "document_start", persistAcrossSessions: true, world: "MAIN" },
    ]);
  } catch (e) { diag.lastError = "regmon: " + String(e.message || e).slice(0, 100); }
})();

async function activeTabId() {
  const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!t) throw new Error("sem aba ativa");
  return t.id;
}

function withTimeout(p, ms, what) {
  return Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(what + " (timeout " + ms / 1000 + "s — recarregue a página)")), ms)),
  ]);
}

// robustez: aba pode fechar no meio da ação — traduz "No tab with id" p/ erro claro
function isNoTabErr(e) {
  return /no tab with id/i.test(String(e?.message || e || ""));
}
async function getTabOrThrow(id) {
  try {
    return await chrome.tabs.get(id);
  } catch (e) {
    if (isNoTabErr(e)) throw new Error("aba fechou no meio da ação — reliste tabs");
    throw e;
  }
}

async function ensureContent(tabId) {
  // hot-update: disco é a verdade; mismatch de versão = reinjeta sozinho (nunca pede F5/reload)
  let lastErr = "sem resposta";
  let stale = false;
  for (let i = 0; i < 4; i++) {
    try {
      const r = await withTimeout(chrome.tabs.sendMessage(tabId, { cmd: "ping" }), 4000, "content ping");
      if (r?.ok && r?.data?.v === UB_EXPECTED) return;
      if (r?.ok) { stale = true; lastErr = "conteúdo v" + (r?.data?.v || "?") + " (reinjetando v" + UB_EXPECTED + ")"; break; }
      throw new Error(r?.error || "sem content");
    } catch (e) {
      lastErr = e.message || String(e);
      if (/chrome:\/\/|cannot access|no tab/i.test(lastErr)) throw new Error(lastErr);
      await new Promise((r) => setTimeout(r, 250)); // espaçamento entre retries, não espera de processo
    }
  }
  injectedTabs.delete(tabId); // garante reinjeção (mesmo se já injetado antes)
  try {
    await withTimeout(chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] }), 12000, "injetar content");
    injectedTabs.add(tabId);
    // hook de observabilidade (console+rede, mundo MAIN, idempotente) — sem permissão nova.
    // v4: mon-hook primeiro, setter DEPOIS — __ubMon.quiet flipa ao vivo; reinício de SW
    // no meio de um mount perde quiet? O próximo ensure corrige sem F5 (setter depois do mount).
    try { await withTimeout(chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", files: ["mon-hook.js"] }), 8000, "injetar mon-hook"); } catch {}
    try { await withTimeout(chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func: (q) => { try { window.__ubMonQuiet = !!q; const m = window.__ubMon; if (m && m.v >= 3) m.quiet = !!q; } catch {} }, args: [!!UB_MON_QUIET] }), 4000, "injetar mon-flag"); } catch {}
    await new Promise((r) => setTimeout(r, 250)); // espaçamento p/ content inicializar após injeção
    const r = await withTimeout(chrome.tabs.sendMessage(tabId, { cmd: "ping" }), 4000, "content ping2");
    if (r?.ok) return; // aceita a versão do disco (verdade atual)
  } catch (e) { lastErr = e.message || String(e); }
  throw new Error("página sem responder (" + lastErr.slice(0, 100) + ") — recarregue a página (F5)");
}

async function ask(tabId, cmd, args) {  await ensureContent(tabId);  const timed = Number(args?.durationMs || 0) + Number(args?.hoverMs || 0); const waitMs = Math.max(15000, Number.isFinite(timed) ? timed + 10000 : 15000); const r = await withTimeout(chrome.tabs.sendMessage(tabId, { cmd, args }), waitMs, "content " + cmd);
  if (!r?.ok) throw new Error(r?.error || "content falhou");
  return r.data;
}

function normWait(a) {
  const requested = a?.waitMs == null ? 1800 : Number(a.waitMs);
  return Number.isFinite(requested) ? Math.max(0, requested) : 1800;
}

async function groupCaniveteTab(tabId, windowId) {
  const title = "Canivete · agente";
  const groups = await chrome.tabGroups.query({ windowId });
  let group = groups.find((item) => item.title === title);
  if (group) {
    await chrome.tabs.group({ tabIds: [tabId], groupId: group.id });
    if (group.color !== "green") {
      try { group = await chrome.tabGroups.update(group.id, { color: "green" }); } catch {}
    }
  }
  else {
    const groupId = await chrome.tabs.group({ tabIds: [tabId] });
    group = await chrome.tabGroups.update(groupId, { title, color: "green", collapsed: false });
  }
  if (!group) throw new Error("Chrome não criou o grupo de abas do Canivete");
  return { id: group.id, title: group.title || title, color: group.color };
}

// aguarda EVENTO de load (onUpdated complete) com teto; retorna elapsed ms. Erro de navegação propaga na hora.
function waitLoad(tabId, maxMs) {
  const t0 = Date.now();
  return new Promise((res) => {
    const to = setTimeout(() => { chrome.tabs.onUpdated.removeListener(fn); res(Date.now() - t0); }, maxMs);
    const fn = (tid, info) => {
      if (tid === tabId && info.status === "complete") {
        clearTimeout(to); chrome.tabs.onUpdated.removeListener(fn); res(Date.now() - t0);
      }
    };
    chrome.tabs.onUpdated.addListener(fn);
  });
}

// score de casamento de aba por trecho de título/URL (compartilhado pela resolução
// genérica de a.tab e por tab.activate). http(s) primeiro; chrome://newtab/blank
// por último (só se o needle pedir); match no título pesa mais que na URL; aba
// ativa desempata (#40). Pura, sem I/O — null = não casa com o needle.
function ubTabScore(needle, t) {
  try {
    const title = (t.title || "").toLowerCase();
    const url = (t.url || "").toLowerCase();
    if (!title.includes(needle) && !url.includes(needle)) return null;
    const wantsChrome = needle.includes("chrome://") || needle.includes("newtab") || needle.includes("blank");
    let s = 0;
    if (/^https?:\/\//.test(url)) s += 10;
    else if (/^chrome:\/\//.test(url)) s -= wantsChrome ? 0 : 12;
    if (/^(about:blank|newtab)/.test(url) || /new ?tab/.test(title)) s -= wantsChrome ? 0 : 8;
    if (title.includes(needle)) s += 5;
    if (url.includes(needle)) s += 3;
    if (t.active) s += 2;
    return s;
  } catch { return null; }
}

async function handle(cmd, a = {}) {
  if (!modeAllowed(cmd)) throw new Error(`Modo ${settings.actionMode}: ação ${cmd} desativada pelo usuário no Canivete`);
  if (settings.accessMode === "selected" && ["tab.new", "tab.goto"].includes(cmd) && !siteAllowed(a.url))
    throw new Error(`Site fora da lista do usuário: ${String(a.url || "sem URL").slice(0, 120)}`);
  // Seleciona a aba alvo sem roubar foco do sistema por padrão. A janela do Chrome
  // só vem à frente quando o chamador pede focus:true/focused:true.
  if (cmd === "tab.activate") {
    const all = (await chrome.tabs.query({})).filter((t) => Number.isInteger(t.id) && siteAllowed(t.url));
    let t = null;
    if (a.tabId != null && a.tabId !== "") {
      t = all.find((x) => x.id === Number(a.tabId)) || null;
    } else if (a.tab) {
      const needle = String(a.tab).toLowerCase();
      const scored = [];
      for (const x of all) { const s = ubTabScore(needle, x); if (s !== null) scored.push({ t: x, s }); }
      scored.sort((x, y) => y.s - x.s);
      t = scored.length ? scored[0].t : null;
    } else {
      const [cur] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      t = cur || null;
    }
    if (!t) {
      const list = all.slice(0, 12).map((x) => `${x.id}:"${(x.title || x.url || "").slice(0, 60)}`).join(" | ");
      throw new Error(`nenhuma aba casa ${a.tab ? `"${String(a.tab).slice(0, 60)}"` : "(sem tab/tabId)"} (abas: ${list || "nenhuma"})`);
    }
    // SEM focused:true, activate só RESOLVE o alvo (não troca a aba ativa do dono).
    // Trocar a aba ativa é ação de primeiro plano: exige pedido explícito (focused).
    const focused = a.focused === true || a.focus === true;
    if (focused) {
      try {
        await chrome.tabs.update(t.id, { active: true });
      } catch (e) {
        if (isNoTabErr(e)) throw new Error("aba fechou no meio da ação — reliste tabs");
        throw new Error("ativar aba falhou: " + String(e?.message || e).slice(0, 120));
      }
    }
    if (focused) {
      try {
        await chrome.windows.update(t.windowId, { focused: true });
      } catch (e) { throw new Error("aba ativada, mas janela não recebeu foco (" + String(e?.message || e).slice(0, 100) + ")"); }
    }
    return { tabId: t.id, title: (t.title || "").slice(0, 100), url: t.url || "", focused, windowId: t.windowId };
  }
  // resolução de aba por nome: vale p/ todos os comandos que aceitam tabId
  // (tab.activate tem resolver próprio acima, com erro dedicado).
  if (a && a.tab && !a.tabId) {
    const needle = String(a.tab).toLowerCase();
    const all = (await chrome.tabs.query({})).filter((t) => siteAllowed(t.url));
    const scored = [];
    for (const t of all) { const s = ubTabScore(needle, t); if (s !== null) scored.push({ t, s }); }
    scored.sort((x, y) => y.s - x.s);
    const found = scored.length ? scored[0].t : null;
    if (!found) throw new Error(`aba "${a.tab}" não encontrada — veja cv_ubrowser_tabs`);
    a.tabId = found.id;
  }
  if (settings.accessMode === "selected" && cmd.startsWith("tab.") && cmd !== "tab.diag" && cmd !== "tab.new" && cmd !== "tab.goto" && !(cmd === "tab.close" && a.mode === "close_by_prefix")) {
    const id = a.tabId || (await activeTabId());
    const tab = await getTabOrThrow(id);
    if (!siteAllowed(tab.url)) throw new Error(`Aba fora dos sites permitidos: ${String(tab.url || "").slice(0, 120)}`);
  }
  const foregroundActions = new Set(["tab.goto", "tab.back", "tab.forward", "tab.reload", "tab.click", "tab.fill", "tab.type", "tab.press", "tab.select", "tab.scroll", "tab.cursor", "tab.tooltip", "tab.cdp", "tab.flow", "tab.panel"]);
  if (foregroundActions.has(cmd) && a.focus === true) {
    const id = a.tabId || (await activeTabId());
    const target = await getTabOrThrow(id);
    await chrome.tabs.update(id, { active: true });
    await chrome.windows.update(target.windowId, { focused: true });
    a.tabId = id;
  }
  if (cmd === "ping") return { pong: true, url: settings.url };
  // reports de elemento mudaram na ponte (humano marcou / agente resolveu): re-sync do cache
  // da origin + re-aplica os highlights nas abas do site (notify via job curto no /poll).
  if (cmd === "elem.changed") {
    const origin = String(a.origin || "");
    if (!origin) return { skipped: "sem origin" };
    if (!siteAllowed(origin)) return { skipped: "site fora da lista do usuário" };
    const reports = await ubElemFetch(origin, true);
    await ubElemApplyToTabs(origin, reports);
    return { origin, reports: reports.filter((r) => r && r.status !== "resolvido").length };
  }
  if (cmd === "tab.diag") return { ...diag, bg: UB_BG, ub: UB_EXPECTED, enabled: settings.enabled, hasToken: !!settings.token, url: settings.url, actionMode: settings.actionMode, accessMode: settings.accessMode, allowedSites: settings.allowedSites, telemetryMode: settings.telemetryMode, focusRule: "ações preservam o foco do sistema por padrão; use focus:true para trazer o Chrome à frente" };
  if (cmd === "tabs.list") {
    const [allTabs, wins, incog] = await Promise.all([
      chrome.tabs.query({}),
      chrome.windows.getAll({}),
      chrome.extension.isAllowedIncognitoAccess().catch(() => false),
    ]);
    const tabs = allTabs.filter((t) => siteAllowed(t.url));
    const byWin = {};
    for (const t of tabs) byWin[t.windowId] = (byWin[t.windowId] || 0) + 1;
    // filter/max/offset são opcionais; não há teto de paginação.
    let pool = tabs;
    try {
      const needle = String((a && a.filter) || "").trim().toLowerCase();
      if (needle) pool = tabs.filter((t) => { try { return (((t.title || "") + " " + (t.url || "")).toLowerCase().includes(needle)); } catch { return false; } });
    } catch {}
    let cap = Infinity, offset = 0;
    try { cap = Number.isFinite(Number(a?.max)) && Number(a.max) > 0 ? Math.floor(Number(a.max)) : Infinity; } catch {}
    try { offset = Math.max(0, Math.floor(Number(a?.offset) || 0)); } catch {}
    const groupIds = [...new Set(pool.map((t) => t.groupId).filter((id) => Number.isInteger(id) && id >= 0))];
    const groups = await Promise.all(groupIds.map((id) => chrome.tabGroups.get(id).catch(() => null)));
    const groupById = new Map(groups.filter(Boolean).map((group) => [group.id, group]));
    const page = pool.slice(offset, offset + cap);
    return {
      tabs: page.map((t) => { const group = groupById.get(t.groupId); return { id: t.id, windowId: t.windowId, incognito: !!t.incognito, pinned: !!t.pinned, title: (t.title || "").slice(0, 100), url: t.url || "", active: !!t.active, ...(group ? { groupId: group.id, group: group.title || "", agentOwned: group.title === "Canivete · agente" } : {}) }; }),
      windows: wins.map((w) => ({ id: w.id, focused: !!w.focused, incognito: !!w.incognito, state: w.state, tabs: byWin[w.id] || 0 })),
      incognitoAllowed: !!incog,
      total: pool.length, offset, ...(Number.isFinite(cap) && pool.length > offset + cap ? { omitted: pool.length - offset - cap, nextOffset: offset + cap } : {}),
    };
  }
  if (cmd === "tab.focus") {
    return handle("tab.activate", { ...a, focused: true });
  }
  if (cmd === "tab.goto") {
    if (!a.url) throw new Error("url obrigatória");
    const rawUrl = String(a.url).trim();
    if (!/^(https?:\/\/|about:)/i.test(rawUrl))
      throw new Error(`url inválida "${rawUrl.slice(0, 120)}" — use http(s):// ou about: (navegação bloqueada antes de navegar)`);
    const id = a.tabId || (await activeTabId());
    await getTabOrThrow(id);
    const max = normWait(a);
    const t0 = Date.now();
    const loadedP = waitLoad(id, max); // listener antes de navegar p/ não perder o evento
    try {
      await chrome.tabs.update(id, { url: rawUrl }); // erro de navegação retorna na hora
    } catch (e) {
      if (isNoTabErr(e)) throw new Error("aba fechou no meio da ação — reliste tabs");
      throw e;
    }
    await loadedP; // evento complete ou teto
    const resto = max - (Date.now() - t0);
    if (resto > 0) await ask(id, "settle", { timeoutMs: resto }).catch(() => {}); // aquieta DOM, best-effort
    return await ask(id, "state", {}); // dieta: só título+url (leia explícito se precisar do texto)
  }
  if (cmd === "tab.new") {
    const t = await chrome.tabs.create({ url: a.url || "about:blank", ...(a.windowId != null ? { windowId: Number(a.windowId) } : {}), active: a.active === true });
    const group = await groupCaniveteTab(t.id, t.windowId);
    if (a.focus === true) await chrome.windows.update(t.windowId, { focused: true });
    // espera carregar (por evento) pra já sair usável
    if (a.url) {
      await new Promise((res) => {
        const requested = a.waitMs == null ? 12000 : Number(a.waitMs);
        const to = setTimeout(() => { chrome.tabs.onUpdated.removeListener(fn); res(); }, Number.isFinite(requested) ? Math.max(0, requested) : 12000);
        const fn = (tid, info) => {
          if (tid === t.id && info.status === "complete") {
            clearTimeout(to); chrome.tabs.onUpdated.removeListener(fn); res();
          }
        };
        chrome.tabs.onUpdated.addListener(fn);
      });
    }
    // gestão de abas: limite soft de 12 do agente por janela + aviso no retorno
    let agentTabs = 0;
    try {
      const all = await chrome.tabs.query({ windowId: t.windowId });
      const gids = [...new Set(all.map((x) => x.groupId).filter((g) => Number.isInteger(g) && g >= 0))];
      const gs = await Promise.all(gids.map((id) => chrome.tabGroups.get(id).catch(() => null)));
      const agentGid = (gs.find((g) => g && g.title === "Canivete · agente") || {}).id;
      agentTabs = agentGid == null ? 0 : all.filter((x) => x.groupId === agentGid).length;
    } catch {}
    return { id: t.id, url: t.url || a.url, active: t.active, focused: a.focus === true, group, agentTabs, ...(agentTabs >= 12 ? { tabLimitWarning: `grupo do agente com ${agentTabs} abas — feche as concluídas (tab.close) ou reutilize as existentes; limite soft é 12` } : {}) };
  }
  if (cmd === "tab.close") {
    if (a.mode === "close_by_prefix") {
      const raw = String(a.urlPrefix || "about:blank").trim().toLowerCase();
      const prefix = raw === "blank" ? "about:blank" : raw;
      const hits = (await chrome.tabs.query({})).filter((t) => siteAllowed(t.url) && String(t.url || "").startsWith(prefix));
      const closed = [];
      for (const t of hits) { try { await chrome.tabs.remove(t.id); closed.push(t.id); } catch {} }
      return { closed: closed.length, tabIds: closed, prefix, ...(closed.length ? {} : { note: `nenhuma aba com prefixo "${prefix}"` }) };
    }
    const id = a.tabId || (await activeTabId());
    const t = await getTabOrThrow(id);
    const url = String(t.url || "");
    await chrome.tabs.remove(id);
    return { closed: 1, tabId: id, url, title: (t.title || "").slice(0, 100) };
  }
  if (cmd === "tab.back" || cmd === "tab.forward" || cmd === "tab.reload") {
    const id = a.tabId || (await activeTabId());
    const max = normWait(a);
    const t0 = Date.now();
    const loadedP = waitLoad(id, max); // listener antes de navegar
    if (cmd === "tab.back") await chrome.tabs.goBack(id).catch(() => { throw new Error("sem histórico p/ voltar"); });
    if (cmd === "tab.forward") await chrome.tabs.goForward(id).catch(() => { throw new Error("sem histórico p/ avançar"); });
    if (cmd === "tab.reload") await chrome.tabs.reload(id); // erro retorna na hora
    await loadedP; // evento complete ou teto
    const resto = max - (Date.now() - t0);
    if (resto > 0) await ask(id, "settle", { timeoutMs: resto }).catch(() => {});
    return await ask(id, "state", {}); // dieta: só título+url
  }
  if (cmd === "tab.scroll" && a.text) {
    // rola até elemento com texto (via MAIN): encontra por innerText includes, scrollIntoView
    const id = a.tabId || (await activeTabId());
    const [sr] = await withTimeout(chrome.scripting.executeScript({
      target: { tabId: id },
      world: "MAIN",
      func: (q) => {
        const needle = String(q).toLowerCase();
        const els = [...document.querySelectorAll("*")].filter((e) => {
          const t = (e.innerText || "").toLowerCase();
          return t && t.includes(needle);
        });
        if (!els.length) return { scrolled: false, found: false };
        els.sort((x, y) => (x.innerText.length || 0) - (y.innerText.length || 0));
        const el = els[0];
        try { el.scrollIntoView({ block: "center", behavior: "instant" }); } catch { el.scrollIntoView(); }
        return { scrolled: true, found: true };
      },
      args: [String(a.text)],
    }), 15000, "content tab.scroll");
    return sr?.result || { scrolled: false, found: false };
  }
  if (cmd === "tab.click") {
    // Cadeia de escalada: sintetico+verificacao (content) → trusted via CDP → duplo trusted.
    // O content ja tentou sintetico e duplo sintetico; aqui so escalamos p/ trusted
    // quando ele sinaliza needsTrusted (nada mudou). COVERED e NOTFOUND viram erro direto.
    const id = a.tabId || (await activeTabId());
    await getTabOrThrow(id);
    const data = await ask(id, "click", a);
    const complete = async (d) => ({ ...d, ...((await ask(id, "state", {}).catch(() => ({}))) || {}) });
    // v12: reaproveita o expect do content (pós-settle sintético); sem ele, checa 1x aqui.
    if (data && (data.verified || !data.needsTrusted || a.trusted === false)) {
      const c = await complete(data);
      const ex0 = await ubExpectEnsure(id, a, data, false);
      if (ex0) c.expect = ex0;
      return c;
    }
    const cx = Number(data.x), cy = Number(data.y);
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) return await complete(data);
    const method0 = data.method || "synthetic";
    // Emulação de foco em aba oculta faz o Chrome SELECIONAR essa aba na janela
    // (e o emulation(false) NÃO volta atrás) — dono na mesma janela vê a aba dele
    // trocada no meio do trabalho. Guarda: outra aba ativa numa janela focada
    // pelo dono ⇒ não emula (trusted pode não entregar, mas não perturba).
    // Janela em fundo ⇒ emula e restaura a aba anterior no finally.
    let focusHack = !!(data && data.hiddenViewport);
    let prevActiveTabId = null;
    if (focusHack) {
      try {
        const curTab = await getTabOrThrow(id);
        const [actTab] = await chrome.tabs.query({ windowId: curTab.windowId, active: true });
        if (actTab && actTab.id !== id) {
          prevActiveTabId = actTab.id;
          const win = await chrome.windows.get(curTab.windowId).catch(() => null);
          if (win && win.focused) {
            focusHack = false;
            data.focusEmulationSkipped = "dono está nesta janela — trusted sem emulação p/ não trocar a aba dele";
          }
        }
      } catch {}
    }
    if (focusHack) await ubFocusEmulation(id, true);
    try {
    try { await ask(id, "verify_arm", { selector: a.selector }).catch(() => {}); } catch {}
    const tr = await ubTrustedClick(id, cx, cy);
    await ask(id, "settle", { timeoutMs: 2000 }).catch(() => {});
    let vv = null;
    try { vv = await ask(id, "verify_stop", {}); } catch { vv = null; }
    const st = await ask(id, "state", {}).catch(() => ({}));
    let sv = null;
    try { sv = ubVerifyStateChange(data, st || {}); } catch { sv = { verified: false, whatChanged: [] }; }
    const wc = ubMergeWhatChanged(vv && vv.whatChanged, sv && sv.whatChanged);
    if (tr.ok && ((vv && vv.verified) || (sv && sv.verified))) {
      const ex1 = await ubExpectEnsure(id, a, data, true); // re-checa pós-settle trusted (sintético ficou p/ trás)
      return { ...data, verified: true, whatChanged: wc, method: "trusted", via: "trusted", delta: (vv && vv.delta) || data.delta, ...(ex1 ? { expect: ex1 } : {}), ...st };
    }
    // Duplo-clique trusted: ultimo degrau da cadeia. Botão/link/input não recebe
    // (noDbl do content): clique duplo dispararia a ação 2×.
    if (data.noDbl) return { ...data, verified: false, whatChanged: [], method: method0 + "+trusted(no-dbl)", via: "trusted", escalations: ["synthetic", "trusted"], ...(data.expect ? { expect: data.expect } : {}), ...st };
    try { await ask(id, "verify_arm", { selector: a.selector }).catch(() => {}); } catch {}
    const tr2 = await ubTrustedClick(id, cx, cy, { dblclick: true });
    await ask(id, "settle", { timeoutMs: 2000 }).catch(() => {});
    let vv2 = null;
    try { vv2 = await ask(id, "verify_stop", {}); } catch { vv2 = null; }
    const st2 = await ask(id, "state", {}).catch(() => ({}));
    let sv2 = null;
    try { sv2 = ubVerifyStateChange(data, st2 || {}); } catch { sv2 = { verified: false, whatChanged: [] }; }
    const wc2 = ubMergeWhatChanged(vv2 && vv2.whatChanged, sv2 && sv2.whatChanged);
    if (tr2.ok && ((vv2 && vv2.verified) || (sv2 && sv2.verified))) {
      const ex2 = await ubExpectEnsure(id, a, data, true);
      return { ...data, verified: true, whatChanged: wc2, method: "trusted+dblclick", via: "trusted", delta: (vv2 && vv2.delta) || data.delta, ...(ex2 ? { expect: ex2 } : {}), ...st2 };
    }
    const terr = [tr.error, tr2.error].filter(Boolean).join("; ").slice(0, 200);
    const ex3 = await ubExpectEnsure(id, a, data, true);
    return {
      ...data, verified: false, whatChanged: [], method: method0 + "+trusted+dblclick", via: "trusted",
      escalations: ["synthetic", "trusted", "dblclick"],
      ...(terr ? { trustedError: terr } : {}), ...(ex3 ? { expect: ex3 } : {}), ...st2,
    };
    } finally {
      if (focusHack) {
        await ubFocusEmulation(id, false);
        // emulação selecionou esta aba na janela: devolve a seleção à aba ativa
        // anterior (só se ela ainda está selecionada — dono pode ter mexido).
        // Seleção intra-janela apenas, sem windows.update: foco do SO intocado.
        if (prevActiveTabId && prevActiveTabId !== id) {
          try {
            const curTab2 = await getTabOrThrow(id).catch(() => null);
            if (curTab2) {
              const [nowTab] = await chrome.tabs.query({ windowId: curTab2.windowId, active: true });
              if (nowTab && nowTab.id === id) await chrome.tabs.update(prevActiveTabId, { active: true }).catch(() => {});
            }
          } catch {}
        }
      }
    }
  }
  if (["tab.read", "tab.snapshot", "tab.fill", "tab.press", "tab.scroll", "tab.tooltip", "tab.catchup"].includes(cmd)) {
    const id = a.tabId || (await activeTabId());
    // gate de senha REMOVIDO a pedido do dono: fill/type em type=password liberado (risco segue classificado no MCP)
    // destilado por padrão (só-necessário); raw opt-out
    if (cmd === "tab.read" && (a.mode || "distill") === "distill") {
      const d = await ask(id, "distill", a);
      if (a.headingsOnly === true && d && typeof d.markdown === "string") {
        const kept = d.markdown.split("\n").filter((ln) => /^#\s/.test(ln) || /\[.+?\]\(.+?\)/.test(ln));
        const md = kept.join("\n").slice(0, 2000); // <500 tokens: só h1-h6 + links p/ mapear página gigante
        return { ...d, markdown: md, stats: { ...(d.stats || {}), linhas: kept.length, headingsOnly: true, chars: md.length } };
      }
      return d;
    }
    if (cmd === "tab.read" && a.links === false) a.maxLinks = 0; // dica p/ content pular coleta
    // #44: editor rico (Monaco/CodeMirror) — content script roda em mundo ISOLATED e não
    // enxerga window.monaco; tenta a API do editor no mundo MAIN antes do fill genérico
    // (insertText no textarea-espelho do Monaco anexaria no meio do texto).
    if (cmd === "tab.fill" && a.selector) {
      try {
        const [mr] = await withTimeout(chrome.scripting.executeScript({
          target: { tabId: id },
          world: "MAIN",
          func: (sel, text) => {
            try {
              const el = document.querySelector(sel);
              if (!el) return { rich: false, reason: "notfound" };
              const t = String(text ?? "");
              const mroot = el.closest ? el.closest(".monaco-editor") : null;
              if (mroot) {
                const mon = window.monaco;
                if (mon && mon.editor && typeof mon.editor.getModels === "function") {
                  let target = (mon.editor.getModels() || [])[0] || null;
                  try {
                    const editors = typeof mon.editor.getEditors === "function" ? mon.editor.getEditors() : [];
                    for (const ed of editors) {
                      try {
                        const dom = ed.getDomNode ? ed.getDomNode() : null;
                        if (dom && (dom === mroot || mroot.contains(dom) || dom.contains(mroot))) { target = ed.getModel(); break; }
                      } catch {}
                    }
                  } catch {}
                  if (target && typeof target.setValue === "function") { target.setValue(t); return { rich: true, via: "monaco" }; }
                }
                return { rich: false, reason: "no-api" };
              }
              const cmRoot = el.closest ? (el.closest(".CodeMirror") || el.closest(".cm-editor")) : null;
              if (cmRoot) {
                try {
                  if (cmRoot.CodeMirror && typeof cmRoot.CodeMirror.setValue === "function") { cmRoot.CodeMirror.setValue(t); return { rich: true, via: "cm5" }; }
                  const vw = cmRoot.__cmView && cmRoot.__cmView.view;
                  if (vw && vw.dispatch && vw.state) { vw.dispatch({ changes: { from: 0, to: vw.state.doc.length, insert: t } }); return { rich: true, via: "cm6" }; }
                } catch (e) { return { rich: false, reason: "cm-err" }; }
                return { rich: false, reason: "no-api" };
              }
              // Adapter universal por CAPABILITY (sem nome de lib): alvo contenteditable/
              // textbox multiline de editor rico desconhecido. Só declara sucesso se a
              // releitura do espelho bater — senão o fill genérico assume (sem corromper).
              try {
                const isRich = el.isContentEditable || el.getAttribute?.("contenteditable") === "true" || el.getAttribute?.("role") === "textbox";
                const mirrors = String(el.getAttribute?.("aria-multiline") || "") === "true" || (el.className && /editor|code|text-input|rich/i.test(String(el.className)));
                if (isRich && mirrors) {
                  const before = String(el.innerText || el.textContent || "");
                  el.focus();
                  document.execCommand("selectAll", false, null);
                  const okIns = document.execCommand("insertText", false, t);
                  if (!okIns) return { rich: false, reason: "insertText-false" };
                  const after = String(el.innerText || el.textContent || "");
                  if (after.replace(/\s+/g, " ").trim() !== t.replace(/\s+/g, " ").trim()) {
                    try { document.execCommand("undo", false, null); } catch {}
                    return { rich: false, reason: "verify-mismatch", before: before.slice(0, 80) };
                  }
                  return { rich: true, via: "capability" };
                }
              } catch (e) { return { rich: false, reason: "capability-err" }; }
              return { rich: false };
            } catch (e) { return { rich: false, reason: String((e && e.message) || e).slice(0, 120) }; }
          },
          args: [String(a.selector), String(a.text ?? "")],
        }), 15000, "content tab.fill richeditor");
        if (mr && mr.result && mr.result.rich) {
          await ask(id, "settle", { timeoutMs: 2000 }).catch(() => {});
          const st = await ask(id, "state", {}).catch(() => ({}));
          const exR = await ubExpectEnsure(id, a, null, true);
          return { filled: a.selector, via: mr.result.via, ...((st && typeof st === "object") ? st : {}), ...(exR ? { expect: exR } : {}) };
        }
      } catch { /* sem MAIN (CSP/página chrome) → cai no fill genérico abaixo */ }
    }
    const map = {
      "tab.read": "read", "tab.snapshot": "snapshot", "tab.click": "click",
      "tab.fill": "fill", "tab.press": "press", "tab.scroll": "scroll", "tab.html": "html",
      "tab.tooltip": "tooltip", "tab.catchup": "catchup",
    };
    const data = await ask(id, map[cmd], a); // content já faz settle antes de responder — sem sleep
    if (cmd === "tab.read" && a.links === false && data && typeof data === "object" && !Array.isArray(data)) {
      const { links, ...rest } = data; // raw sem links: só título+texto (~40% menos)
      return rest;
    }
    if (cmd === "tab.snapshot" && (Array.isArray(data) || (data && Array.isArray(data.items)))) {
      // v11: content responde {items, overlay} (+found/position com match); legado array ainda aceito.
      const arr = Array.isArray(data) ? data : data.items;
      const off = Math.max(Number(a.offset) || 0, 0);
      const page = arr.slice(off, off + Math.min(Math.max(Number(a.max) || 50, 5), 120));
      const keep = (!Array.isArray(data) && data && typeof data === "object")
        ? { ...(data.overlay ? { overlay: data.overlay } : {}), ...(data.found !== undefined ? { found: data.found } : {}), ...(data.position !== undefined ? { position: data.position } : {}) }
        : {};
      if (a.compact === true) return { items: page.map((it) => ({ ref: it.ref, tag: it.tag, text: it.text, x: it.x, y: it.y })), ...keep }; // sem selector/type/w/h (~60% menos, espelha headless)
      return { items: page, ...keep };
    }
    if (cmd === "tab.click") return await ask(id, "state", {}); // inalcançável (handler dedicado acima) — preservado
    if (cmd === "tab.fill") {
      const stF = await ask(id, "state", {}).catch(() => ({})); // dieta: sem texto (delta+expect do content preservados)
      const exF = await ubExpectEnsure(id, a, data, false);
      return { ...data, ...stF, ...(exF ? { expect: exF } : {}) };
    }
    return data;
  }
// Compara estado antes e depois de um clique trusted (pós-CDP): algo mudou?
// Pura, sem I/O: before e after sao objetos com url e title. Nunca lanca excecao.
function ubVerifyStateChange(before, after) {
  try {
    const whatChanged = [];
    try {
      const bu = String((before && before.url) || ""), au = String((after && after.url) || "");
      if (bu && au && bu !== au) whatChanged.push("url");
    } catch {}
    try {
      const bt = String((before && before.title) || ""), at = String((after && after.title) || "");
      if (bt && at && bt !== at) whatChanged.push("title");
    } catch {}
    return { verified: whatChanged.length > 0, whatChanged };
  } catch { return { verified: false, whatChanged: [] }; }
}
// Normaliza snapshot do content p/ array (v11: {items, overlay}; legado: array direto).
// Pura, sem I/O. Nunca lanca excecao.
function ubSnapItems(d) {
  try {
    if (Array.isArray(d)) return d;
    if (d && Array.isArray(d.items)) return d.items;
    return [];
  } catch { return []; }
}
// Hash djb2 (hex, 8 chars) do dataUrl p/ frescor do shot (v14). Pura, sem I/O. Nunca lanca excecao.
function ubShotHash(s) {
  try {
    const str = String(s || "");
    let h = 5381;
    for (let i = 0; i < str.length; i++) h = (((h << 5) + h + str.charCodeAt(i)) | 0);
    return ("0000000" + ((h >>> 0).toString(16))).slice(-8);
  } catch { return null; }
}
// Junta whatChanged de duas fontes (delta do content + url e title do background).
// Pura, sem I/O. Nunca lanca excecao.
function ubMergeWhatChanged(a, b) {
  try {
    const out = [];
    for (const w of [...(a || []), ...(b || [])]) {
      try {
        const s = String(w || "");
        if (s && !out.includes(s)) out.push(s);
      } catch {}
    }
    return out;
  } catch { return []; }
}
// Expectativas pós-ação v12 (expectUrl/expectText/expectGone): garante
// {passed, checks} no retorno quando o caller passou expects. force=true re-checa
// no content (pós-settle trusted — o expect do sintético ficou p/ trás); senão
// reaproveita data.expect (pós-settle do content). Nunca lança (undefined = sem expects).
async function ubExpectEnsure(id, a, data, force) {
  try {
    if (!a || (!a.expectUrl && !a.expectText && !a.expectGone)) return undefined;
    if (!force && data && data.expect) return data.expect;
    const e = await ask(id, "expect", a).catch(() => null);
    return e || undefined;
  } catch { return undefined; }
}
// ---- CDP permanente por aba (a pedido do dono): parte do ubrowser, não tool nova ----
// attach 1x → Runtime.evaluate IMUNE a CSP (WhatsApp), Page.captureScreenshot de aba em
// fundo, Input trusted, DOM edit. O aviso "depurando" fica visível até ser ocultado pelo
// usuário ou a sessão ser desligada com act {action:"cdp", off:true}. DevTools aberto na aba → erro claro.
// globalThis: o attach do Chrome SOBREVIVE ao SW dormindo, o cache não — attach existente é reutilizado.
if (!globalThis.__ubDbgInit) {
  globalThis.__ubDbgInit = true;
  globalThis.__ubDbgOn = new Set(); // tabIds com debugger preso
  try { chrome.debugger.onDetach.addListener((src) => { try { if (src && src.tabId) globalThis.__ubDbgOn.delete(src.tabId); } catch {} }); } catch {}
  try { chrome.tabs.onRemoved.addListener((tabId) => { try { globalThis.__ubDbgOn.delete(tabId); } catch {} }); } catch {}
}
async function ubDbgEnsure(tabId) {
  const target = { tabId };
  if (globalThis.__ubDbgOn && globalThis.__ubDbgOn.has(tabId)) return target;
  // O attach do Chrome sobrevive ao ciclo de vida do service worker. Tente
  // reaproveitá-lo antes de qualquer attach novo: detach/attach fazia o aviso
  // amarelo piscar e reiniciava a sessão em cada ação.
  try {
    await chrome.debugger.attach(target, "1.3");
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (/already attached|another debugger|already being debugged/i.test(msg)) { // já preso (SW reiniciou) — é nosso, aproveita
      if (globalThis.__ubDbgOn) globalThis.__ubDbgOn.add(tabId);
      return target;
    }
    throw e;
  }
  if (globalThis.__ubDbgOn) globalThis.__ubDbgOn.add(tabId);
  return target;
}
// Cursor-remoto: clique TRUSTED via CDP Input (isTrusted=true, como o mouse do dono),
// sem mover o mouse físico, escopado na aba. Reutiliza o attach persistente da aba;
// o aviso do Chrome aparece uma vez e permanece até o usuário ocultá-lo ou desligar CDP.
// opts.dblclick=true: duplo-clique (2 ciclos press/release, clickCount 1 e 2).
// aba em segundo plano: CDP Input.dispatchMouseEvent só entrega quando a página se
// considera focada. Emular foco por alguns ms (sem trazer a aba à frente / roubar o foco
// do dono) devolve clique trusted em aba oculta. Testado: contador isTrusted 0 → 1.
async function ubFocusEmulation(tabId, on) {
  try {
    const target = await ubDbgEnsure(tabId);
    await chrome.debugger.sendCommand(target, "Emulation.setFocusEmulationEnabled", { enabled: !!on });
    return true;
  } catch { return false; }
}

async function ubTrustedClick(tabId, x, y, opts) {
  try {
    const target = await ubDbgEnsure(tabId);
    const px = Math.round(Number(x) || 0), py = Math.round(Number(y) || 0);
    const dbl = !!(opts && opts.dblclick);
    const cmd = (m, p) => chrome.debugger.sendCommand(target, m, p);
    await cmd("Input.dispatchMouseEvent", { type: "mouseMoved", x: px, y: py });
    await cmd("Input.dispatchMouseEvent", { type: "mousePressed", x: px, y: py, button: "left", clickCount: 1 });
    await cmd("Input.dispatchMouseEvent", { type: "mouseReleased", x: px, y: py, button: "left", clickCount: 1 });
    if (dbl) {
      await cmd("Input.dispatchMouseEvent", { type: "mousePressed", x: px, y: py, button: "left", clickCount: 2 });
      await cmd("Input.dispatchMouseEvent", { type: "mouseReleased", x: px, y: py, button: "left", clickCount: 2 });
      return { ok: true, x: px, y: py, dblclick: true };
    }
    return { ok: true, x: px, y: py };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 150) };
  }
}
async function ubTrustedMove(tabId, x, y) {
  try {
    const target = await ubDbgEnsure(tabId);
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseMoved", x: Math.round(Number(x) || 0), y: Math.round(Number(y) || 0),
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error?.message || error).slice(0, 160) };
  }
}
  if (cmd === "tab.cursor") {
    // cursor INDEPENDENTE: {x,y} na viewport (+click opcional) ou {selector} (+click)
    const id = a.tabId || (await activeTabId());
    await getTabOrThrow(id);
    if (a.selector) {
      // cursor_sel ja verifica no content (sintetico+duplo); trusted aqui só se needsTrusted.
      const dataSel = await ask(id, "cursor_sel", a);
      if (a.click !== true && dataSel && Number.isFinite(Number(dataSel.x)) && Number.isFinite(Number(dataSel.y))) {
        const moved = await ubTrustedMove(id, dataSel.x, dataSel.y);
        return { ...dataSel, pointer: moved.ok ? "cdp-mousemove" : "visual-only", ...(moved.error ? { pointerFallback: moved.error } : {}) };
      }
      if (dataSel && (dataSel.verified || !dataSel.needsTrusted || a.trusted === false)) return dataSel;
      const sx = Number(dataSel.x), sy = Number(dataSel.y);
      if (Number.isFinite(sx) && Number.isFinite(sy)) {
        try { await ask(id, "verify_arm", { selector: a.selector }).catch(() => {}); } catch {}
        const trS = await ubTrustedClick(id, sx, sy);
        await ask(id, "settle", { timeoutMs: 2000 }).catch(() => {});
        let vvS = null;
        try { vvS = await ask(id, "verify_stop", {}); } catch { vvS = null; }
        if (trS.ok && vvS && vvS.verified) {
          return { ...dataSel, verified: true, whatChanged: vvS.whatChanged, method: "trusted", via: "trusted", delta: vvS.delta, ...(await ask(id, "state", {}).catch(() => ({}))) };
        }
        try { await ask(id, "verify_arm", { selector: a.selector }).catch(() => {}); } catch {}
        const trS2 = await ubTrustedClick(id, sx, sy, { dblclick: true });
        await ask(id, "settle", { timeoutMs: 2000 }).catch(() => {});
        let vvS2 = null;
        try { vvS2 = await ask(id, "verify_stop", {}); } catch { vvS2 = null; }
        if (trS2.ok && vvS2 && vvS2.verified) {
          return { ...dataSel, verified: true, whatChanged: vvS2.whatChanged, method: "trusted+dblclick", via: "trusted", delta: vvS2.delta, ...(await ask(id, "state", {}).catch(() => ({}))) };
        }
        const terrS = [trS.error, trS2.error].filter(Boolean).join("; ").slice(0, 200);
        return {
          ...dataSel, verified: false, whatChanged: [], method: (dataSel.method || "synthetic") + "+trusted+dblclick", via: "trusted",
          escalations: ["synthetic", "trusted", "dblclick"],
          ...(terrS ? { trustedError: terrS } : {}), ...(await ask(id, "state", {}).catch(() => ({}))),
        };
      }
      return dataSel;
    }
    // REMOTO (default no click): input TRUSTED via CDP — mesma autoridade do mouse do dono,
    // sem mover o mouse dele, escopado na aba. Reutiliza a sessão CDP persistente da aba.
    // trusted:false volta ao clique sintético. Fallback automático se debugger ocupado.
    if (a.click && a.x !== undefined && a.y !== undefined && a.trusted !== false) {
      // glide visual primeiro (o dono vê o remoto deslizando), depois o dispatch trusted.
      try { await ask(id, "cursor", { x: Number(a.x), y: Number(a.y) }); } catch {}
      try { await ask(id, "verify_arm", { x: Number(a.x), y: Number(a.y) }).catch(() => {}); } catch {}
      const tr = await ubTrustedClick(id, Number(a.x), Number(a.y));
      await ask(id, "settle", { timeoutMs: 2000 }).catch(() => {});
      let vvT = null;
      try { vvT = await ask(id, "verify_stop", {}); } catch { vvT = null; }
      const stT = await ask(id, "state", {}).catch(() => ({}));
      const wcT = ubMergeWhatChanged(vvT && vvT.whatChanged, []);
      if (tr.ok && vvT && vvT.verified) {
        return { x: Number(a.x), y: Number(a.y), clicked: true, via: "trusted", verified: true, whatChanged: wcT, method: "trusted", delta: vvT.delta, ...stT };
      }
      if (tr.ok) {
        // sem mudança (URL, título, DOM, estado em ~3s) → duplo-clique trusted.
        try { await ask(id, "verify_arm", { x: Number(a.x), y: Number(a.y) }).catch(() => {}); } catch {}
        const trD = await ubTrustedClick(id, Number(a.x), Number(a.y), { dblclick: true });
        await ask(id, "settle", { timeoutMs: 2000 }).catch(() => {});
        let vvD = null;
        try { vvD = await ask(id, "verify_stop", {}); } catch { vvD = null; }
        const stD = await ask(id, "state", {}).catch(() => ({}));
        if (trD.ok && vvD && vvD.verified) {
          return { x: Number(a.x), y: Number(a.y), clicked: true, via: "trusted", verified: true, whatChanged: vvD.whatChanged || [], method: "trusted+dblclick", delta: vvD.delta, ...stD };
        }
        // último recurso: sintético no content (verifica sozinho com delta+duplo).
        let syn = null;
        try { syn = await ask(id, "cursor", a); } catch {}
        const stS = await ask(id, "state", {}).catch(() => ({}));
        if (syn && syn.verified) {
          return { ...syn, ...stS, via: "synthetic", trustedFallback: "trusted sem efeito visível" };
        }
        const terrT = [trD.error, syn && syn.error].filter(Boolean).join("; ").slice(0, 120);
        return {
          ...(syn || {}),
          x: Number(a.x), y: Number(a.y), clicked: true, via: syn ? "synthetic" : "trusted", verified: false, whatChanged: [],
          method: ((syn && syn.method) || "synthetic") + "+trusted+dblclick", escalations: ["trusted", "dblclick", "synthetic"],
          note: "sem mudança de URL, título, DOM ou estado — NÃO confie: re-snapshot e tente outro ponto",
          ...(terrT ? { trustedError: terrT } : {}), ...stD, ...stS,
        };
      }
      // fallback sintético (comportamento anterior) com motivo registrado
      const data = await ask(id, "cursor", a);
      const st = a.click ? await ask(id, "state", {}).catch(() => ({})) : {};
      return { ...data, ...st, via: "synthetic", trustedFallback: (tr.error || "debugger").slice(0, 120) };
    }
    const data = await ask(id, "cursor", a);
    if (a.click) return { ...data, ...(await ask(id, "state", {})) };
    const moved = await ubTrustedMove(id, Number(a.x) || 0, Number(a.y) || 0);
    return { ...data, pointer: moved.ok ? "cdp-mousemove" : "visual-only", ...(moved.error ? { pointerFallback: moved.error } : {}) };
  }
  if (cmd === "tab.scan") {
    // varre lista virtualizada (ex: WhatsApp) com scroll coletando snapshot
    const { container, tabId, pages = 4 } = a;
    const pagesReq = Math.min(Math.max(Number(pages) || 4, 1), 10);
    const id = tabId || (await activeTabId());
    const scanJob = (async () => {
      const seen = new Map();
      let lastY = null;
      let same = 0;
      let reachedEnd = false;
      let executed = 0;
      for (let i = 0; i < pagesReq; i++) {
        executed = i + 1;
        const snap = await ask(id, "snapshot");
        const arr = ubSnapItems(snap);
        for (const it of arr) {
          const key = (it?.selector || "") + "|" + (it?.text || "");
          if (!seen.has(key)) seen.set(key, it);
        }
        if (i === pagesReq - 1) break;
        const [sr] = await chrome.scripting.executeScript({
          target: { tabId: id },
          world: "MAIN",
          func: (sel) => {
            const el = sel ? document.querySelector(sel) : (document.scrollingElement || document.body);
            if (!el) return { y: 0, max: 0 };
            const isDoc = !sel || el === document.scrollingElement || el === document.body || el === document.documentElement;
            if (isDoc) {
              window.scrollBy(0, window.innerHeight * 0.9);
              return { y: window.scrollY, max: document.documentElement.scrollHeight - window.innerHeight };
            }
            el.scrollBy(0, (el.clientHeight || window.innerHeight) * 0.9);
            return { y: el.scrollTop, max: el.scrollHeight - el.clientHeight };
          },
          args: [container || null],
        });
        const y = sr?.result?.y;
        if (typeof y === "number") {
          if (y === lastY) {
            same++;
            if (same >= 2) { reachedEnd = true; break; }
          } else {
            same = 0;
            lastY = y;
          }
        }
        // verificação por evento: novo snapshot; se contagem/último item mudou, segue IMEDIATO
        const prevCount = arr.length;
        const prevLast = arr.length ? ((arr[arr.length - 1]?.selector || "") + "|" + (arr[arr.length - 1]?.text || "")) : "";
        const pollT0 = Date.now();
        while (Date.now() - pollT0 < 1500) { // teto por página; total 60s mantido via withTimeout
          const s2 = await ask(id, "snapshot");
          const a2 = ubSnapItems(s2);
          for (const it of a2) {
            const key = (it?.selector || "") + "|" + (it?.text || "");
            if (!seen.has(key)) seen.set(key, it);
          }
          const last2 = a2.length ? ((a2[a2.length - 1]?.selector || "") + "|" + (a2[a2.length - 1]?.text || "")) : "";
          if (a2.length !== prevCount || last2 !== prevLast) break; // mudou → segue imediato
          await new Promise((r) => setTimeout(r, 150)); // espaçamento entre verificações, não sleep cego
        }
      }
      const items = [...seen.values()];
      const yx = (it) => {
        if (!it || typeof it !== "object") return null;
        if (typeof it.y === "number" && typeof it.x === "number") return [it.y, it.x];
        if (typeof it.top === "number" && typeof it.left === "number") return [it.top, it.left];
        for (const k of ["coords", "rect", "bbox", "box", "pos"]) {
          const c = it[k];
          if (!c || typeof c !== "object") continue;
          if (typeof c.y === "number" && typeof c.x === "number") return [c.y, c.x];
          if (typeof c.top === "number" && typeof c.left === "number") return [c.top, c.left];
        }
        return null;
      };
      if (items.some((it) => yx(it))) items.sort((p, q) => {
        const a = yx(p), b = yx(q);
        if (!a && !b) return 0;
        if (!a) return 1;
        if (!b) return -1;
        return (a[0] - b[0]) || (a[1] - b[1]);
      });
      return { items: items.slice(0, 150), pages: executed, reachedEnd };
    })();
    return await withTimeout(scanJob, 60000, "tab.scan");
  }
  if (cmd === "tab.reinject") {
    // hot-update forçado: reinjeta content.js do disco e retorna a versão ativa (sem reload, sem tela)
    const id = a.tabId || (await activeTabId());
    injectedTabs.delete(id);
    await withTimeout(chrome.scripting.executeScript({ target: { tabId: id }, files: ["content.js"] }), 12000, "reinjetar content");
    await new Promise((r) => setTimeout(r, 300));
    const r = await withTimeout(chrome.tabs.sendMessage(id, { cmd: "ping" }), 4000, "content ping-reinject");
    return { reinjected: true, v: r?.data?.v || "?" };
  }
  if (cmd === "tab.monstate") {
    // Leitura do estado do mon-hook — func serializada pelo Chrome: CSP da página
    // NÃO bloqueia (fecha o gap do eval-string; ver cv_report rmvhj6chw).
    const id = a.tabId || (await activeTabId());
    const [mr] = await withTimeout(chrome.scripting.executeScript({
      target: { tabId: id }, world: "MAIN",
      func: () => {
        const m = window.__ubMon;
        return {
          v: m ? m.v : 0,
          quiet: m ? (m.quiet === true) : null,
          count: m && m.count ? m.count() : 0,
          hasFlag: window.__ubMonQuiet === true,
        };
      },
    }), 8000, "monstate (func, imune a CSP)");
    const r = (mr && mr.result) || {};
    return { value: { v: r.v || 0, quiet: r.quiet === undefined || r.quiet === null ? (r.v ? false : null) : r.quiet, count: r.count || 0, hasFlag: r.hasFlag === true } };
  }
  if (cmd === "tab.cdp") {
    // CDP cru na aba (dentro do ubrowser): ver/editar/ler em nível debugger — Runtime.evaluate
    // IMUNE a CSP; Page.captureScreenshot funciona em aba de FUNDO; risco avaliado no caller.
    if (a.off) {
      const idOff = a.tabId || (await activeTabId());
      try { await chrome.debugger.detach({ tabId: idOff }); } catch {}
      if (globalThis.__ubDbgOn) globalThis.__ubDbgOn.delete(idOff);
      return { value: { ok: true, detached: true, tabId: idOff } };
    }
    if (!a.method || !String(a.method).trim()) throw new Error("cdp exige method (ex.: \"Runtime.evaluate\") — ver docs/SKILL.md Observabilidade");
    // Sem focus:true, métodos que roubam foco do SO são negados nos dois choke points.
    if (a.focus !== true && /^(Page\.bringToFront|Target\.activateTarget|Emulation\.setFocusEmulationEnabled)$/.test(String(a.method)))
      throw new Error(`CDP ${a.method} negado por roubar foco (use focus:true explícito se o dono pediu)`);
    if (settings.accessMode === "selected" && (/^Target\./.test(String(a.method)) || /^Page\.navigate/.test(String(a.method)) && !siteAllowed(a.params?.url)))
      throw new Error("CDP não pode abrir outra aba ou navegar fora dos sites escolhidos");
    const id = a.tabId || (await activeTabId());
    await getTabOrThrow(id);
    const target = await ubDbgEnsure(id);
    const t0d = Date.now();
    try {
      const res = await withTimeout(chrome.debugger.sendCommand(target, String(a.method), a.params || {}), 15000, "cdp " + a.method);
      return { value: { ok: true, method: a.method, result: res ?? null, ms: Date.now() - t0d } };
    } catch (e) {
      if (globalThis.__ubDbgOn) globalThis.__ubDbgOn.delete(id); // attach caiu (aba fechou/DevTools) → re-attach automático no próximo uso
      return { value: { ok: false, method: a.method, error: String((e && e.message) || e).slice(0, 200) } };
    }
  }
  if (cmd === "tab.evaluate") {
    if (!a.js) throw new Error("js obrigatório");
    const id = a.tabId || (await activeTabId());
    // v14: mundo ISOLADO primeiro (via content — imune à CSP da página, prefixos
    // CSP_BLOCKED/NOTFOUND preservados); falha → fallback no eval MAIN abaixo
    // (isolado não enxerga vars JS da página). Forma {value} idêntica nos dois.
    try {
      const iso = await ask(id, "evaluate", a);
      if (iso && typeof iso === "object" && ("value" in iso)) return iso;
      if (iso && typeof iso === "object") return { value: iso.value ?? null, ...iso };
      return { value: iso ?? null };
    } catch (e) {
      const m = String((e && e.message) || e || "");
      if (/NOTFOUND|SELECTOR_ERROR|EVAL_EMPTY/.test(m)) throw e; // MAIN não resolve seletor — repassa o erro preciso
      // CSP_BLOCKED / sem-handler / transporte: cai no eval MAIN abaixo
    }
    // wrapper: separa "rodou e retornou undefined" de "eval bloqueado/throw" e de
    // "script nem executou" (resultado vazio = aba navegando/descartada — era null silencioso, #45/#46).
    const runEval = async () => {
      const [r] = await withTimeout(chrome.scripting.executeScript({ target: { tabId: id }, world: "MAIN", func: (code) => {
        try {
          // Duas formas: expressão OU corpo de função (`return …` → IIFE; idêntico ao isolated).
          const src = String(code);
          const bodyForm = /^\s*return\b/.test(src.trim()) || /[\n;{]\s*return\b/.test(src);
          return { v: bodyForm ? eval("(function(){\n" + src + "\n})()") : eval(src) };
        }
        catch (e) { return { err: String((e && e.message) || e).slice(0, 300) }; }
      }, args: [String(a.js)] }), 20000, "evaluate (página pode estar ocupada/bloqueando script)");
      return r;
    };
    let r;
    try {
      r = await runEval();
    } catch (e) {
      throw new Error("evaluate falhou: " + String(e.message || e).slice(0, 200) + " (CSP pode bloquear eval)");
    }
    if (!r) {
      await new Promise((res) => setTimeout(res, 1000));
      try { r = await runEval(); } catch (e) {
        throw new Error("evaluate falhou: " + String(e.message || e).slice(0, 200) + " (CSP pode bloquear eval)");
      }
      if (!r) throw new Error("evaluate não executou (aba navegando/descartada?) — recarregue a página (F5) e tente de novo");
    }
    const ex = r.exceptionDetails || r.error || (r.result && r.result.err) || null;
    if (ex) {
      let msg = typeof ex === "string" ? ex : (ex.message || ex.description || (ex.exception && ex.exception.description));
      if (!msg) {
        try { msg = JSON.stringify(ex).slice(0, 300); } catch { msg = String(ex); }
      }
      throw new Error("evaluate falhou: " + String(msg).slice(0, 300) + " (CSP pode bloquear eval)");
    }
    const raw = (r.result && typeof r.result === "object" && "v" in r.result) ? r.result.v : r.result;
    const v = raw;
    if (typeof v === "undefined") return { value: null, undefined: true, note: "executou e retornou undefined — termine o JS com o valor desejado" };
    return { value: typeof v === "string" ? v.slice(0, 4000) : v };
  }
  if (cmd === "tab.console") {
    // lê o buffer do mon-hook (console+erros+rede). Só vê o que aconteceu DEPOIS da 1ª injeção.
    const id = a.tabId || (await activeTabId());
    const [sr] = await withTimeout(chrome.scripting.executeScript({
      target: { tabId: id }, world: "MAIN",
      func: (f) => {
        try {
          const m = window.__ubMon;
          if (!m || typeof m.read !== "function") return { hooked: false, entries: [] };
          const lim = Math.min(Math.max(Number((f && f.limit)) || 30, 1), 120);
          const entries = m.read(120);
          if (f && f.clear && typeof m.clear === "function") { try { m.clear(); } catch {} }
          return { hooked: true, entries: Array.isArray(entries) ? entries : [], total: (typeof m.count === "function" ? m.count() : entries.length) };
        } catch (e) { return { hooked: false, error: String((e && e.message) || e).slice(0, 200) }; }
      },
      args: [{ filter: a.filter, limit: a.limit }],
    }), 15000, "content tab.console");
    const out = (sr && sr.result) || { hooked: false, entries: [] };
    if (!out.hooked) return { hooked: false, entries: [], note: "hook ainda não injetado nesta página — rode qualquer ação antes (goto/click) e leia de novo" };
    let entries = Array.isArray(out.entries) ? out.entries : [];
    const flt = String(a.filter || "actionable").toLowerCase();
    // default: só o que é acionável. `filter:"all"` devolve o buffer cru (inclui ruído).
    if (flt !== "all") entries = entries.filter((e) => e && e.noise !== true);
    if (flt === "errors") entries = entries.filter((e) => e && (e.kind === "js-error" || e.kind === "promise" || e.level === "error" || (e.kind === "net" && (e.status === 0 || e.status >= 400))));
    else if (flt === "net") entries = entries.filter((e) => e && e.kind === "net");
    else if (flt === "console") entries = entries.filter((e) => e && e.kind === "console");
    return { hooked: true, filter: flt, count: entries.length, noiseOmitted: flt === "all" ? 0 : out.entries.length - entries.length, entries: entries.slice(-Math.min(Math.max(Number(a.limit) || 30, 1), 120)) };
  }
  if (cmd === "tab.reload-extension") {
    // auto-reload remoto: aplica código novo do disco sem passar pelo chrome://extensions
    // (content script NUNCA injeta em chrome:// — runtime.reload é o único caminho).
    // Responde ANTES de recarregar; a ponte reconecta sozinha (loop + alarms).
    try { setTimeout(() => { try { chrome.runtime.reload(); } catch {} }, 800); } catch {}
    return { reloading: true, bg: UB_BG, note: "extensão recarregando — a ponte reconecta sozinha em segundos" };
  }
  if (cmd === "tab.screencast") {
    // Sequência de quadros da aba LOGADA via eventos CDP (Page.screencastFrame):
    // o tab.cdp genérico é request/response e NÃO entrega eventos — este comando
    // coleta a rajada inteira no SW (ack por frame) e devolve amostra com tetos.
    // Aba oculta não renderiza → erro acionável; bringFront:true seleciona a aba
    // na janela (tabs.update intra-janela, SEM windows.update: foco do SO intocado).
    const id = a.tabId || (await activeTabId());
    const t0 = await getTabOrThrow(id);
    const clampN = (v, dflt, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : dflt; };
    let activeNow = false;
    try { const [act] = await chrome.tabs.query({ windowId: t0.windowId, active: true }); activeNow = !!(act && act.id === id); } catch {}
    let broughtFront = false;
    if (!activeNow) {
      if (a.bringFront === true) { await chrome.tabs.update(id, { active: true }); broughtFront = true; activeNow = true; }
      else throw new Error(`aba ${id} em segundo plano não emite screencast (render pausado) — selecione-a com activate {focused:true} ou screencast {bringFront:true} (seleciona na janela sem focar o SO)`);
    }
    const durMs = clampN(a.durationMs, 2500, 250, 15000);
    const maxFrames = clampN(a.maxFrames, 240, 1, 600);
    const want = clampN(a.returnFrames, 48, 1, 96);
    const target = await ubDbgEnsure(id);
    // Diagnóstico p/ erro acionável: aba oculta/janela não focada pausa o render
    // (oclusão) e o screencast sai vazio — devolve visibility/foco junto.
    let visInfo = {}, winFocused = null;
    try { const [pr] = await chrome.scripting.executeScript({ target: { tabId: id }, func: () => ({ hidden: document.hidden, vs: document.visibilityState }) }); visInfo = (pr && pr.result) || {}; } catch {}
    try { const w = await chrome.windows.get(t0.windowId); winFocused = !!w.focused; } catch {}
    const frames = [];
    let ackChain = Promise.resolve();
    const onEvent = (src, method, params) => {
      if (!src || src.tabId !== id || method !== "Page.screencastFrame" || !params?.data) return;
      if (frames.length < maxFrames) frames.push({ data: params.data, ts: params.metadata?.timestamp ?? null });
      const sid = params.sessionId;
      ackChain = ackChain.then(() => chrome.debugger.sendCommand(target, "Page.screencastFrameAck", { sessionId: sid }).catch(() => {})).catch(() => {});
    };
    chrome.debugger.onEvent.addListener(onEvent);
    try {
      await chrome.debugger.sendCommand(target, "Page.enable").catch(() => {});
      await chrome.debugger.sendCommand(target, "Page.startScreencast", {
        format: "jpeg",
        quality: clampN(a.quality, 60, 10, 100),
        maxWidth: clampN(a.width, 640, 160, 1920),
        everyNthFrame: Math.max(1, clampN(a.everyNthFrame, 1, 1, 60)),
      });
      await new Promise((res) => setTimeout(res, durMs));
      await ackChain.catch(() => {});
    } finally {
      try { await chrome.debugger.sendCommand(target, "Page.stopScreencast"); } catch {}
      try { chrome.debugger.onEvent.removeListener(onEvent); } catch {}
    }
    await ackChain.catch(() => {});
    // Amostra de retorno com tetos (contagem + bytes): a sequência completa fica
    // nos timestamps/contagem; o teto protege o transporte /result do bridge.
    let sampled = frames;
    if (sampled.length > want) {
      const picked = [];
      for (let i = 0; i < want; i++) picked.push(sampled[Math.round((i * (sampled.length - 1)) / Math.max(1, want - 1))]);
      sampled = picked;
    }
    let totalB = sampled.reduce((s, f) => s + f.data.length, 0);
    while (sampled.length > 12 && totalB > 2500000) { sampled = sampled.filter((_, i) => i % 2 === 0); totalB = sampled.reduce((s, f) => s + f.data.length, 0); }
    const t2 = await getTabOrThrow(id).catch(() => t0);
    return { frames: sampled, count: frames.length, broughtFront, vis: visInfo, winFocused, tab: { id, title: t2.title || t0.title || "", url: t2.url || t0.url || "" } };
  }
  if (cmd === "tab.shot") {
    // NUNCA troca de aba: só fotografa a aba VISÍVEL (fundo = sem print, use read)
    const id = a.tabId || (await activeTabId());
    const cur = await activeTabId().catch(() => null);
    if (cur && cur !== id) {
      // aba em FUNDO: CDP fotografa sem trazer à frente e sem roubar foco (dono pediu "ver" total).
      try {
        const target = await ubDbgEnsure(id);
        const rs = await withTimeout(chrome.debugger.sendCommand(target, "Page.captureScreenshot", { format: "png" }), 12000, "cdp shot fundo");
        const t = await getTabOrThrow(id);
        const dataUrl = "data:image/png;base64," + rs.data;
        let hash = null; try { hash = ubShotHash(dataUrl); } catch {}
        return { dataUrl, hash, capturedAt: Date.now(), mime: "image/png", via: "cdp-fundo", tab: { id, title: t.title, url: t.url } };
      } catch (eCdp) {
        throw new Error("print de aba em fundo falhou via CDP (" + String((eCdp && eCdp.message) || eCdp).slice(0, 120) + ") — DevTools aberto na aba bloqueia attach; traga à frente p/ captureVisibleTab");
      }
    }
    const t = await getTabOrThrow(id);
    // v14 frescor: aquieta SPA + 2 frames antes de capturar (evita print no meio do paint).
    try { await ask(id, "settle", { timeoutMs: 1500 }).catch(() => {}); } catch {}
    try {
      await withTimeout(chrome.scripting.executeScript({
        target: { tabId: id }, world: "MAIN",
        func: () => new Promise((res) => { try { requestAnimationFrame(() => requestAnimationFrame(() => res(true))); } catch { res(false); } }),
      }), 5000, "shot raf");
    } catch {}
    // scale<1: jpeg q60 (metade dos bytes); mime vai no payload (tools-owner tolera vírgula).
    const small = Number(a.scale) < 1;
    let url = null, mime = "image/png";
    try {
      url = small
        ? await chrome.tabs.captureVisibleTab(t.windowId, { format: "jpeg", quality: 60 })
        : await chrome.tabs.captureVisibleTab(t.windowId, { format: "png" });
      if (url && url.indexOf("data:image/jpeg") === 0) mime = "image/jpeg";
    } catch (e) {
      url = await chrome.tabs.captureVisibleTab(t.windowId, { format: "png" });
      mime = "image/png";
    }
    let hash = null;
    try { hash = ubShotHash(url); } catch {}
    return { dataUrl: url, hash, capturedAt: Date.now(), mime, tab: { id, title: t.title, url: t.url } };
  }
  if (cmd === "tab.count") {
    if (!a.selector) throw new Error("selector obrigatório");
    const id = a.tabId || (await activeTabId());
    const [sr] = await withTimeout(chrome.scripting.executeScript({
      target: { tabId: id },
      world: "MAIN",
      func: (sel) => document.querySelectorAll(sel).length,
      args: [String(a.selector)],
    }), 15000, "content tab.count");
    return { count: sr?.result ?? 0 };
  }
  if (cmd === "tab.attr") {
    if (!a.selector) throw new Error("selector obrigatório");
    if (!a.name) throw new Error("name obrigatório");
    const id = a.tabId || (await activeTabId());
    const [sr] = await withTimeout(chrome.scripting.executeScript({
      target: { tabId: id },
      world: "MAIN",
      func: (sel, name) => {
        const el = document.querySelector(sel);
        if (!el) return { found: false, value: null };
        let v = null;
        if (name === "text") v = el.innerText ?? el.textContent ?? "";
        else if (name === "html") v = (el.outerHTML || "").slice(0, 4000);
        else if (name === "value" && "value" in el) v = el.value;
        else v = el.getAttribute(name) ?? el[name] ?? null;
        if (typeof v === "string") v = v.slice(0, 4000);
        return { found: true, value: v };
      },
      args: [String(a.selector), String(a.name)],
    }), 15000, "content tab.attr");
    return sr?.result || { found: false, value: null };
  }
  // flow: sequência atômica numa só ida-volta (eficiente: 1 poll, 1 tab, N passos)
  if (cmd === "tab.flow") {
    const steps = Array.isArray(a.steps) ? a.steps : [];
    if (!steps.length) throw new Error("steps: array não-vazio");
    const id = a.tabId || (await activeTabId());
    const out = [];
    const showProgress = a.showProgress !== false;
    const progressSteps = steps.map((step) => ({ label: String(step.label || step.cmd || "passo").slice(0, 120), status: "pending" }));
    if (showProgress) await ask(id, "panel", { mode: "flow", title: a.progressTitle || "Canivete em ação", message: a.progressMessage || "Executando a sequência", steps: progressSteps }).catch(() => {});
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (showProgress) {
        const currentSteps = progressSteps.map((step, index) => ({ ...step, status: index < i ? "done" : index === i ? "active" : "pending" }));
        await ask(id, "panel", { mode: "step", title: a.progressTitle || "Canivete em ação", message: a.progressMessage || "Executando a sequência", steps: currentSteps, stepIndex: i }).catch(() => {});
      }
      try {
        const r = await handle(s.cmd, { ...a, ...s, tabId: id });
        out.push({ cmd: s.cmd, ok: true, data: r });
        progressSteps[i].status = "done";
        if (s.stopOn && JSON.stringify(r).includes(s.stopOn)) { for (let j = i + 1; j < progressSteps.length; j++) progressSteps[j].status = "skipped"; break; }
      } catch (e) {
        progressSteps[i].status = "error";
        if (showProgress) await ask(id, "panel", { mode: "complete", title: a.progressTitle || "Canivete em ação", message: `Falha em ${progressSteps[i].label}: ${String(e.message || e).slice(0, 180)}`, steps: progressSteps, stepIndex: i }).catch(() => {});
        return { steps: out, failedStep: s.cmd, error: String(e.message || e).slice(0, 300) };
      }
    }
    if (showProgress) await ask(id, "panel", { mode: "complete", title: a.progressTitle || "Canivete em ação", message: "Sequência concluída", steps: progressSteps, stepIndex: steps.length - 1 }).catch(() => {});
    return { steps: out };
  }
  if (cmd === "tab.aesthetic") {
    // v12: veredito visual bounded do content (score 0-100 + issues ≤12) — sem print.
    const id = a.tabId || (await activeTabId());
    return await ask(id, "aesthetic", a);
  }
  if (cmd.startsWith("tab.")) {
    const id = a.tabId || (await activeTabId());
    const data = await ask(id, cmd.slice(4), a);
    return cmd === "tab.overview" ? { ...data, tabId: id } : data;
  }
  throw new Error("cmd desconhecido: " + cmd);
}

async function pollOnce() {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 30000);
  try {
    let r;
    const cid = await ubClientId();
    try {
      r = await fetch(settings.url + "/poll?ext=" + encodeURIComponent(cid), { headers: { "x-token": settings.token || "" }, signal: ctl.signal });
    } catch (e) {
      if (e.name === "AbortError") throw e;
      throw new Error("bridge offline (" + settings.url + "/poll inacessível) — suba o bridge e aguarde reconnect");
    }
    if (r.status === 204) return null;
    if (r.status === 401 || r.status === 403) throw new Error("token rejeitado (HTTP " + r.status + ") — confira token no popup e no bridge");
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.json();
  } catch (e) {
    if (e.name === "AbortError") return null;
    throw e;
  } finally {
    clearTimeout(t);
  }
}

async function result(id, ok, data, error) {
  const body = JSON.stringify({ id, ok, data, error: error ? String(error).slice(0, 500) : undefined });
  for (let i = 0; i < 2; i++) { // 1 retry: resposta perdida = __timeout no caller (com efeito pronto). /result é idempotente por id.
    try {
      await fetch(settings.url + "/result", {
        method: "POST",
        headers: { "content-type": "application/json", "x-token": settings.token || "" },
        body,
      });
      return;
    } catch {}
    await new Promise((r) => setTimeout(r, 800));
  }
}

// hello idempotente: onStartup+onInstalled+ início do loop disparam em rajada —
// inflight compartilhado + janela de 3s evitam N hellos idênticos no arranque.
let ubHelloAt = 0, ubHelloP = null;
async function hello(force) {
  if (ubHelloP) return ubHelloP;
  if (!force && ubHelloAt && Date.now() - ubHelloAt < 3000) return null;
  ubHelloP = (async () => {
    try {
      const tabs = (await chrome.tabs.query({})).filter((t) => siteAllowed(t.url));
      const cid = await ubClientId();
      const r = await fetch(settings.url + "/hello", {
        method: "POST",
        headers: { "content-type": "application/json", "x-token": settings.token || "" },
        body: JSON.stringify({ info: { clientId: cid, extId: chrome.runtime.id, tabs: tabs.length, tabUrls: tabs.map((t) => t.url).slice(0, 25), ua: navigator.userAgent.slice(0, 80), bg: UB_BG, ub: UB_EXPECTED, profileLabel: settings.profileLabel || "", actionMode: settings.actionMode, accessMode: settings.accessMode, allowedSites: settings.allowedSites, telemetryMode: settings.telemetryMode } }),
      });
      try { await r.json().catch(() => null); UB_MON_QUIET = settings.telemetryMode !== "diagnostic"; await chrome.storage.local.set({ ubMonQuiet: UB_MON_QUIET }); } catch {}
      diag.helloOk = new Date().toLocaleTimeString();
    } catch (e) { diag.lastError = "hello: " + (e.message || e); }
    finally { ubHelloAt = Date.now(); }
    saveDiag();
  })();
  try { await ubHelloP; } finally { ubHelloP = null; }
}

// diagnóstico visível no popup
const diag = { polls: 0, lastPollOk: "-", lastError: "-", helloOk: "-", autoUpdate: "-", startedAt: new Date().toLocaleTimeString(), online: false };
let diagT = 0, loopBeat = 0, wasOnline = false, consecFails = 0;
const ubBootAt = Date.now();
let ubWantReload = false, ubSelfCheckAt = 0;
// auto-update sozinho: compara o manifest DO DISCO com o carregado a cada ~60s idle;
// versão diferente (git pull/edição) → marca reload, aplicado no próximo idle (quiescente).
// Content já se auto-reinjeta (UB_EXPECTED); mon-hook lê do disco a cada injeção.
// Depois desta versão: sem reload manual, sem chrome://extensions. Convenção: bump em
// manifest.json a cada mudança na extensão (é o gatilho).
async function ubSelfUpdate() {
  try {
    const now = Date.now();
    if (now - ubSelfCheckAt < 60000) return;
    ubSelfCheckAt = now;
    if (now - ubBootAt < 120000) return; // estabiliza a ponte antes de pensar em recarregar
    const disk = await fetch(chrome.runtime.getURL("manifest.json?v=" + now)).then((r) => r.json());
    let mine = "?";
    try { mine = chrome.runtime.getManifest().version; } catch {}
    if (disk && disk.version && mine && disk.version !== mine) {
      ubWantReload = true;
      try { diag.autoUpdate = `nova ${disk.version} no disco (rodando ${mine}) — recarrega no próximo idle`; saveDiag(); } catch {}
    }
  } catch {}
}
function setOnline(on, reason) {
  diag.online = on;
  if (on !== wasOnline) {
    wasOnline = on;
    logd(on ? "[ub] online" + (reason ? " (" + reason + ")" : "") : "[ub] offline" + (reason ? " (" + reason + ")" : ""));
  }
}
function saveDiag() {
  const now = Date.now();
  if (now - diagT < 2000) return;
  diagT = now;
  chrome.storage.local.set({ diag }).catch(() => {});
}

async function loop() {
  if (running) return;
  running = true;
  try { await load(); } catch (e) { diag.lastError = "load: " + String(e.message || e).slice(0, 100); }
  try { await hello(); } catch (e) { diag.lastError = "hello: " + String(e.message || e).slice(0, 100); }
  let backoff = 1000;
  while (true) {
    loopBeat = Date.now();
    try { await load(); } catch {}
    if (!settings.enabled || !settings.token) {
      setOnline(false, !settings.enabled ? "pausado" : "sem token — configure no popup");
      if (!settings.token) { diag.lastError = "sem token — configure no popup"; saveDiag(); }
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    try {
      const job = await pollOnce();
      backoff = 1000;
      consecFails = 0;
      setOnline(true, "poll ok");
      diag.polls++;
      diag.lastPollOk = new Date().toLocaleTimeString();
      diag.lastError = "-";
      saveDiag();
      if (!job) {
        if (ubWantReload) {
          // quiescente: aplica a versão nova do disco agora (sem comando em voo)
          try { diag.autoUpdate = "recarregando p/ versão nova…"; saveDiag(); } catch {}
          try { chrome.runtime.reload(); } catch {}
          await new Promise((r) => setTimeout(r, 5000));
          ubWantReload = false;
          continue;
        }
        try { await ubSelfUpdate(); } catch {}
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      try {
        const data = await handle(job.cmd, job.args || {});
        await result(job.id, true, data);
      } catch (e) {
        await result(job.id, false, null, e.message);
      }
    } catch (e) {
      consecFails++;
      const msg = String(e.message || e).slice(0, 120);
      setOnline(false, msg);
      diag.lastError = new Date().toLocaleTimeString() + " " + msg + " (reconnect em " + Math.round(backoff / 1000) + "s)";
      saveDiag();
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(backoff * 2, 15000);
    }
  }
}

// status p/ popup
chrome.runtime.onMessage.addListener((msg, _s, reply) => {
  if (msg && msg.__ubProgressPanelStateGet) {
    (async () => {
      const tabId = _s?.tab?.id;
      if (!Number.isInteger(tabId)) { reply({ ok: false }); return; }
      try {
        const key = `ubProgressPanel:${tabId}`;
        const stored = await chrome.storage.session.get(key);
        // Delete legacy chat transcript/state during the one-time upgrade.
        await chrome.storage.session.remove(`ubCompanion:${tabId}`);
        reply({ ok: true, state: stored[key] || null });
      } catch { reply({ ok: false }); }
    })();
    return true;
  }
  if (msg && msg.__ubProgressPanelStateSet) {
    (async () => {
      const tabId = _s?.tab?.id, state = msg.__ubProgressPanelStateSet;
      if (!Number.isInteger(tabId) || !state || typeof state !== "object") { reply({ ok: false }); return; }
      try {
        const key = `ubProgressPanel:${tabId}`;
        await chrome.storage.session.set({ [key]: {
          active: state.active === true, collapsed: state.collapsed === true,
          title: String(state.title || "Canivete").slice(0, 100), message: String(state.message || "").slice(0, 1000),
          steps: Array.isArray(state.steps) ? state.steps.slice(0, 30).map((step) => ({ label: String(step.label || "Passo").slice(0, 120), status: String(step.status || "pending") })) : [],
        } });
        await chrome.storage.session.remove(`ubCompanion:${tabId}`);
        reply({ ok: true });
      } catch { reply({ ok: false }); }
    })();
    return true;
  }
  if (msg.cmd === "status") {
    // clientId na resposta (popup mostra; async reply — canal fica aberto):
    ubClientId().then((cid) => { try { reply({ enabled: settings.enabled, hasToken: !!settings.token, url: settings.url, clientId: cid, actionMode: settings.actionMode, accessMode: settings.accessMode, allowedSites: settings.allowedSites, telemetryMode: settings.telemetryMode }); } catch {} }).catch(() => {});
    return true;
  }
  if (msg.cmd === "diag") reply({ ...diag, enabled: settings.enabled, hasToken: !!settings.token });
  // alerta proativo do mon-hook (erro de console/rede na página): empurra p/ bridge
  // /ubpush com debounce por aba (4s, máx 3 entradas) — o MCP exibe na hora, sem poll.
  if (msg && msg.__ubMonAlert) {
    (async () => {
      try {
        if (!siteAllowed(_s?.tab?.url)) return;
        if (msg.__ubMonAlert.noise === true) return; // ruído ambiente: não vira alerta
        const tabId = (_s && _s.tab && _s.tab.id) || 0;
        const now = Date.now();
        const last = ubPushLast.get(tabId) || 0;
        if (ubPushLast.size > 20) ubPushLast.delete(ubPushLast.keys().next().value);
        if (now - last >= 4000 && !ubPushPend.has(tabId)) {
          ubPushLast.set(tabId, now); // leading: envia na hora
          ubPushSend(tabId, msg.__ubMonAlert, 0);
          return;
        }
        // dentro da janela: acumula (última vale; anterior conta como dropped) e
        // descarrega na borda da janela em vez de descartar em silêncio.
        const prev = ubPushPend.get(tabId);
        try { if (prev && prev.timer) clearTimeout(prev.timer); } catch {}
        const dropped = (prev && prev.entry) ? ((prev.dropped || 0) + 1) : 0;
        const wait = Math.min(Math.max((last || now) + 4000 - now, 500), 4000);
        let timer = null;
        try { timer = setTimeout(() => ubPushFlush(tabId), wait); } catch {}
        ubPushPend.set(tabId, { entry: msg.__ubMonAlert, dropped, timer });
        if (ubPushPend.size > 20) ubPushPend.delete(ubPushPend.keys().next().value);
      } catch {}
    })();
    return false;
  }
  if (msg && msg.__ubReplayClip) {
    // clipe de replay do mon-hook v4 (rrweb opt-in): fire-and-forget p/ /replay na
    // ponte — sem debounce (clipSend já taxa 1 clipe/45s), sem replyChannel.
    (async () => {
      try {
        const cid = await ubClientId();
        fetch(settings.url + "/replay", {
          method: "POST", headers: { "content-type": "application/json", "x-token": settings.token || "" },
          body: JSON.stringify({ clientId: cid, ...msg.__ubReplayClip }),
        }).catch(() => {});
      } catch {}
    })();
    return false;
  }
  // commit da marcação humana (content → ponte): grava report (dedupe lá), guarda o espelho
  // local e devolve o report persistido p/ a aba aplicar o highlight com o id real.
  if (msg && (msg.__ubElemCommit || msg.__ubElemUpdate)) {
    (async () => {
      try {
        const isUpd = !!msg.__ubElemUpdate;
        const payload = { ...(isUpd ? msg.__ubElemUpdate : msg.__ubElemCommit) };
        // screenshot opcional: só da aba visível/focada (best-effort; sem print = segue sem)
        if (payload.shot) {
          delete payload.shot;
          try {
            const tabId = _s && _s.tab && _s.tab.id;
            const tab = tabId ? await chrome.tabs.get(tabId).catch(() => null) : null;
            if (tab && tab.active) {
              const win = await chrome.windows.get(tab.windowId).catch(() => null);
              if (win && win.focused) payload.shotDataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
            }
          } catch {}
        }
        const r = await fetch(settings.url + (isUpd ? "/elemreport-update" : "/elemreport"), {
          method: "POST", headers: { "content-type": "application/json", "x-token": settings.token || "" },
          body: JSON.stringify(payload), signal: AbortSignal.timeout(20000),
        });
        const j = await r.json().catch(() => null);
        if (!r.ok || !j || !j.ok) { reply({ ok: false, error: (j && j.error) || ("ponte HTTP " + r.status) }); return; }
        try { // espelho local atualiza na hora (sem esperar TTL); apagado sai do cache
          const origin = String((j.report && j.report.base_url) || payload.base_url || "");
          if (origin) {
            const cache = await ubElemCacheGet();
            const cur = cache[origin] || { reports: [] };
            const reports = (Array.isArray(cur.reports) ? cur.reports : [])
              .filter((x) => x && x.id !== j.report.id && !(j.apagado && x.id === j.report.id));
            if (!j.apagado) reports.push(j.report);
            cache[origin] = { fetchedAt: Date.now(), reports };
            await ubElemCacheSet(cache);
          }
        } catch {}
        reply({ ok: true, report: j.report, deduped: !!j.deduped, apagado: !!j.apagado });
      } catch (e) { reply({ ok: false, error: String(e.message || e).slice(0, 200) }); }
    })();
    return true;
  }
  // content pede os reports da origin no boot (re-aplica os highlights; cache c/ TTL 60s)
  if (msg && msg.__ubElemGet) {
    (async () => {
      try {
        const origin = String((msg.__ubElemGet && msg.__ubElemGet.origin) || "");
        const reports = await ubElemFetch(origin, false);
        reply({ ok: true, reports });
      } catch { reply({ ok: true, reports: [] }); }
    })();
    return true;
  }
  if (msg.cmd === "pingBridge") {
    (async () => {
      try {
        const cid = await ubClientId().catch(() => "");
        const r = await fetch(settings.url + "/health", { signal: AbortSignal.timeout(5000) });
        if (!r.ok) { reply({ ok: false, error: "ponte fora (" + r.status + ")" }); return; }
        // /health não tem auth — o token se valida com probe autenticado.
        // Sem isso o popup dizia "OK" p/ qualquer texto colado (falso verde).
        if (!settings.token) { reply({ ok: true, http: r.status, body: (await r.text()).slice(0, 120), token: "sem token salvo — cole o token.txt", clientId: cid }); return; }
        try {
          const pr = await fetch(settings.url + "/hello", {
            method: "POST", headers: { "content-type": "application/json", "x-token": settings.token || "" },
            body: JSON.stringify({ info: { probe: true } }), signal: AbortSignal.timeout(5000),
          });
          if (pr.status === 401) { reply({ ok: false, error: "token INCORRETO — confira ~/.config/canivete/token.txt e cole de novo" }); return; }
          // hello de verdade (forçado, já com profileLabel atual) — salvar label no
          // popup conecta a rota do perfil na ponte no mesmo clique.
          try { await hello(true); } catch {}
          reply({ ok: true, http: r.status, body: (await r.text()).slice(0, 120), token: "token OK", clientId: cid });
        } catch (e) { reply({ ok: false, error: "ponte OK mas probe do token falhou: " + String(e.message || e).slice(0, 120) }); }
      } catch (e) { reply({ ok: false, error: String(e.message || e).slice(0, 160) }); }
    })();
    return true;
  }
  return false;
});

chrome.alarms.create("keepalive", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(() => {
  // cão de guarda: se o loop travou há >90s, reinicia
  try {
    if (!loopBeat || Date.now() - loopBeat > 90000) { running = false; loop().catch(() => {}); }
    else loop().catch(() => {});
  } catch {}
  // sync de segurança dos reports: origins COM cache (site já marcado) e aba aberta,
  // cache velho (>90s) → re-fetch + re-aplica. Só esses: sites normais custam zero.
  try {
    (async () => {
      const cache = await ubElemCacheGet();
      const keys = Object.keys(cache);
      if (!keys.length) return;
      const tabs = await chrome.tabs.query({});
      const seen = new Set();
      for (const t of tabs) {
        try {
          const o = await ubElemOrigin(t.url);
          if (!o || seen.has(o) || !cache[o]) continue;
          seen.add(o);
          if (Date.now() - (cache[o].fetchedAt || 0) > 90000) {
            const reports = await ubElemFetch(o, true);
            await ubElemApplyToTabs(o, reports);
          }
        } catch {}
      }
    })();
  } catch {}
});
chrome.runtime.onStartup.addListener(() => loop());
chrome.runtime.onInstalled.addListener(() => loop());
loop().catch(() => { running = false; setTimeout(() => { try { loop().catch(() => {}); } catch {} }, 5000); });
