// id: owner — tools do Chrome logado do dono (ubrowser_*)
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { sleep, navRetryOnce, navTransientErr } from "../core/retry.mjs";
import { reg, devOut, trimOut } from "./ctx.mjs";
import { ubEnsure, ubSend, ubConnected, UB_OFF, ubRisk, UB_PORT, ubStats, ubAlertsPending, ubAlertsRead, ubAlertsList, ubAlertsHint, ubResolveProfile, ubListExtensions, UB_TIMEOUT_MS, ubFocusPrev, ubFocusRestore } from "./ubridge.mjs";
import { ownerCdpSend, cdpFocusDenied } from "./cdp.mjs";
import { snapLabel as ubSnapLabel, snapRole as ubSnapRole, snapHasBox as ubSnapHasBox, snapInViewport as ubSnapInViewport, snapIsEditable as ubSnapIsEditable, snapBytes as ubSnapBytes, snapFoldKey as ubSnapFoldKey, snapFold as ubSnapFold, snapDedupLinks as ubSnapDedupLinks, ubOverviewSlim } from "../core/snapshot.mjs";
// recovery sem mudar protocolo: só texto de erro acionável (janela NORMAL, popup, token) + fallback headless
const UB_REC = "Sem conexão? confira o perfil, popup do Canivete e token ~/.config/canivete/token.txt; p/ abrir um app sem roubar foco use cv_desktop {action:\"apps\"} e depois {action:\"open-app\"} (janela reutilizada/minimizada, nunca por cima da sua)";
const UB_FB = "Sem login? fallback headless: cv_browser_navigate / cv_browser_screenshot";
const UB_OFF_FULL = `${UB_OFF} | ${UB_REC} | ${UB_FB}`;
// timeout de transporte ÚNICO (const UB_TIMEOUT_MS do ubridge): mensagem mostra o valor REAL
// (env CANIVETE_UB_TIMEOUT, piso 1s teto 300s) — antes dizia "60s" fixo mesmo com env mudado.
const ubTimeoutMsg = (ms = UB_TIMEOUT_MS) => `timeout ${Math.round(ms / 1000)}s — extensao nao respondeu: tente de novo ou cheque cv_ubrowser_status`;

// ---- Abrir o Chrome do dono SOZINHO (doutrina: agente pode lançar em qualquer perfil) ----
// EXTENSAO_OFFLINE: abrir app passa pelo fluxo de desktop (apps+open-app, sem roubar foco); aqui so se resolve o display com WM
// (console real primeiro — CRD :20 não tem WM), limpa Singleton de crash e lança o Chrome
// (renderer-limit 3 do dono + restore-last-session) no perfil pedido, esperando a ponte (poll
// com teto — sleep cego é proibido). Perfil precisa ter a extensão UBrowser carregada.
const UB_CHROME_DIR = process.env.CANIVETE_UB_CHROME_DIR || join(homedir(), ".config", "google-chrome");
const UB_CHROME_BIN = ["/usr/bin/google-chrome-stable", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => existsSync(p)) || "google-chrome";
const UB_PROC_CMD = (pid) => { try { return readFileSync(join("/proc", String(pid), "cmdline"), "utf8").replace(/\0/g, " "); } catch { return ""; } };
const UB_OWNER_PIDS = () => {
  const pids = [];
  try {
    for (const d of readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      const cmd = UB_PROC_CMD(d);
      // Chrome do DONO: processo principal sem --type=; exclui headless do canivete (outro perfil) e crashpad
      if (!/google-chrome|chromium/.test(cmd) || cmd.includes("--type=") || cmd.includes("--headless") || cmd.includes("canivete-chrome-profile") || cmd.includes("crashpad")) continue;
      pids.push({ pid: Number(d), cmd: cmd.trim().slice(0, 100) });
    }
  } catch {}
  return pids;
};
function ubResolveDisplay() {
  const cands = [];
  if (process.env.DISPLAY) cands.push({ display: process.env.DISPLAY, auth: process.env.XAUTHORITY || "" });
  if (process.env.CANIVETE_UB_DISPLAY) cands.push({ display: process.env.CANIVETE_UB_DISPLAY, auth: process.env.CANIVETE_UB_XAUTH || "" });
  try { // X servers vivos: console real (-seat/vt) primeiro; virtual do chrome-remote-desktop por último
    const xs = [];
    for (const d of readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      const m = UB_PROC_CMD(d).match(/(?:^|\/)(?:Xorg|Xvnc|Xvfb)\s+:(\d+)/);
      if (m) xs.push({ display: `:${m[1]}`, console: /-seat\s|vt\d+/.test(UB_PROC_CMD(d)) });
    }
    xs.sort((a, b) => (b.console ? 1 : 0) - (a.console ? 1 : 0));
    for (const x of xs) for (const auth of [process.env.XAUTHORITY || "", `/var/run/lightdm/root/${x.display}`, join(homedir(), ".Xauthority")]) {
      if (!cands.some((c) => c.display === x.display && c.auth === auth)) cands.push({ display: x.display, auth });
    }
  } catch {}
  for (const c of cands) {
    try { // exit 0 do wmctrl = display com gerenciador de janelas = mesa do dono (CRD :20 falha)
      if (spawnSync("wmctrl", ["-l"], { env: { ...process.env, DISPLAY: c.display, ...(c.auth ? { XAUTHORITY: c.auth } : {}) }, timeout: 3000 }).status === 0) return c;
    } catch {}
  }
  return cands[0] || { display: ":0", auth: "" };
}
function ubProfileNames() { // dir → rótulo humano (Local State > profile.info_cache) — report rmvzvi0hy
  try {
    const ls = JSON.parse(readFileSync(join(UB_CHROME_DIR, "Local State"), "utf8"));
    const ic = ls && ls.profile && ls.profile.info_cache;
    const m = {};
    if (ic && typeof ic === "object") for (const [d, v] of Object.entries(ic)) m[d] = String((v && v.name) || "").trim();
    return m;
  } catch { return {}; }
}
const ubConnectedLabels = () => { // rótulos dos perfis conectados agora (p/ saber SE o pedido é o conectado)
  try {
    const st = ubStats();
    const exts = Array.isArray(st.extensions) ? st.extensions : [];
    return exts.filter((e) => e.connected).map((e) => String(e.profileLabel || "").trim()).filter(Boolean);
  } catch { return []; }
};
const UB_LABELS_FILE = () => join(process.env.CANIVETE_CONFIG_DIR || join(homedir(), ".config", "canivete"), "ub-profile-labels.json");
function ubLabelMap() { // rótulo do popup → dir, aprendido em wake (popup label não vive no Local State)
  try { return JSON.parse(readFileSync(UB_LABELS_FILE(), "utf8")) || {}; } catch { return {}; }
}
function ubSaveLabel(label, dir) {
  try {
    const m = ubLabelMap();
    if (m[label] !== dir) { m[label] = dir; writeFileSync(UB_LABELS_FILE(), JSON.stringify(m, null, 2) + "\n"); }
  } catch {}
}
function ubNormProfile(p) {
  if (!p) return "Default";
  const s = String(p).trim();
  let dirs = [];
  try { dirs = readdirSync(UB_CHROME_DIR).filter((d) => d === "Default" || /^Profile/.test(d)); } catch {}
  if (!dirs.length) return "Default";
  const norm = (x) => x.toLowerCase().replace(/[\s_-]/g, "");
  const nomes = ubProfileNames();
  const m = ubLabelMap();
  return dirs.find((d) => norm(d) === norm(s)) || (/^\d+$/.test(s) ? dirs.find((d) => d === `Profile ${s}`) : null) || dirs.find((d) => nomes[d] && norm(nomes[d]) === norm(s)) || Object.entries(m).find(([l, d]) => dirs.includes(d) && norm(l) === norm(s))?.[1] || null;
}

// Roteamento por perfil: SE o caller pediu `profile` e ele não casa com nenhuma extensão,
// NÃO roteia em silêncio p/ "qualquer" (comando no perfil ERRADO é pior que erro) —
// devolve erro acionável listando os conectados (clientId/label/idade do último poll).
// Sem profile = comportamento de sempre (broadcast p/ o mais recente).
// plural sem "(s)": summaries legíveis e menores ("1 perfil conectado" / "2 perfis conectados").
function ubPlural(n, one, many) {
  const v = Number(n) || 0;
  return `${v} ${v === 1 ? one : many}`;
}
const UB_TAB_ROUTES = new Map(); // tabId → donos por perfil; IDs podem coincidir entre perfis
const UB_ROUTE_TTL = 10 * 60 * 1000;
function ubLiveOwners(route, live, now = Date.now()) {
  return route ? [...route.owners].filter(([id, v]) => live.has(id) && now - v.ts < UB_ROUTE_TTL) : [];
}
function ubRememberTabs(ext, result, args = {}) {
  const tabs = result?.data?.tabs;
  if (!ext?.id || !Array.isArray(tabs)) return;
  const now = Date.now();
  const filter = String(args.filter || "").toLowerCase();
  for (const [id, route] of UB_TAB_ROUTES) {
    const own = route.owners.get(ext.id);
    if (own && (!filter || own.title.toLowerCase().includes(filter) || own.url.toLowerCase().includes(filter))) route.owners.delete(ext.id);
    if (!route.owners.size) UB_TAB_ROUTES.delete(id);
  }
  for (const t of tabs) if (Number.isInteger(t.id)) {
    const route = UB_TAB_ROUTES.get(t.id) || { owners: new Map() };
    route.owners.set(ext.id, { ts: now, title: String(t.title || ""), url: String(t.url || "") });
    UB_TAB_ROUTES.set(t.id, route);
  }
  if (UB_TAB_ROUTES.size > 500) for (const [id, route] of UB_TAB_ROUTES) {
    for (const [owner, v] of route.owners) if (now - v.ts > UB_ROUTE_TTL) route.owners.delete(owner);
    if (!route.owners.size) UB_TAB_ROUTES.delete(id);
  }
}
async function ubTarget(profile, tabId, tab) {
  if (!profile) {
    const connected = ubListExtensions().filter((e) => e.connected);
    if (!connected.length) return { ok: true, id: null };
    if (connected.length === 1) return { ok: true, id: connected[0].id };
    const live = new Set(connected.map((e) => e.id));
    const knownRoute = UB_TAB_ROUTES.get(Number(tabId));
    if (tabId != null && (!knownRoute?.verifiedAt || Date.now() - knownRoute.verifiedAt >= UB_ROUTE_TTL || !ubLiveOwners(knownRoute, live).length)) {
      const scan = await ubTabsFetch({}, { id: null }, Math.min(UB_TIMEOUT_MS, 5000));
      if (scan.multi && scan.all.some((r) => !r?.ok)) return { ok: false, summary: "um perfil não respondeu à busca de abas — passe profile explícito ou tente de novo" };
    }
    if (tabId != null) {
      const owners = ubLiveOwners(UB_TAB_ROUTES.get(Number(tabId)), live);
      if (owners.length === 1) return { ok: true, id: owners[0][0] };
      if (owners.length > 1) return { ok: false, summary: `tabId ${tabId} existe em mais de um perfil — passe profile da lista de abas` };
      return { ok: false, summary: `tabId ${tabId} não pertence a um perfil conectado — confira se a aba ainda existe` };
    }
    if (tab) {
      const needle = String(tab).toLowerCase();
      const scan = await ubTabsFetch({ filter: tab }, { id: null }, Math.min(UB_TIMEOUT_MS, 5000));
      if (scan.multi && scan.all.some((r) => !r?.ok)) return { ok: false, summary: "um perfil não respondeu à busca de abas — passe profile explícito ou tente de novo" };
      const owners = new Set([...UB_TAB_ROUTES.values()].flatMap((route) => ubLiveOwners(route, live).filter(([, v]) => v.title.toLowerCase().includes(needle) || v.url.toLowerCase().includes(needle)).map(([id]) => id)));
      if (owners.size === 1) return { ok: true, id: [...owners][0] };
      if (owners.size > 1) return { ok: false, summary: `aba "${String(tab).slice(0, 60)}" aparece em mais de um perfil — passe profile da lista de abas` };
      return { ok: false, summary: `aba "${String(tab).slice(0, 60)}" não encontrada nos perfis conectados` };
    }
    return { ok: true, id: null };
  }
  const id = ubResolveProfile(profile);
  if (id) return { ok: true, id };
  const exts = ubListExtensions();
  if (!exts.length) return { ok: false, summary: `profile "${String(profile).slice(0, 60)}" não conectado — NENHUMA extensão conectada | ${UB_OFF_FULL}` };
  const list = exts.map((e) => `${e.id}${e.profileLabel ? ` (${e.profileLabel})` : ""} — último poll há ${Math.round(Math.max(0, e.lastPollAgoMs) / 1000)}s${e.connected ? "" : " (DESCONECTADO)"}`).join("; ");
  return { ok: false, summary: `profile "${String(profile).slice(0, 60)}" não corresponde a NENHUMA extensão — conectados: ${list} | use clientId exato (cv_ubrowser_status → extensions[].id), trecho de URL/label, ou omita profile p/ o mais recente | ${UB_FB}` };
}

reg("cv_ubrowser_status", {
  description: "Estado da ponte e perfis do Chrome logado. Use se a conexão falhar; p/ abrir app sem roubar foco use cv_desktop {action:\"apps\"} + {action:\"open-app\"}. Com tab conhecido, vá direto a overview/read/act sem status e tabs prévios.",
  inputSchema: { type: "object", properties: { profile: { type: "string", description: "perfil Chrome (Default, Profile 1, número ou nome) com a extensão Canivete" } }, required: [] },
  run: async ({ profile } = {}) => {
    const t0 = Date.now();
    ubEnsure();
    let c = ubConnected();
    let launchNote = "";
    const openHint = " · p/ abrir o app sem roubar foco: cv_desktop {action:\"apps\"} + {action:\"open-app\"}";
    const st = ubStats();
    const exts = Array.isArray(st.extensions) ? st.extensions : [];
    const conns = exts.filter((e) => e.connected);
    const newest = conns.slice().sort((a, b) => (a.lastPollAgoMs || 0) - (b.lastPollAgoMs || 0))[0] || null;
    const version = newest?.info?.bg ? String(newest.info.bg) : undefined;
    const noLabel = conns.length > 0 && conns.every((e) => !e.profileLabel);
    const noInfo = conns.length > 0 && conns.every((e) => !e.info);
    const oldVer = conns.map((e) => (e.info?.bg ? String(e.info.bg) : "")).find((v) => v && ubVerLt(v, UB_VER_ACT));
    // dicas de roteamento: cada uma existe p/ evitar erro depois (profile errado, activate antigo)
    const hints = [];
    if (oldVer) hints.push(`extensão rodando ${oldVer} (< ${UB_VER_ACT}) — tab.activate indisponível: {action:"reload-extension"} aplica o código novo, depois re-status (data.version)`);
    if (conns.length > 1) hints.push(`${conns.length} perfis conectados — tabId ou título conhecido é roteado; passe profile se a aba existir em mais de um perfil`);
    if (noInfo) hints.push("hello do perfil ausente após restart (label/versão/tabs) — {action:\"reload-extension\"} reenvia sem fechar abas");
    else if (noLabel) hints.push("profileLabel ausente — configure o nome do perfil no popup da extensão p/ alvo por nome legível");
    // status enxuto: o info cru da extensão (UA/tabUrls/accessMode…) duplicava dados e inflava
    // a resposta em ~3x. Fica o que decide roteamento/versão; o resto vive em cv_owner_alerts/act.
    const slimExts = exts.map((e) => ({ id: e.id, ...(e.profileLabel ? { label: e.profileLabel } : {}), connected: !!e.connected, lastPollAgoMs: e.lastPollAgoMs, queued: e.queued, ...(e.info?.bg ? { version: String(e.info.bg) } : {}), ...(e.info?.tabs != null ? { tabs: e.info.tabs } : {}) }));
    return devOut({ status: c ? "success" : "error", summary: c ? `UBrowser pronto — ${ubPlural(conns.length, "perfil conectado", "perfis conectados")}${launchNote}${openHint}` : `EXTENSÃO OFFLINE — p/ abrir sem roubar foco: cv_desktop {action:\"apps\"} + {action:\"open-app\"} (reusa/minimiza); dono: popup da extensão ATIVO`, data: { connected: c, ...(version ? { version } : {}), ...(hints.length ? { hint: hints.join(" | ") } : {}), extensions: slimExts, bridge: { port: st.port, ...(st.queued ? { queued: st.queued } : {}), ...(st.pending ? { pending: st.pending } : {}), ...(conns.length ? {} : { lastPollAgoMs: st.lastPollAgoMs }), ...(st.expiredDropped ? { expiredDropped: st.expiredDropped } : {}) } }, telemetry: { execution_time_ms: Date.now() - t0 }, next: !c ? [{ tool: "cv_desktop", reason: "Abrir o app sem roubar foco: apps + open-app (reusa/minimiza a janela)" }] : [] });
  },
});

// vigia de avisos: drena o ring de erros de console/rede empurrados pela extensão (/ubpush)
// — o piggyback 📬 nas respostas aponta pra cá. since = ISO ou ms; drain marca lido.
reg("cv_ubrowser_alerts", {
  description: "AVISOS do Chrome do dono (vigia): erros de console/rede que a extensão empurrou desde a última leitura (ring 30, persistido no painel). Chame quando vir o hint 📬 ou periodicamente após agir numa aba; since=ISO/ms traz só o novo. Não toca no Chrome — só lê o buffer da ponte. Console COMPLETO da aba: cv_ubrowser_act {action:\"console\"}.",
  inputSchema: { type: "object", properties: { since: { type: "string", description: "só alertas a partir de: ISO (\"2026-11-15T10:00:00Z\") ou epoch ms — p/ drenar apenas o novo entre duas leituras" } }, required: [] },
  run: async ({ since } = {}) => {
    const t0 = Date.now();
    const list = ubAlertsList(since);
    if (!list.length) return devOut({ summary: `sem alertas${since ? " desde " + String(since) : " desde o boot do daemon"} — aba(s) sem erros de console/rede empurrados`, data: { drained: true }, telemetry: { execution_time_ms: Date.now() - t0 } });
    const err = list.filter((a) => a.kind !== "net").length, net = list.length - err;
    return devOut({ summary: `${ubPlural(list.length, "alerta", "alertas")}${since ? " desde " + String(since) : ""} (${err} console · ${net} rede) — mais novo: ${list[list.length - 1].text.slice(0, 90)}`, data: { alerts: list, drained: true }, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_ubrowser_read", reason: "Ver a aba que errou (tab = trecho do url dos alertas)" }] });
  },
});

reg("cv_ubrowser_tabs", {
  description: "Leitura: lista até 30 abas (filtro por título/URL) do Chrome. profile limita a um perfil; sem ele, consolida perfis conectados. Use offset para paginar. Não ativa abas nem muda o foco.",
  inputSchema: { type: "object", properties: { filter: { type: "string", description: "substring em título+url (case-insensitive)" }, max: { type: "number", default: 30, description: "abas nesta página (default 30)" }, offset: { type: "number", default: 0, description: "posição inicial para paginação" }, profile: { type: "string", description: "clientId de um perfil conectado; omitir consolida os perfis" } }, required: [] },
  run: async ({ filter, max = 30, offset = 0, profile } = {}) => {
    const t0 = Date.now();
    const tgt = await ubTarget(profile);
    if (!tgt.ok) return devOut({ status: "error", summary: tgt.summary, data: { profile: String(profile) }, telemetry: { execution_time_ms: Date.now() - t0 } });
    // Fetch the complete matching set so pagination remains global across profiles.
    const args = filter ? { filter } : {};
    const res = await ubTabsFetch(args, tgt, UB_TIMEOUT_MS);
    const isBad = (r) => r && (r.__offline || r.__timeout);
    if (res.multi) {
      const goods = [], bads = [];
      res.all.forEach((r, i) => (isBad(r) ? bads.push({ e: res.exts[i], r }) : goods.push({ e: res.exts[i], r })));
      if (!goods.length) return devOut({ status: "error", summary: res.all[0].__offline ? UB_OFF_FULL : `${ubTimeoutMsg()} | ${UB_FB}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
      const tabs = [];
      const profiles = goods.map(({ e, r }) => {
        const d = r.data || {};
        const ta = Array.isArray(d.tabs) ? d.tabs : Array.isArray(d) ? d : [];
        const ws = Array.isArray(d.windows) ? d.windows : [];
        for (const t of ta) tabs.push(ubTabsSlim(t, ubProfTag(e)));
        return { id: e.id, ...(e.profileLabel ? { label: e.profileLabel } : {}), windows: ws.length, tabs: ta.length };
      });
      for (const b of bads) profiles.push({ id: b.e.id, ...(b.e.profileLabel ? { label: b.e.profileLabel } : {}), error: b.r.__offline ? "offline" : "timeout" });
      const f = ubTabsFilterMax(tabs, filter, max, offset);
      const c = ubTabsCompact(f.tabs, { singleProfile: goods.length <= 1 });
      const omitNote = f.omitted ? ` (${f.omitted} restantes; offset=${offset + f.tabs.length} para continuar)` : "";
      const badNote = bads.length ? ` (${bads.length} perfil sem resposta: ${bads.map((b) => b.e.profileLabel || b.e.id).join(", ")})` : "";
      return devOut({ summary: `${ubPlural(f.tabs.length, "aba", "abas")} em ${ubPlural(profiles.length, "perfil", "perfis")}${omitNote}${badNote}`, data: { tabs: c.tabs, ...c.hoist, profiles, total: f.total, offset, ...(f.omitted ? { omitted: f.omitted, nextOffset: offset + f.tabs.length } : {}) }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    const r = res.single;
    if (r.__offline || r.__timeout) return devOut({ status: "error", summary: r.__offline ? UB_OFF_FULL : `${ubTimeoutMsg()} | ${UB_FB}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    if (!r.ok) return devOut({ status: "error", summary: `extensão: ${r.error} | ${UB_FB}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    const tabs = r.data.tabs || r.data || [];
    const wins = r.data.windows || [];
    const ext0 = res.exts[0] || null;
    const slim = (Array.isArray(tabs) ? tabs : []).map((t) => ubTabsSlim(t, ubProfTag(ext0)));
    const f = ubTabsFilterMax(slim, filter, max, offset);
    const c = ubTabsCompact(f.tabs, { singleProfile: true });
    const omitNote = f.omitted ? ` (${f.omitted} restantes; offset=${offset + f.tabs.length} para continuar)` : "";
    return devOut({ summary: `${ubPlural(f.tabs.length, "aba", "abas")} em ${wins.length ? ubPlural(wins.length, "janela", "janelas") : "? janelas"}${omitNote}`, data: { tabs: c.tabs, ...c.hoist, profiles: ext0 ? [{ id: ext0.id, ...(ext0.profileLabel ? { label: ext0.profileLabel } : {}), windows: wins.length, tabs: (Array.isArray(tabs) ? tabs : []).length }] : [], total: f.total, offset, ...(f.omitted ? { omitted: f.omitted, nextOffset: offset + f.tabs.length } : {}) }, telemetry: { execution_time_ms: Date.now() - t0 } });
  },
});

reg("cv_ubrowser_overview", {
  description: "Entenda uma aba e encontre o caminho curto para um objetivo: goal ordena controles relevantes e devolve até 5 seletores com contexto/href. Use direto com tab/tabId; read só para texto, snapshot find quando o alvo não aparecer. Sem goal, mostra mapa geral.",
  inputSchema: { type: "object", properties: { tabId: { type: "number" }, tab: { type: "string", description: "trecho do título/URL" }, goal: { type: "string", description: "o que deseja localizar ou fazer, ex: 'abrir configurações de conta'" }, max: { type: "number", description: "controles por página (15 com goal; 35 sem goal)" }, offset: { type: "number", default: 0, description: "paginação de controles (use nextOffset)" }, order: { type: "string", enum: ["action", "dom"], default: "action", description: "action=campos/botões antes de links; dom=ordem da página" }, detail: { type: "string", enum: ["compact", "full"], default: "compact", description: "compact=corta campos redundantes; full=payload cru" }, headingsMax: { type: "number", default: 15, description: "máximo de títulos no compact" }, profile: { type: "string" } }, required: [] },
  run: async ({ tabId, tab, goal, max, offset = 0, order = "action", detail = "compact", headingsMax = 10, profile } = {}) => {
    const t0 = Date.now(), tgt = await ubTarget(profile, tabId, tab);
    if (!tgt.ok) return devOut({ status: "error", summary: tgt.summary, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    const tBridge = Date.now();
    const r = await ubSendRead("tab.overview", { tabId, tab, max: max ?? (goal ? 15 : 35), offset, order, ...(goal ? { goal: String(goal).slice(0, 120) } : {}) }, UB_TIMEOUT_MS, tgt.id);
    const bridgeMs = Date.now() - tBridge;
    if (r.__offline || r.__timeout) return devOut({ status: "error", summary: r.__offline ? UB_OFF_FULL : `${ubTimeoutMsg()} | ${UB_FB}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    if (!r.ok) return devOut({ status: "error", summary: `extensão: ${r.error} | ${UB_FB}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    const d = ubOverviewSlim(r.data || {}, { detail, headingsMax });
    const hOmit = d.headingsOmitted ? ` (+${d.headingsOmitted} títulos omitidos)` : "";
    const nextNote = d.nextOffset != null ? ` (mais: offset=${d.nextOffset})` : "";
    const whoNote = d.page?.who ? ` [conta: ${String(d.page.who).slice(0, 60)}]` : "";
    return devOut({ summary: `${d.page?.title || "Página"}${whoNote}: ${d.controls?.length || 0}/${d.controlsTotal || 0} controles${d.allControls ? ` (${d.allControls} na página)` : ""} · ${d.headings?.length || 0} títulos${hOmit} · ${ubPlural(d.forms?.length || 0, "formulário", "formulários")}${goal ? ` · objetivo: ${d.matches?.length || 0} candidato(s)${d.goalMatched ? "" : " — tente outra expressão ou snapshot find"}` : ""}${nextNote}${detail === "compact" ? "" : " [full]"}`, data: { ...(Number.isInteger(r.data?.tabId) ? { tabId: r.data.tabId } : {}), ...(tgt.id ? { profile: tgt.id } : {}), ...d }, telemetry: { execution_time_ms: Date.now() - t0, bridge_ms: bridgeMs } });
  },
});

reg("cv_ubrowser_read", {
  description: "Lê aba do dono COM login (texto+links). Mire com tab:\"trecho\" ou tabId. Página pública (sem login)? NÃO use este — cv_webfetch (estática) ou cv_browser_navigate (JS); não gasta a aba do dono. mode=distill (default, enxuto) | raw (integral + links). outline=true: só estrutura (h1-h6 + contagens) p/ triagem. maxChars/maxLinks dão teto. AUTOMÁTICO: espera a página aquietar (SPA), perfura shadow DOM, inputs mostram value separado (`[campo text Nome] = \"João\"`). Pra JS use evaluate no act; pra erros/rede use act console. selector=\"CSS\" escopa a leitura a um container (#app, table, ...); texto curto em página grande ganha WARN no summary (tente mode:\"raw\" ou snapshot).",
  inputSchema: { type: "object", properties: { tabId: { type: "number" }, tab: { type: "string", description: "trecho do título/URL (resolve p/ tabId; IDs mudam)" }, maxChars: { type: "number", default: 2500 }, maxLinks: { type: "number", default: 15 }, mode: { type: "string", enum: ["distill", "raw"], default: "distill", description: "distill=destilado enxuto (default); raw=texto integral opt-out" }, outline: { type: "boolean", description: "outline=true: só estrutura (h1-h6 + contagens) p/ triagem rápida" }, settle: { type: "boolean", description: "auto (padrão): pula espera em página completa; true força settle p/ SPA que ainda hidrata" }, selector: { type: "string", description: "CSS p/ escopar a leitura a um container (ex: \"#app\", \"table.turmas\") — erro \"seletor não encontrado\" se não achar" }, profile: { type: "string", description: "perfil opcional; tabId ou tab conhecido é roteado automaticamente" } }, required: [] },
  run: async ({ tabId, tab, mode, maxChars, maxLinks, outline, settle, selector, profile }) => {
    const t0 = Date.now();
    const tgt = await ubTarget(profile, tabId, tab);
    if (!tgt.ok) return devOut({ status: "error", summary: tgt.summary, data: { profile: String(profile) }, telemetry: { execution_time_ms: Date.now() - t0 } });
    // outline=true: força mode raw — o background intercepta distill e ignora o outline
    // (devolvia 4KB de texto em vez de estrutura). Content lê a.outline e responde só headings.
    const effMode = outline ? "raw" : (mode || "distill");
    const tBridge = Date.now();
    const r = await ubSendRead("tab.read", { tabId, tab, mode: effMode, maxChars, maxLinks, ...(outline ? { outline: true } : {}), ...(settle !== undefined ? { settle } : {}), ...(selector ? { selector } : {}) }, UB_TIMEOUT_MS, tgt.id);
    const bridgeMs = Date.now() - tBridge;
    if (r.__offline || r.__timeout) return devOut({ status: "error", summary: r.__offline ? UB_OFF_FULL : `${ubTimeoutMsg()} | ${UB_FB}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    if (!r.ok) return devOut({ status: "error", summary: `extensão: ${r.error}${ubErrHint(r.error) || ""} | ${UB_FB}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    const body = r.data.markdown || r.data.text || "";
    const allLinks = r.data.links || [];
    const links = allLinks.slice(0, 15);
    const omitted = allLinks.length > links.length ? allLinks.length - links.length : 0;
    const omitNote = omitted ? ` (+${omitted} links omitidos)` : "";
    const warnNote = r.data.warn ? ` | ${r.data.warn}` : "";
    const kindNote = outline ? `outline ${r.data.stats?.chars ?? body.length} chars` : r.data.fallback ? `recuperação ${r.data.fallback} ${r.data.stats?.chars ?? body.length} chars` : (r.data.markdown ? `destilado ${r.data.stats?.chars ?? body.length} chars` : "");
    // "mapear cliques" é o óbvio da descrição; só orienta quando há links truncados.
    const nxt = omitted > 0 ? [{ tool: "cv_ubrowser_read", reason: "mode:\"raw\" traz o texto integral e links completos" }] : [];
    // stats: ms/total_ms são ruído (bridge_ms já cobre); chars/linhas/descartadas dizem a qualidade.
    const st = r.data.stats && typeof r.data.stats === "object"
      ? { chars: r.data.stats.chars, linhas: r.data.stats.linhas, descartadas: r.data.stats.descartadas, ...(r.data.stats.settle_ms ? { settle_ms: r.data.stats.settle_ms } : {}) }
      : undefined;
    const whoR = r.data.who ? ` [conta: ${String(r.data.who).slice(0, 60)}]` : "";
    const originR = (() => { try { return new URL(r.data.url).origin; } catch { return String(r.data.url || "").slice(0, 60); } })();
    return devOut({ summary: `${r.data.title}${whoR} — ${originR}${kindNote ? ` (${kindNote})` : ""}${omitNote}${warnNote}${ubAlertsHint()}`, data: { title: r.data.title, url: r.data.url, ...(r.data.who ? { who: r.data.who } : {}), ...(r.data.metas ? { metas: r.data.metas } : {}), ...(r.data.live ? { live: r.data.live } : {}), text: trimOut(body, outline ? 2000 : 4000), ...(links.length ? { links } : {}), ...(omitted ? { linksOmitted: omitted } : {}), ...(r.data.warn ? { warn: r.data.warn } : {}), ...(r.data.fallback ? { fallback: r.data.fallback } : {}), ...(st ? { stats: st } : {}), ...(outline ? { outline: true } : {}) }, telemetry: { execution_time_ms: Date.now() - t0, bridge_ms: bridgeMs }, next: nxt });
  },
});

// UB_SNAP_PURE_START — lógica pura do cv_ubrowser_snapshot (rank/junk/auto-compact-por-campos). Sem I/O: testável via node -e sem extensão.
// Rank: viewport → nome → papel (editáveis por último, como antes). Junk: sem nome descartado com `omitted`. Auto-compact: corta CAMPOS por nível, nunca elementos.
// Fold: runs ≥6 consecutivos com mesmo role+head viram 1 marcador com refs preservadas (mcprune-style).
// DedupLinks: mesmo (texto+href) mantém o primeiro.
const UB_SNAP_ROLE_SCORE = { button: 3, link: 3, textbox: 3, combobox: 3, checkbox: 3, radio: 3, switch: 3, slider: 3, searchbox: 3, spinbutton: 2, menuitem: 2, menuitemcheckbox: 2, menuitemradio: 2, tab: 2, option: 1, listitem: 1, row: 1, heading: 0, img: -2, generic: -2, "": -2 };
const UB_KEEP_NNL = new Set(["button", "link", "textbox", "combobox", "checkbox", "radio", "switch", "slider", "searchbox", "spinbutton", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "option"]);
const UB_SNAP_BYTE_BUDGET = 12000; // ~3k tokens: acima disso corta CAMPOS (nunca elementos — contagem intacta)
// Primitivos puros (label/role/box/viewport/editable/bytes/fold/dedup): ver core/snapshot.mjs — fonte única.
// Mantidos aqui: junk/score/rank/auto-compact (regras específicas do ubrowser: layer boost, editáveis por último).
function ubSnapIsJunk(el) {
  if (!el || typeof el !== "object") return true;
  if (ubSnapLabel(el)) return false; // com nome/texto nunca é junk
  if (String(el.type || "").toLowerCase() === "hidden") return true; // input hidden
  if (typeof el.layer === "string" && el.layer) return false; // v11: em overlay (modal/menu/popover) nunca é junk — o LLM precisa ver a camada
  if (!ubSnapHasBox(el)) return true; // invisível e sem nome
  if (!UB_KEEP_NNL.has(ubSnapRole(el))) return true; // genérico/heading/img sem nome
  return false; // botão/link/campo visível sem nome: mantém (acionável via selector)
}
function ubSnapScore(el) {
  let s = 0;
  if (ubSnapInViewport(el)) s += (Number(el?.y) || 0) >= 0 ? 2 : 1; // viewport primeiro
  else s -= 3;
  s += ubSnapLabel(el) ? 2 : -2; // com nome primeiro
  s += UB_SNAP_ROLE_SCORE[ubSnapRole(el)] ?? 0; // papel: ação > leitura > genérico
  try { if (el && el.layer === "modal") s += 2; else if (el && el.layer) s += 1; } catch {} // v11: camada de overlay primeiro (modal bloqueia a página)
  if (ubSnapIsEditable(el)) s -= 5; // editáveis por último (comportamento histórico)
  if (String(el?.state || "").includes("disabled")) s -= 2;
  return s;
}
function ubSnapRank(els) {
  return [...els]
    .map((el, i) => ({ el, i, s: ubSnapScore(el) }))
    .sort((a, b) => (b.s - a.s) || ((a.el?.y || 0) - (b.el?.y || 0)) || ((a.el?.x || 0) - (b.el?.x || 0)) || (a.i - b.i))
    .map((r) => r.el);
}
// auto-compact-por-campos: N1 path/state/level/type/href → N2 x/y/w/h (layout; cursor re-mede via selector) → N3 name/text 60→40 → N4 shape compact+selector (ação intacta). depth e layer/layerLabel NUNCA caem — hierarquia e camada p/ o LLM. Contagem SEMPRE intacta.
function ubSnapCompact(els, budget = UB_SNAP_BYTE_BUDGET) {
  const bytes0 = ubSnapBytes(els);
  if (bytes0 <= budget) return { elements: els, autoCompact: false, dropped: [], bytes: bytes0 };
  const drop = (o, ks) => { const c = { ...o }; for (const k of ks) delete c[k]; return c; };
  let out = els.map((el) => drop(el, ["path", "state", "level", "type", "href"]));
  let dropped = ["path", "state", "level", "type", "href"];
  if (ubSnapBytes(out) <= budget) return { elements: out, autoCompact: true, dropped, bytes: ubSnapBytes(out) };
  out = out.map((el) => drop(el, ["x", "y", "w", "h"]));
  dropped = [...dropped, "x", "y", "w", "h"];
  if (ubSnapBytes(out) <= budget) return { elements: out, autoCompact: true, dropped, bytes: ubSnapBytes(out) };
  out = out.map((el) => ({ ...el, ...(el.name ? { name: String(el.name).slice(0, 40) } : {}), ...(el.text ? { text: String(el.text).slice(0, 40) } : {}) }));
  dropped = [...dropped, "text>40", "name>40"];
  if (ubSnapBytes(out) <= budget) return { elements: out, autoCompact: true, dropped, bytes: ubSnapBytes(out) };
  out = out.map(({ ref, tag, text, role, name, selector, depth, layer, layerLabel, folded, foldRefs }) => ({ ref, tag, text, role, ...(name ? { name } : {}), ...(selector ? { selector } : {}), ...(depth ? { depth } : {}), ...(layer ? { layer, ...(layerLabel ? { layerLabel } : {}) } : {}), ...(folded ? { folded, foldRefs } : {}) }));
  dropped = [...dropped, "shape=compact+selector"];
  return { elements: out, autoCompact: true, dropped, bytes: ubSnapBytes(out) };
}
// UB_SNAP_PURE_END

// Cache ref→selector (#48: click por ref). Chave = tabId ?? tab ?? "active".
// Refs morrem na navegação — sem detector barato, miss vira erro acionável (re-snapshot).
const UB_SNAP_CACHE = new Map();
function ubSnapCacheKey({ tabId, tab }) {
  if (tabId !== undefined && tabId !== null && String(tabId) !== "") return `id:${tabId}`;
  if (tab) return `tab:${String(tab).toLowerCase()}`;
  return "active";
}
function ubSnapCacheStore(key, elements) {
  try {
    UB_SNAP_CACHE.set(key, (Array.isArray(elements) ? elements : []).map((el) => ({ ref: el.ref, selector: el.selector })).filter((e) => e.ref !== undefined && e.selector));
    if (UB_SNAP_CACHE.size > 5) UB_SNAP_CACHE.delete(UB_SNAP_CACHE.keys().next().value);
  } catch {}
}
function ubSnapCacheResolve(key, ref) {
  const box = UB_SNAP_CACHE.get(key);
  if (!box) return { ok: false, error: `sem snapshot em cache p/ esta aba — rode cv_ubrowser_snapshot antes de usar ref` };
  const hit = box.find((e) => String(e.ref) === String(ref));
  if (!hit) return { ok: false, error: `ref ${ref} expirada (snapshot mudou/navegou) — re-snapshot e use a ref nova` };
  return { ok: true, selector: hit.selector };
}

// UB_OWNER_PURE_START — puros do tools-owner (tabs filter/max, retry do evaluate,
// undefined-vs-null, remontagem chunked, chave do shot). Sem I/O: testáveis via node.
function ubTabsFilterMax(tabs, filter, max, offset = 0) {
  try {
    const list = Array.isArray(tabs) ? tabs : [];
    const needle = String(filter || "").trim().toLowerCase();
    const cap = Number.isFinite(Number(max)) && Number(max) > 0 ? Math.floor(Number(max)) : Infinity;
    const kept = needle
      ? list.filter((t) => { try { return (((t.title || "") + " " + (t.url || "")).toLowerCase().includes(needle)); } catch { return false; } })
      : list.slice();
    const start = Number.isFinite(Number(offset)) ? Math.max(0, Math.floor(Number(offset))) : 0;
    const page = kept.slice(start, start + cap);
    const omitted = Math.max(kept.length - start - page.length, 0);
    return { tabs: page, omitted, total: kept.length, offset: start };
  } catch { return { tabs: Array.isArray(tabs) ? tabs.slice(0, 50) : [], omitted: 0 }; }
}
// Retry do evaluate: vale a VERDADE MAIS NOVA — adota r2 seja ok ou erro;
// pendings (__timeout/__offline, sem resposta) mantêm o comportamento antigo.
function ubEvalPickRetry(r, r2) {
  try {
    if (r2 && (("ok" in r2) || r2.__timeout || r2.__offline)) return r2;
    return r;
  } catch { return r; }
}
// undefined-vs-null: "undefined" = rodou e retornou undefined; "null" = null ou
// falha de transporte; "value" = tem valor (inclui 0/false/"").
function ubEvalNullKind(d) {
  try {
    if (d && typeof d === "object" && d.undefined === true) return "undefined";
    const v = d ? d.value ?? null : null;
    if (v === null) return "null";
    return "value";
  } catch { return "null"; }
}
// Chunked (>500kB fatiado pelo bridge): remonta chunks.join("") → JSON → data;
// falha → erro acionável em vez de degradar p/ null-warn.
function ubReassembleChunks(r) {
  try {
    if (!r || !r.chunked || !Array.isArray(r.chunks)) return { ok: false, error: "not-chunked" };
    const full = r.chunks.join("");
    const parsed = JSON.parse(full);
    if (parsed && typeof parsed === "object" && ("data" in parsed)) return { ok: true, data: parsed.data };
    return { ok: true, data: parsed };
  } catch { return { ok: false, error: "resposta grande — refine com max/compact/offset" }; }
}
function ubShotCacheKey({ tabId, tab }, data) {
  try {
    if (data && data.tab && data.tab.id !== undefined && data.tab.id !== null) return `id:${data.tab.id}`;
    if (tabId !== undefined && tabId !== null && String(tabId) !== "") return `id:${tabId}`;
    if (tab) return `tab:${String(tab).toLowerCase()}`;
    return "active";
  } catch { return "active"; }
}
// UB_OWNER_PURE_END

// UB_OWNER_POWER_START — ganhos de PODER/usabilidade (verções, erros que instruem, tabs
// multi-perfil, timeout de ações pesadas, activate). Puros: testáveis via node sem extensão.
const UB_VER_ACT = "1.7.3"; // tab.activate exige extensão ≥ 1.7.3 (contrato c/ background)
const UB_VER_ELEM = "1.9.0"; // elem_pick (marcação humana de elemento) exige extensão ≥ 1.9.0
function ubVerNum(v) {
  try {
    const m = String(v || "").match(/(\d+)\.(\d+)(?:\.(\d+))?/);
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3] || 0)];
  } catch { return null; }
}
function ubVerLt(a, b) {
  const x = ubVerNum(a), y = ubVerNum(b);
  if (!x || !y) return false; // "?" / versão desconhecida: NUNCA bloqueia por versão
  return x[0] !== y[0] ? x[0] < y[0] : (x[1] !== y[1] ? x[1] < y[1] : x[2] < y[2]);
}
// Erro da extensão/ponte → instrução de recovery (cada caso é um erro REAL já visto no protocolo).
function ubErrHint(error) {
  const s = String(error || "");
  if (/seletor|SELECTOR/i.test(s)) return " — rode cv_ubrowser_snapshot (ou find com trecho de texto) p/ ver seletores atuais";
  if (/não encontrada|nao encontrada|not found|NOTFOUND|nenhuma aba/i.test(s)) return " — mire de novo: cv_ubrowser_tabs lista as abas/atuais (tabId ou trecho de título/URL)";
  if (/aba fechou/i.test(s)) return " — a aba morreu OU o tabId é de OUTRO perfil conectado: reliste com cv_owner_inspect {action:'tabs'} (cada aba traz profile) e repita passando profile:<clientId>";
  if (/sem histórico/i.test(s)) return " — back/forward precisam de historico do Chrome: navegue (goto) antes";
  if (/CSP|eval/i.test(s)) return " — suba pra CDP: act {action:'cdp', method:'Runtime.evaluate'} é imune a CSP (read/snapshot dão o dado sem JS)";
  if (/401|403|token/i.test(s)) return " — token divergente: confira o campo token no popup da extensão";
  return null;
}
// scan/flow varrem N passos/páginas: transporte com env baixo (ex: 10s) mata a varredura no meio —
// pesadas ganham piso de 90s (teto próprio 165s = guard do host #50; nada acima disso volta sync vivo). Default global intacto.
// Lista virtual em aba de fundo: o Chrome pausa rAF e não despacha scroll (frame-aligned).
// O shim enfileira rAF e o content dispara 'ub-flush' após cada rolagem (ubRafKick), o que
// renderiza a janela sob demanda sem trazer a aba à frente. Instalado só no scan; restaurado
// no finally. Marca data-ub-rafshim p/ o content saber que pode kickar.
const UB_RAF_SHIM = "window.__ubRAForig=window.__ubRAForig||window.requestAnimationFrame;window.__ubRAFq=window.__ubRAFq||[];window.__ubRAFid=window.__ubRAFid||0;window.__ubFlush=function(){var q=window.__ubRAFq.splice(0);for(var i=0;i<q.length;i++){try{q[i].cb(performance.now())}catch(e){}}return q.length};window.__ubFlushH=function(){window.__ubFlush()};document.removeEventListener('ub-flush',window.__ubFlushH);document.addEventListener('ub-flush',window.__ubFlushH);window.requestAnimationFrame=function(cb){var id=++window.__ubRAFid;window.__ubRAFq.push({id:id,cb:cb});return id};document.documentElement.setAttribute('data-ub-rafshim','1');return 'patched';";
const UB_RAF_RESTORE = "if(window.__ubRAForig)window.requestAnimationFrame=window.__ubRAForig;document.removeEventListener('ub-flush',window.__ubFlushH);delete window.__ubFlush;delete window.__ubFlushH;delete window.__ubRAFq;delete window.__ubRAForig;document.documentElement.removeAttribute('data-ub-rafshim');return 'restored';";
const ubShimRecent = new Map(); // aba virtual recente (10s): evita 1ª passada inútil em snapshots repetidos
// Instala/restaura o shim de rAF numa aba (evaluate cai no MAIN world sozinho).
async function ubRafShimOn(tgt, a) {
  try {
    const sh = await ubSend("tab.evaluate", { tabId: a.tabId, tab: a.tab, js: UB_RAF_SHIM }, 8000, tgt.id);
    return !!(sh && sh.ok && sh.data && sh.data.value === "patched");
  } catch { return false; }
}
async function ubRafShimOff(tgt, a) {
  try { await ubSend("tab.evaluate", { tabId: a.tabId, tab: a.tab, js: UB_RAF_RESTORE }, 8000, tgt.id); } catch {}
}
const UB_HEAVY_ACTIONS = new Set(["scan", "flow"]);
const ubHeavyMs = () => Math.min(Math.max(UB_TIMEOUT_MS, 90000), 165000);
// Param obrigatório por ação (espelha o que a extensão joga como throw) + exemplo pronto p/ colar.
const UB_REQ = {
  goto: ["url", '{action:"goto", tab:"trecho", url:"https://…"}'],
  evaluate: ["js", '{action:"evaluate", tab:"trecho", js:"location.href"}'],
  cdp: ["method", '{action:"cdp", tab:"trecho", method:"Runtime.evaluate", params:{expression:"document.title", returnByValue:true}}'],
  flow: ["steps", '{action:"flow", tab:"trecho", steps:[{cmd:"tab.read"},{cmd:"tab.click", selector:"a"}]}'],
  count: ["selector", '{action:"count", selector:".item"}'],
  attr: ["selector+name", '{action:"attr", selector:"a", name:"href"}'],
};
function ubReqMiss(action, a) {
  try {
    const spec = UB_REQ[action];
    if (!spec) return null;
    const keys = spec[0] === "selector+name" ? ["selector", "name"] : [spec[0]];
    const missing = keys.filter((k) => {
      const v = a[k];
      if (k === "steps") return !Array.isArray(v) || !v.length;
      return v === undefined || v === null || (typeof v === "string" && !v.trim());
    });
    return missing.length ? { keys: spec[0], example: spec[1] } : null;
  } catch { return null; }
}
// shape da aba p/ o agente: título 70 chars, flags true-only (bytes), profile quando vem de fan-out
function ubTabsSlim(t, prof) {
  try {
    const p = prof || {};
    return {
      id: t.id, window: t.windowId ?? t.window ?? t.win,
      ...(t.active ? { active: true } : {}),
      ...(t.incognito ? { incognito: true } : {}),
      ...(t.group ? { group: t.group } : {}), // agentOwned é implícito: group === "Canivete · agente"
      title: String(t.title || "").slice(0, 70), url: t.url,
      ...(p.id ? { profile: p.id } : {}), ...(p.label ? { label: p.label } : {}),
    };
  } catch { return { id: t && t.id, title: "", url: "" }; }
}
// profile/label/window repetidos em cada aba custam ~40% do payload em listas grandes.
// Uniforme → sobe uma vez (window) ou some (profile/label, já no array profiles).
function ubTabsCompact(tabs, { singleProfile = false } = {}) {
  const out = tabs.map((t) => ({ ...t }));
  const hoist = {};
  const same = (key) => {
    const vals = new Set(out.map((t) => t[key]).filter((v) => v !== undefined));
    return vals.size === 1 ? [...vals][0] : undefined;
  };
  if (singleProfile) {
    if (same("profile") !== undefined) for (const t of out) delete t.profile;
    if (same("label") !== undefined) for (const t of out) delete t.label;
  }
  const uniform = (key) => {
    if (!out.length) return undefined;
    const v = out[0][key];
    if (v === undefined) return undefined;
    return out.every((t) => t[key] === v) ? v : undefined;
  };
  const win = uniform("window");
  if (win !== undefined) { for (const t of out) delete t.window; hoist.window = win; }
  const grp = uniform("group");
  if (grp !== undefined) { for (const t of out) delete t.group; hoist.group = grp; }
  return { tabs: out, hoist };
}
const ubProfTag = (e) => {
  const x = e || {};
  return { ...(x.id ? { id: x.id } : {}), ...(x.profileLabel ? { label: x.profileLabel } : {}) };
};
// tabs multi-perfil: SEM profile e 2+ conectadas = consolida TODAS (Promise.all, params iguais).
// 1 conectada (ou profile pedido) = 1 ida-volta — protocolo antigo intocado.
async function ubTabsFetch(args, tgt, timeoutMs) {
  const exts = tgt.id
    ? ubListExtensions().filter((e) => e.id === tgt.id)
    : ubListExtensions().filter((e) => e.connected);
  if (exts.length <= 1) {
    const single = await ubSend("tabs.list", args, timeoutMs, tgt.id);
    ubRememberTabs(exts[0], single, args);
    return { multi: false, single, exts };
  }
  const all = await Promise.all(exts.map((e) => ubSend("tabs.list", args, timeoutMs, e.id)));
  all.forEach((r, i) => ubRememberTabs(exts[i], r, args));
  if (!args.filter && all.every((r) => r?.ok)) for (const route of UB_TAB_ROUTES.values()) route.verifiedAt = Date.now();
  return { multi: true, all, exts };
}
// Leitura passiva idempotente: transitório de navegação (inspecionar logo
// após clique que navegou) ganha 1 repetição após settle — sem isso a 1ª
// inspeção pós-clique morria com canal/contexto fechado (report rmxnzszjw).
async function ubSendRead(cmd, args, to, tgt) {
  return navRetryOnce(() => ubSend(cmd, args, to, tgt));
}
// UB_OWNER_POWER_END
const UB_SHOT_LAST = new Map(); // hash do último shot por aba (frescor v14)

reg("cv_ubrowser_snapshot", {
  description: "Clicáveis da aba → aja com SELECTOR ou ref (refs válidas até a próxima navegação — SEMPRE re-snapshot após goto/click que navega). find=\"texto\": localiza com ±3 contexto sem despejar tudo. layer=\"modal|menu|popover|tooltip\": foca SÓ na camada. Listas grandes dobram sozinhas; links duplicados são removidos. compact (padrão) retorna só ref/tag/texto/role e reduz tokens; max=30 por padrão. Lista virtualizada: já rola e varre sozinho (5 páginas, até 120 itens) — act scan é alias rápido p/ paginar. Rank: viewport→nome→papel.",
  inputSchema: { type: "object", properties: { tabId: { type: "number" }, tab: { type: "string", description: "trecho do título/URL (resolve p/ tabId; IDs mudam)" }, max: { type: "number", default: 30, description: "máximo de elementos por página (default 30, máx 120)" }, offset: { type: "number", default: 0, description: "pula N primeiros (paginação)" }, compact: { type: "boolean", default: true, description: "padrão true: só ref|tag|texto|role; false inclui mais campos por elemento" }, find: { type: "string", description: "busca texto no snapshot e devolve matches ±3 contexto (sem despejar tudo)" }, pages: { type: "number", default: 100, description: "find em lista virtual: janelas de rolagem (1-100, default 100; orçamento 6s)" }, layer: { type: "string", enum: ["modal", "menu", "popover", "tooltip"], description: "foco SÓ na camada (ex: modal de 2 botões sem ler a página inteira)" }, profile: { type: "string", description: "perfil opcional; tabId ou tab conhecido é roteado automaticamente" } }, required: [] },
  run: async ({ tabId, tab, max, offset, compact = true, find, layer, profile, pages }) => {
    const t0 = Date.now();
    const cappedMax = Math.min(Number(max) || 30, 120);
    const needle = String(find || "").trim().toLowerCase();
    const tgt = await ubTarget(profile, tabId, tab);
    if (!tgt.ok) return devOut({ status: "error", summary: tgt.summary, data: { profile: String(profile) }, telemetry: { execution_time_ms: Date.now() - t0 } });
    // pool FIXO 120: com pool adaptativo o `total` mudava conforme o max pedido (75 vs 120)
    // e a paginação mentia. A extensão já coleta 120; o custo extra é o fatiamento no background.
    const poolSize = 120;
    const tBridge = Date.now();
    const pg = Math.min(Math.max(Number(pages) || 100, 1), 100);
    const snapArgs = { tabId, tab, max: poolSize, ...(needle ? { match: needle, pages: pg } : {}) };
    const shimKey = `${tgt.id}:${tabId ?? tab ?? ""}`;
    let shimmed = false;
    let r = null;
    // aba virtual recente (10s): instala o shim ANTES e pula a 1ª passada inútil.
    if ((ubShimRecent.get(shimKey) || 0) > Date.now() - 10000) {
      shimmed = await ubRafShimOn(tgt, { tabId, tab });
      if (shimmed) {
        try { r = await ubSendRead("tab.snapshot", snapArgs, UB_TIMEOUT_MS, tgt.id); }
        finally { await ubRafShimOff(tgt, { tabId, tab }); }
      }
    }
    if (!r) r = await ubSendRead("tab.snapshot", snapArgs, UB_TIMEOUT_MS, tgt.id);
    // lista virtual em aba de fundo: rAF pausado → 1ª passada só vê a dobra. Instala o shim
    // (fila de rAF + flush no scroll sintético) e repete UMA vez; restaura sempre.
    const needsShim = !!(r && r.ok && r.data && (r.data.needsShim || (r.data.overlay && r.data.overlay.needsShim)));
    if (!shimmed && needsShim) {
      shimmed = await ubRafShimOn(tgt, { tabId, tab });
      if (shimmed) {
        try { r = await ubSendRead("tab.snapshot", snapArgs, UB_TIMEOUT_MS, tgt.id); }
        finally { await ubRafShimOff(tgt, { tabId, tab }); }
      }
    }
    if (shimmed) {
      ubShimRecent.set(shimKey, Date.now());
      if (ubShimRecent.size > 50) { try { ubShimRecent.delete(ubShimRecent.keys().next().value); } catch {} }
    }
    const bridgeMs = Date.now() - tBridge;
    if (r.__offline || r.__timeout) return devOut({ status: "error", summary: r.__offline ? UB_OFF_FULL : `${ubTimeoutMsg()} | ${UB_FB}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    if (!r.ok) return devOut({ status: "error", summary: `extensão: ${r.error} | ${UB_FB}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    const elements = Array.isArray(r.data) ? r.data : (Array.isArray(r.data?.items) ? r.data.items : []);
    const overlay = (!Array.isArray(r.data) && r.data && typeof r.data.overlay === "object" && r.data.overlay) ? r.data.overlay : null;
    const overlayNote = (overlay && overlay.open) ? ` | OVERLAY OPEN (${overlay.kind || "?"}${overlay.label ? ` "${String(overlay.label).slice(0, 60)}"` : ""}) — página bloqueada atrás` : "";
    const fallbackNote = overlay && overlay.fallback ? ` | FALLBACK: ${String(overlay.fallbackError || "erro").slice(0, 120)}` : "";
    const shimNote = needsShim && !shimmed ? " | lista virtual em aba de fundo: não rolou (ative a aba p/ varrer tudo)" : "";
    const overlayData = overlay && overlay.open ? { overlay } : {};
    const moreNote = overlay && overlay.more ? "+" : ""; // coleta parou no teto de 120
    const ranked = ubSnapRank(elements);
    const kept = [];
    let junk = 0;
    for (const el of ranked) { if (ubSnapIsJunk(el)) junk++; else kept.push(el); }
    ubSnapCacheStore(ubSnapCacheKey({ tabId, tab }), kept); // ref→selector p/ click por ref (#48)
    const omitNote = junk ? ` (+${junk} junk omitidos)` : "";
    // FOCO NA CAMADA: layer="modal" mostra SÓ a camada (modal de 2 botões sem ler a página);
    // sem filtro e com overlay aberto, a camada do modal vai PRIMEIRO (partição estável).
    let pool = kept, focusNote = "";
    const layerFilter = String(layer || "").trim().toLowerCase();
    if (layerFilter) {
      pool = kept.filter((el) => String(el.layer || "").toLowerCase() === layerFilter);
      if (!pool.length) return devOut({ summary: `layer "${layer}": vazio (overlay: ${overlay && overlay.open ? `${overlay.kind || "?"}${overlay.label ? ` "${String(overlay.label).slice(0, 60)}"` : ""}` : "nenhum aberto"}) em ${ubPlural(kept.length, "elemento", "elementos")}${omitNote}${overlayNote}`, data: { layer, found: false, elements: [], ...overlayData }, telemetry: { execution_time_ms: Date.now() - t0 } });
      focusNote = ` (foco: layer=${layerFilter}, ${pool.length}/${kept.length})`;
    } else if (overlay && overlay.open) {
      const want = String(overlay.kind || "modal").toLowerCase();
      const isTop = (el) => { const l = String(el.layer || "").toLowerCase(); return l === want || (want !== "modal" && l === "modal"); };
      const top = pool.filter(isTop), rest = pool.filter((el) => !isTop(el));
      if (top.length && top.length < pool.length) { pool = [...top, ...rest]; focusNote = ` (foco: ${top.length} da camada "${overlay.kind || "modal"}" primeiro)`; }
    }
    // projeção compacta única (find e compact): tag redundante some; ref continua agindo via cache.
    const slimEl = ({ ref, tag, text, role, name, layer, layerLabel }) => {
      const t = (!tag || !role || tag === role || (tag === "a" && role === "link")) ? undefined : tag;
      // campo preenchido: text=valor e name=rótulo. Sem manter o name, o rótulo sumia e o
      // agente via só "João" sem saber que o campo é "Seu nome".
      const keepName = !!name && name !== text && /^(textbox|searchbox|combobox|spinbutton|checkbox|radio|switch|slider)$/.test(String(role || ""));
      return { ref, ...(t ? { tag: t } : {}), text: text || name || "", role, ...(keepName ? { name } : {}), ...(layer ? { layer, ...(layerLabel ? { layerLabel } : {}) } : {}) };
    };
    // find: matches ±3 contexto, sem fold/dedup (previsível); resto do pipeline pula.
    if (needle) {
      const hits = [];
      pool.forEach((el, i) => {
        const hay = `${el.text || ""} ${el.name || ""}`.toLowerCase();
        if (hay.includes(needle)) hits.push(i);
      });
      if (!hits.length) return devOut({ summary: `find "${find}": nada (varri a página${junk ? `, ${ubPlural(junk, "junk", "junk")} fora` : ""}) — tente trecho menor${overlay && overlay.findTruncated ? `; lista virtual: varredura parcial (teto de ${pg} janelas); abra a aba ou use scan paginado` : " ou act scan em lista virtualizada"}${overlayNote}${focusNote}`, data: { find, found: false, elements: [], ...(overlay && overlay.findTruncated ? { truncated: true } : {}), ...overlayData }, telemetry: { execution_time_ms: Date.now() - t0 } });
      const win = new Set();
      for (const h of hits) for (let k = Math.max(0, h - 3); k <= Math.min(pool.length - 1, h + 3); k++) win.add(k);
      const hitSet = new Set(hits);
      const lines = [...win].sort((a, b) => a - b).map((i) => {
        const el = pool[i];
        const tag = `[${el.ref ?? i}] ${el.role || el.tag} "${(el.text || el.name || "").slice(0, 80)}"`;
        return hitSet.has(i) ? `→ ${tag}  ← MATCH` : `  ${tag}`;
      });
      return devOut({ summary: `find "${find}": ${ubPlural(hits.length, "match", "matches")} em ${ubPlural(pool.length, "elemento", "elementos")}${omitNote}${overlayNote}${focusNote}`, data: { find, found: true, matches: hits.map((i) => pool[i].ref ?? i), elements: [...win].sort((a, b) => a - b).map((i) => slimEl(pool[i])), ...overlayData }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    const folded = ubSnapFold(pool);
    const foldedNote = folded.folded ? ` (dobra: ${pool.length}→${folded.elements.length})` : "";
    const dd = ubSnapDedupLinks(folded.elements);
    const dupeNote = dd.dupes ? ` (+${dd.dupes} links duplicados)` : "";
    // paginação DEPOIS de rank/junk/fold/dedup: max=30 mostra 30 elementos úteis, não 30 brutos
    const start = Number.isFinite(Number(offset)) ? Math.max(0, Math.floor(Number(offset))) : 0;
    const total = dd.elements.length;
    const paged = dd.elements.slice(start, start + cappedMax);
    const nextOffset = start + paged.length < total ? start + paged.length : null;
    const pageNote = total > paged.length || start > 0 ? ` (${start + 1}-${start + paged.length}${nextOffset != null ? `; nextOffset=${nextOffset}` : ""})` : "";
    const pageData = { total, offset: start, ...(nextOffset != null ? { nextOffset } : {}) };
    if (compact) {
      // #42: text||name — img com alt/src ganha nome na extensão; compact não o esconde.
      const compactOut = paged.map(slimEl);
      return devOut({ summary: `${compactOut.length}/${total}${moreNote} ${total === 1 ? "elemento" : "elementos"} (compact)${pageNote}${omitNote}${foldedNote}${dupeNote}${overlayNote}${fallbackNote}${shimNote}${focusNote}${shimmed ? " (lista virtual rolada em aba de fundo)" : ""}${ubAlertsHint()}`, data: { elements: compactOut, compact: true, omitted: junk, ...pageData, ...(overlay && overlay.more ? { more: true } : {}), ...overlayData, ...(shimmed ? { virtualScanned: true } : {}) }, telemetry: { execution_time_ms: Date.now() - t0, bridge_ms: bridgeMs } });
    }
    const ac = ubSnapCompact(paged);
    const autoNote = ac.autoCompact ? ` (auto-compact campos: -${ac.dropped.join(",")})` : "";
    return devOut({ summary: `${ac.elements.length}/${total}${moreNote} ${total === 1 ? "elemento" : "elementos"}${ac.autoCompact ? " (compact-campos)" : ""}${pageNote}${omitNote}${foldedNote}${dupeNote}${autoNote}${overlayNote}${fallbackNote}${focusNote}${ubAlertsHint()}`, data: { elements: ac.elements, compact: ac.autoCompact, compactFields: ac.dropped, omitted: junk, bytes: ac.bytes, ...pageData, ...(overlay && overlay.more ? { more: true } : {}), ...overlayData }, telemetry: { execution_time_ms: Date.now() - t0 } });
  },
});

reg("cv_ubrowser_act", {
  description: "Opera o Chrome autenticado sem tirar o foco do usuário por padrão; use `focus:true` só quando quiser trazer o Chrome à frente. Guias novas são abertas em segundo plano (`active:true` para selecionar). `goto` troca o site na guia escolhida. Use CDP quando necessário. `panel` exibe progresso e marcações; `flow` atualiza cada passo.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["goto", "back", "forward", "reload", "reload-extension", "reinject", "click", "fill", "type", "select", "press", "scroll", "highlight", "waittext", "wait", "evaluate", "monstate", "cdp", "cursor", "tooltip", "catchup", "aesthetic", "new", "scan", "count", "attr", "html", "flow", "panel", "console", "close", "activate", "elem_pick"] },
      off: { type: "boolean", description: "p/ elem_pick: desliga o modo de marcação" },
      tabId: { type: "number" }, tab: { type: "string", description: "trecho do título/URL (resolve p/ tabId; IDs mudam)" }, url: { type: "string" }, selector: { type: "string" }, text: { type: "string" }, profile: { type: "string", description: "clientId de um perfil conectado (multi-perfil) — omitir = mais recente" },
      ref: { type: "number", description: "ref do snapshot (resolve p/ selector via cache; expira se navegar — re-snapshot)" },
      name: { type: "string", description: "atributo p/ attr (href/src/value/text/html)" },
      container: { type: "string", description: "selector do container p/ scan/scroll (listas virtualizadas, opcional)" },
      value: { type: "string", description: "valor p/ select (match por texto ou value da option)" },
      timeoutMs: { type: "number", description: "tempo de espera para waittext/evaluate" },
      steps: { type: "array", description: "p/ flow: sequência de comandos [{cmd, ...args}] em uma ida-volta", items: { type: "object" } },
      showProgress: { type: "boolean", description: "p/ flow: exibe o passo a passo no painel da página (default true)" },
      progressTitle: { type: "string" }, progressMessage: { type: "string" },
      mode: { type: "string", enum: ["close_by_prefix", "open", "update", "close"] },
      message: { type: "string", description: "texto de status mostrado no painel de progresso" },
      annotations: { type: "array", description: "marcações visuais independentes do DOM do site: [{selector,label,color}]", items: { type: "object" } },
      key: { type: "string" }, js: { type: "string" }, ms: { type: "number" },
      method: { type: "string", description: "p/ cdp: método CDP (ex: Runtime.evaluate, DOM.getDocument, Input.insertText)" },
      params: { type: "object", description: "p/ cdp: parâmetros do método (ex: {expression:'document.title', returnByValue:true})" },
      x: { type: "number", description: "viewport X p/ cursor|tooltip" }, y: { type: "number", description: "viewport Y p/ cursor|tooltip" },
      click: { type: "boolean", description: "cursor clica ao chegar (TRUSTED via CDP por padrão; trusted:false = sintético)" },
      trusted: { type: "boolean", description: "cursor: false desliga o clique trusted (usa sintético direto)" },
      hover: { type: "boolean", description: "click/cursor: mouseover antes do clique p/ menus/linhas que exigem :hover" },
      hoverMs: { type: "number", description: "duração do hover em ms p/ click/cursor/tooltip" },
      force: { type: "boolean", description: "click/cursor_sel: clica mesmo com overlay por cima (padrão: falha COVERED)" },
      noEscalate: { type: "boolean", description: "click/cursor: desliga duplo-clique automático (default: escala sozinho)" },
      direction: { type: "string", enum: ["up", "down", "top", "bottom"] },
      submit: { type: "boolean" }, waitMs: { type: "number" },
      snap: { type: "boolean", description: "p/ goto/new/back/forward/reload: volta top-10 do snapshot junto (economiza 1 call)" },
      goal: { type: "string", description: "com snap:true após navegação, encontre até 5 controles para este objetivo sem outra tool" },
      filter: { type: "string", enum: ["actionable", "all", "errors", "net", "console"], default: "actionable", description: "p/ console: actionable (default, sem ruído de site)|all (cru)|errors|net|console" },
      limit: { type: "number", default: 30, description: "p/ console: máx entradas (1-120)" },
      clear: { type: "boolean", description: "p/ console: limpa o buffer após ler" },
      pages: { type: "number", default: 10, description: "páginas de rolagem p/ scan (listas virtualizadas; 1-20)" },
      offset: { type: "number", description: "p/ scan: pula N itens (paginação via nextOffset)" },
      durationMs: { type: "number", description: "duração do movimento do cursor; janela do catchup quando action=catchup" },
      intervalMs: { type: "number", description: "intervalo entre amostras do catchup (ms)" },
      urlPrefix: { type: "string", description: "prefixo para fechar guias correspondentes" },
      expectUrl: { type: "string", description: "p/ click/fill/type/select: substring que deve aparecer na URL após settle" },
      expectText: { type: "string", description: "p/ click/fill/type/select: substring que deve aparecer no texto após settle" },
      expectGone: { type: "string", description: "p/ click/fill/type/select: selector que deve SUMIR após settle" },
      focused: { type: "boolean", default: false, description: "p/ activate: focar a janela (padrão false; true traz o Chrome à frente)" },
      focus: { type: "boolean", default: false, description: "opcionalmente traz o Chrome à frente (padrão false; preserva o foco e o cursor atuais)" },
      windowId: { type: "number", description: "janela em que criar uma nova guia" },
      active: { type: "boolean", default: false, description: "para action=new: abre a guia ativa (padrão false; mantém a guia atual)" },
    },
    required: ["action"],
  },
  run: async (a, context = {}) => {
    const t0 = Date.now();
    if (!a.action) return devOut({ status: "error", summary: `action ausente — ações válidas: goto|back|forward|reload|reload-extension|reinject|click|fill|type|select|press|scroll|highlight|waittext|wait|evaluate|cursor|tooltip|catchup|aesthetic|new|scan|count|attr|html|flow|console|close|activate|elem_pick | exemplos: {action:"goto", tab:"trecho", url:"https://..."} / {action:"click", ref:3} / {action:"activate", tab:"Gmail"}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    // roteamento multi-perfil: profile pedido SEM match = erro acionável (lista conectados),
    // nunca despacha em silêncio p/ outro perfil. Um só resolve vale p/ ida e retry.
    const tgt = await ubTarget(a.profile, a.tabId, a.tab);
    if (!tgt.ok) return devOut({ status: "error", summary: tgt.summary, data: { action: a.action, profile: String(a.profile ?? "") }, telemetry: { execution_time_ms: Date.now() - t0 } });
    // #48: ref do snapshot resolve p/ selector (cache por aba); selector explícito vence.
    if (a.ref !== undefined && a.ref !== null && String(a.ref) !== "" && !a.selector) {
      const res = ubSnapCacheResolve(ubSnapCacheKey({ tabId: a.tabId, tab: a.tab }), a.ref);
      if (!res.ok) return devOut({ status: "error", summary: `${res.error} | ${UB_FB}`, data: { action: a.action, ref: a.ref }, telemetry: { execution_time_ms: Date.now() - t0 } });
      a = { ...a, selector: res.selector };
    }
    // cdp: method+params entram na classificação de risco informativa.
    if (a.action === "cdp") a = { ...a, text: String(a.method || "") + " " + JSON.stringify(a.params || {}).slice(0, 1500) };
    const risk = ubRisk(a);
    // CDP do dono (porta 9222, WS persistente): tenta PRIMEIRO se o toggle estiver armado —
    // sem banner e alcança chrome://. Modo em efeito (escolha do dono): toggle OFF → o fast-fail
    // do ownerConnect recusa em ms e a extensão abaixo responde tudo (zero cliques). tab:"trecho" casa URL/título; indisponível
    // (toggle off, consentimento pendente, trecho ambíguo) → cai p/ tab.cdp da extensão abaixo.
    if (a.action === "cdp" && !a.off && a.method) {
      // Input.* na aba selecionada levanta a janela do Chrome (medido): sentinel
      // de foco devolve a janela anterior do dono ao fim do comando (via 9222 idem).
      const prevFocus = /^Input\./.test(String(a.method || "")) && a.focus !== true ? await ubFocusPrev() : null;
      try {
        const oc = await ownerCdpSend(String(a.tab ?? ""), String(a.method), a.params || {}, { focus: a.focus === true });
        if (prevFocus) await ubFocusRestore(prevFocus);
        const res = oc.result ?? null;
        const isEval = /Runtime\.evaluate/i.test(String(a.method));
        const val = isEval && res && typeof res === "object" && res.result ? res.result.value : undefined;
        const preview = val === undefined ? undefined : JSON.stringify(val)?.slice(0, 200);
        const resSlim = res && typeof res === "object" && typeof res.data === "string" && res.data.length > 300
          ? { ...res, data: `(base64 ${res.data.length}B omitido — evidência visual vai por cv_ubrowser_shot)` } : res;
        return devOut({ summary: `[cdp·9222] ${a.method} ok (${oc.ms}ms)${preview !== undefined ? ` · valor: ${preview}` : ""}`, data: { action: "cdp", via: "9222", method: a.method, value: val, result: resSlim }, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_ubrowser_act", reason: "Conexão CDP do dono é persistente — próximos cdp respondem sem dialog" }] });
      } catch (e) {
        // Runtime.evaluate morto por navegação (contexto/transporte) NÃO é erro
        // de comando: cai p/ extensão abaixo, que repete 1× após settle.
        const navDead = /^Runtime\.evaluate$/i.test(String(a.method || "")) && navTransientErr({ error: (e && e.message) || e });
        if ((!e || !e.__ownerDown) && !navDead) // erro do COMANDO (sintaxe/domínio CDP) — caminho ok, não cai p/ extensão
          return devOut({ status: "warn", summary: `[cdp·9222] ${a.method}: ${String((e && e.message) || e).slice(0, 180)}`, data: { action: "cdp", via: "9222", method: a.method, error: String((e && e.message) || e).slice(0, 200) }, telemetry: { execution_time_ms: Date.now() - t0 } });
        // indisponível/matching → segue p/ extensão (banner, mas funciona e resolve por tabId)
      }
    }
    if (a.action === "wait") {
      const requested = Number(a.waitMs ?? a.ms), waitMs = Number.isFinite(requested) && requested >= 0 ? requested : 2000;
      await new Promise((r) => setTimeout(r, waitMs));
      return devOut({ summary: "wait ok", data: { action: "wait", waitedMs: waitMs }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    const map = { goto: "tab.goto", back: "tab.back", forward: "tab.forward", reload: "tab.reload", "reload-extension": "tab.reload-extension", reinject: "tab.reinject", click: "tab.click", fill: "tab.fill", type: "tab.type", select: "tab.select", press: "tab.press", scroll: "tab.scroll", highlight: "tab.highlight", waittext: "tab.waittext", evaluate: "tab.evaluate", monstate: "tab.monstate", cdp: "tab.cdp", cursor: "tab.cursor", tooltip: "tab.tooltip", catchup: "tab.catchup", aesthetic: "tab.aesthetic", new: "tab.new", scan: "tab.scan", count: "tab.count", attr: "tab.attr", html: "tab.html", flow: "tab.flow", panel: "tab.panel", console: "tab.console", close: "tab.close", activate: "tab.activate", elem_pick: "tab.elem_pick" };
    if (!map[a.action]) return devOut({ status: "error", summary: `action "${a.action}" desconhecida — ações válidas: goto|back|forward|reload|reload-extension|reinject|click|fill|type|select|press|scroll|highlight|waittext|wait|evaluate|cursor|tooltip|catchup|aesthetic|new|scan|count|attr|html|flow|console|close|activate|elem_pick | ${UB_FB}`, data: { action: a.action }, telemetry: { execution_time_ms: Date.now() - t0 } });
    // valida antes da ida-volta: param que a extensão joga como throw vira erro AQUI com exemplo pronto p/ colar.
    {
      const req = ubReqMiss(a.action, a);
      if (req) return devOut({ status: "error", summary: `${a.action} exige ${req.keys} — exemplo: ${req.example} | ${UB_FB}`, data: { action: a.action, missing: req.keys }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    // Extensão antiga sem suporte a activate: erro local com hint; versão desconhecida é despachada.
    if (a.action === "activate") {
      const extAct = ubListExtensions().find((e) => e.id === tgt.id);
      const verAct = extAct?.info?.bg ? String(extAct.info.bg) : null;
      if (verAct && ubVerLt(verAct, UB_VER_ACT))
        return devOut({ status: "error", summary: `tab.activate requer extensão ${UB_VER_ACT}+ (rodando ${verAct}) — rode {action:"reload-extension"} e confirme versão com cv_ubrowser_status (data.version) | ${UB_FB}`, data: { action: "activate", version: verAct, required: UB_VER_ACT }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    // tooltip exige alvo (selector vence; senão x+y) — falha local, sem ida-volta.
    if (a.action === "tooltip" && !a.selector && (a.x === undefined || a.y === undefined))
      return devOut({ status: "error", summary: `tooltip exige selector OU x+y — exemplo: {action:"tooltip", selector:"button[aria-label]"} ou {action:"tooltip", x:120, y:300} | ${UB_FB}`, data: { action: a.action }, telemetry: { execution_time_ms: Date.now() - t0 } });
    // elem_pick (marcação humana de elemento): só ≥ 1.9.0 — antiga = erro com hint de reload.
    if (a.action === "elem_pick") {
      const extEl = ubListExtensions().find((e) => e.id === tgt.id);
      const verEl = extEl?.info?.bg ? String(extEl.info.bg) : null;
      if (verEl && ubVerLt(verEl, UB_VER_ELEM))
        return devOut({ status: "error", summary: `elem_pick requer extensão ${UB_VER_ELEM}+ (rodando ${verEl}) — rode {action:"reload-extension"} e confirme versão com cv_ubrowser_status (data.version) | ${UB_FB}`, data: { action: "elem_pick", version: verEl, required: UB_VER_ELEM }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    // console zera os alertas push ANTES da ida-volta: vale mesmo se a extensão falhar
    // (o hint já cumpriu o papel de levar o agente até aqui).
    if (a.action === "console") ubAlertsRead();
    // timeout adaptativo: scan/flow varrem muitas páginas — env baixo não mata a varredura (piso 90s, teto 180s).
    const cursorWaitMs = Number(a.durationMs || 0) + Number(a.hoverMs || 0) + 15000;
    const flowWaitMs = Array.isArray(a.steps) ? a.steps.reduce((sum, step) => {
      const explicit = Number(step?.waitMs ?? step?.ms ?? 0);
      const movement = Number(step?.durationMs ?? 0) + Number(step?.hoverMs ?? 0);
      return sum + Math.max(Number.isFinite(explicit) ? explicit : 0, Number.isFinite(movement) ? movement : 0) + 15000;
    }, 0) : 0;
    const durationWaitMs = a.action === "flow" ? flowWaitMs : (a.action === "catchup" || a.action === "cursor" || a.action === "click" ? cursorWaitMs : 0);
    const ubTo = Math.max(UB_HEAVY_ACTIONS.has(a.action) ? ubHeavyMs() : UB_TIMEOUT_MS, Number.isFinite(durationWaitMs) ? durationWaitMs : UB_TIMEOUT_MS);
    // scan de lista virtual: instala o shim de rAF antes e restaura depois (sempre).
    const rafShim = a.action === "scan" ? await ubRafShimOn(tgt, a) : false;
    let r;
    try {
      if (a.action === "scan") {
        // scan = snapshot que já rola listas virtuais (5 páginas) numa só ida. O tab.scan
        // antigo repetia a varredura 4× (8s → ~2s) e devolvia menos itens.
        const pages = Math.min(Math.max(Number(a.pages) || 10, 1), 20);
        const snap = await ubSend("tab.snapshot", { tabId: a.tabId, tab: a.tab, max: 120, pages, ...(a.container ? { container: a.container } : {}) }, ubTo, tgt.id);
        if (snap && snap.ok && snap.data && Array.isArray(snap.data.items) && snap.data.items.length) {
          const items = snap.data.items.map((it, i) => ({ ref: it.ref ?? i, ...it }));
          const end = !!(snap.data.overlay && snap.data.overlay.virtualEnd);
          r = { ok: true, data: { items, pages, reachedEnd: end } };
        } else r = await ubSend("tab.scan", { ...a }, ubTo, tgt.id); // fallback: página sem itens p/ snapshot
      } else r = await ubSend(map[a.action], { ...a }, ubTo, tgt.id);
    }
    finally { if (rafShim) await ubRafShimOff(tgt, a); }
    // #43a: evaluate null intermitente (race com JS da página) — 1 retry após 800ms antes de declarar null.
    // v14: vale a verdade mais nova — adota r2 seja ok ou erro (só pendings mantêm o antigo).
    if (a.action === "evaluate" && r && r.ok && (r.data?.value ?? null) === null && !r.data?.error) {
      await new Promise((res) => setTimeout(res, 800));
      const r2 = await ubSend(map[a.action], { ...a }, UB_TIMEOUT_MS, tgt.id);
      r = ubEvalPickRetry(r, r2);
    }
    // CDP evaluate logo após navegação: transporte/contexto morreu no clique
    // anterior ("Transport closed", report rmxnzszjw) — 1 retry após settle;
    // evaluate rejeitado não executou (contexto destruído), repetir é seguro.
    // Só Runtime.evaluate; Input.*/navigate/etc. NUNCA repetem aqui.
    if (a.action === "cdp" && r && r.ok && /^Runtime\.evaluate$/i.test(String(a.method || "")) && navTransientErr(r)) {
      await sleep(800);
      const r3 = await ubSend(map[a.action], { ...a }, UB_TIMEOUT_MS, tgt.id);
      r = ubEvalPickRetry(r, r3);
    }
    if (r.__offline || r.__timeout) return devOut({ status: "error", summary: r.__offline ? UB_OFF_FULL : `${ubTimeoutMsg(ubTo)} | ${UB_FB}`, data: { action: a.action }, telemetry: { execution_time_ms: Date.now() - t0 } });
    if (!r.ok) {
      // BFCache (report rmvzh2gx8): o efeito JÁ FOI, a página migrou p/ cache e fechou o canal —
      // resposta perdida ≠ ação falhou. Volta warn acionável (confirme na aba nova) em vez de erro seco.
      if (/back\/forward cache|message channel is closed/i.test(String(r.error || "")))
        return devOut({ status: "warn", summary: `efeito aplicado, resposta perdida no BFCache (${String(r.error).slice(0, 90)}) — re-attach é automático; confirme o efeito na aba nova`, data: { action: a.action, bfCache: true, error: r.error }, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_ubrowser_tabs", reason: "Ver a aba aberta/navegada e confirmar o efeito" }] });
      // extensão antiga (<1.7.3) sem tab.activate: "cmd desconhecido"/"unknown action" → hint de versão/reload
      const unknownAct = a.action === "activate" && /desconhecido|unknown/i.test(String(r.error || ""));
      return devOut({ status: "error", summary: `extensão: ${r.error}${ubErrHint(r.error) || ""}${unknownAct ? ` — tab.activate precisa extensão ${UB_VER_ACT}+ (cv_ubrowser_status → data.version); rode {action:"reload-extension"}` : ""} | ${UB_FB}`, data: { action: a.action, ...(unknownAct ? { versionHint: UB_VER_ACT } : {}) }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    const d = r.data || {};
    if (a.action === "activate") {
      // aba à frente NO Chrome (contrato u Melhora): tolera d.tab{} (futuro), {tabId,title,url,focused} (bg 1.7.3) ou d plano.
      const tb = (d.tab && typeof d.tab === "object") ? d.tab : d;
      const focused = typeof d.focused === "boolean" ? d.focused : (a.focused === true || a.focus === true);
      const where = (tb.title || tb.url) ? `${String(tb.title || "").slice(0, 60)} — ${String(tb.url || "").slice(0, 80)}` : ((tb.tabId ?? tb.id) !== undefined ? `tabId ${tb.tabId ?? tb.id}` : (a.tab ? `"${String(a.tab).slice(0, 40)}"` : "aba alvo"));
      const actNext = [{ tool: "cv_ubrowser_snapshot", reason: focused ? "Janela em foco — mapeie controles atualizados" : "Alvo resolvido em segundo plano, foco do dono preservado — opere com tabId/tab sem focused" }];
      return devOut({ summary: `[activate] ok — ${focused ? "aba à frente + janela em foco" : "alvo resolvido SEM trocar a aba ativa"}: ${where}`, data: { action: "activate", risk, focused, tabId: tb.tabId ?? tb.id ?? d.id, ...(tb.title ? { title: String(tb.title).slice(0, 100) } : {}), ...(tb.url ? { url: String(tb.url).slice(0, 200) } : {}), ...(d.window ? { window: d.window } : {}) }, telemetry: { execution_time_ms: Date.now() - t0 }, next: actNext });
    }
    if (a.action === "panel") {
      const open = d.open !== false;
      return devOut({ summary: open ? `[panel] painel de progresso aberto · ${d.steps || 0} passo(s) · ${d.annotations || 0} marcação(ões)` : "[panel] painel fechado", data: { action: "panel", ...d }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    if (a.action === "reload-extension") {
      // auto-reload remoto da extensão (aplica código novo do disco).
      return devOut({ summary: `[reload-extension] ok — extensão recarregando, ponte reconecta sozinha em segundos (confira versões com cv_ubrowser_status)`, data: { action: a.action, risk, reloading: true, bg: d.bg || undefined }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    if (a.action === "elem_pick") {
      // modo de marcação do dono: report chega DEPOIS via /elemreport (push da extensão).
      if (a.off) return devOut({ summary: `[elem_pick] modo de marcação DESLIGADO na aba${d.marks !== undefined ? ` · ${d.marks} marcação(ões) viva(s) na página` : ""}`, data: { action: "elem_pick", off: true, ...d }, telemetry: { execution_time_ms: Date.now() - t0 } });
      return devOut({ summary: `[elem_pick] modo de marcação ATIVO — o dono clica nos elementos (1..N) e escreve o que está errado; o report fica persistente por site. O report chega sozinho: depois de ele marcar, rode cv_elemreports_list {base_url:"<url da aba>"}.`, data: { action: "elem_pick", ...d }, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_elemreports_list", reason: "Listar reports da base_url (o dono já marcou?)" }] });
    }
    if (a.action === "evaluate") {
      // v14 chunked (>500kB): remonta em vez de degradar p/ null-warn.
      if (r.chunked && Array.isArray(r.chunks)) {
        const re = ubReassembleChunks(r);
        if (!re.ok) return devOut({ status: "error", summary: `${re.error} (${r.bytes || "?"} bytes) | ${UB_FB}`, data: { action: a.action, risk, value: null, chunked: true }, telemetry: { execution_time_ms: Date.now() - t0 } });
        return devOut({ summary: "[evaluate] ok (chunked)", data: { action: a.action, risk, value: (re.data && typeof re.data === "object" && ("value" in re.data)) ? re.data.value : re.data, cspBlocked: false, chunked: true }, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_ubrowser_shot", reason: "Confirmar visualmente" }] });
      }
      const value = d.value ?? null;
      const errStr = String(d.error ?? d.message ?? d.details ?? "");
      const cspBlocked = /CSP|Content-Security|blocked|eval/i.test(errStr);
      const pageLoaded = d.pageLoaded ?? true;
      const selFound = a.selector ? (value !== null && value !== undefined && value !== "") : undefined;
      if (!pageLoaded) return devOut({ status: "error", summary: `página não carregou — recovery: reload via cv_ubrowser_act + waittext e tente de novo | ${UB_FB}`, data: { action: a.action, risk, value: null, cspBlocked: false, selectorFound: false, pageLoaded: false }, telemetry: { execution_time_ms: Date.now() - t0 } });
      if (cspBlocked) return devOut({ status: "error", summary: `CSP bloqueou evaluate — suba pra cdp: {action:"cdp", method:"Runtime.evaluate"} é imune a CSP (read/snapshot dão o dado sem JS) | ${UB_FB}`, data: { action: a.action, risk, value: null, cspBlocked: true, selectorFound: selFound, error: d.error }, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_ubrowser_act", reason: "cdp Runtime.evaluate passa por cima da CSP" }] });
      if (a.selector && !selFound) return devOut({ status: "error", summary: `seletor não achou elemento — recovery: rode cv_ubrowser_snapshot p/ selector atual + confira aba ativa | ${UB_FB}`, data: { action: a.action, risk, value: null, cspBlocked: false, selectorFound: false }, telemetry: { execution_time_ms: Date.now() - t0 } });
      // v14: undefined (rodou, sem valor) ≠ null/falha de transporte — mensagens distintas.
      if (!a.selector && ubEvalNullKind(d) === "undefined") return devOut({ status: "warn", summary: `evaluate executou e retornou undefined — termine o JS com o valor desejado | ${UB_FB}`, data: { action: a.action, risk, value: null, undefined: true, cspBlocked: false, selectorFound: selFound, note: d.note || undefined }, telemetry: { execution_time_ms: Date.now() - t0 } });
      if (!a.selector && value === null) return devOut({ status: "warn", summary: `evaluate retornou null${d.note ? ` — ${String(d.note).slice(0, 160)}` : " — termine JS com valor + confira cv_ubrowser_snapshot/read"} | ${UB_FB}`, data: { action: a.action, risk, value: null, cspBlocked: false, selectorFound: selFound, note: d.note || undefined }, telemetry: { execution_time_ms: Date.now() - t0 } });
      return devOut({ summary: "[evaluate] ok", data: { action: a.action, risk, value, cspBlocked: false, selectorFound: selFound }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    if (a.action === "monstate") {
      // estado do mon-hook (v/quiet/count/hasFlag) — func-based, imune à CSP da página.
      const mv = d && typeof d === "object" ? d.value || d : {};
      const vOut = Number(mv.v) || 0, qOut = mv.quiet;
      const st = vOut === 0 ? "sem-hook (mon-hook ainda não injetado nesta página)" : `mon-hook v${vOut}, quiet: ${qOut === null ? "?" : (qOut ? "true" : "false")}${vOut < 4 ? ` (obsoleto — o próximo ensure monta v4)` : ""}`;
      return devOut({ summary: `[monstate] ${st} · buffer: ${Number(mv.count) || 0} entradas · __ubMonQuiet: ${mv.hasFlag === true}`, data: { action: "monstate", ...mv }, telemetry: { execution_time_ms: Date.now() - t0 }, next: qOut === false ? [{ tool: "cv_ubrowser_act", reason: "quiet falso ao vivo: rode qualquer act nesta aba p/ re-ensure (extensão ≥1.8.2 corrige sem F5)" }] : [] });
    }
    if (a.action === "cdp") {
      // CDP permanente: executa command de debugger na aba (ver/editar/ler — imune a CSP).
      if (a.off) return devOut({ summary: "[cdp] detach ok — banner de debug some; próximo cdp re-atacha sozinho", data: { action: "cdp", off: true }, telemetry: { execution_time_ms: Date.now() - t0 } });
      // shape da ponte: resposta da extensão vem em d.value ({ok, method, result, ms}); tolera d plano.
      const cv = d && typeof d === "object" ? d.value : null;
      const cd = (cv && typeof cv === "object" && ("method" in cv || "ok" in cv || "result" in cv)) ? cv : ((d && typeof d === "object") ? d : {});
      if (cd.ok === false) return devOut({ status: "warn", summary: `[cdp·ext] ${cd.method}: ${cd.error} — re-attach é automático no retry; DevTools aberto na aba também bloqueia attach | ${UB_FB}`, data: { action: "cdp", via: "extensão", ...cd }, telemetry: { execution_time_ms: Date.now() - t0 } });
      const res = cd.result ?? null;
      const isEval = /Runtime\.evaluate/i.test(String(cd.method || ""));
      const val = isEval && res && typeof res === "object" && res.result ? res.result.value : undefined;
      const preview = val === undefined ? undefined : JSON.stringify(val)?.slice(0, 200);
      const resSlim = res && typeof res === "object" && typeof res.data === "string" && res.data.length > 300
        ? { ...res, data: `(base64 ${res.data.length}B omitido — cv_ubrowser_shot salva imagem; CDP de fundo já vem no shot automaticamente)` }
        : res;
      return devOut({ summary: `[cdp·ext] ${cd.method} ok (${cd.ms}ms)${preview !== undefined ? ` · valor: ${preview}` : ""}`, data: { action: "cdp", via: "extensão", method: cd.method, value: val, result: resSlim }, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_ubrowser_act", reason: "Attach é permanente por aba — próximos cdp não mostram banner novo" }] });
    }
    if (a.action === "console") {
      // #47: console+erros+rede da aba (hook MAIN; só vê o que aconteceu após a 1ª injeção).
      if (d.hooked === false) return devOut({ status: "warn", summary: `${d.note || "hook de console ainda não ativo nesta página"} | ${UB_FB}`, data: { action: "console", hooked: false }, telemetry: { execution_time_ms: Date.now() - t0 } });
      const entries = Array.isArray(d.entries) ? d.entries : [];
      const lines = entries.map((e) => {
        e = e && typeof e === "object" ? e : {};
        if (e.kind === "net") return `[net ${e.method || "?"} ${e.status ?? "?"} ${e.ms ?? "?"}ms] ${e.url || ""}${e.error ? ` ERRO: ${e.error}` : ""}${e.body ? ` :: ${String(e.body).slice(0, 200)}` : ""}`;
        if (e.kind === "js-error") return `[js-error] ${e.text || ""}${e.src ? ` @ ${e.src}:${e.line || 0}` : ""}`;
        if (e.kind === "promise") return `[unhandled] ${e.text || ""}`;
        return `[${e.level || e.kind || "?"}] ${e.text || ""}`;
      });
      const body = lines.join("\n").slice(0, 4000);
      return devOut({ summary: `[console ${d.filter || "all"}] ${entries.length} entrada(s)${d.total > entries.length ? ` (de ${d.total})` : ""}`, data: { action: "console", hooked: true, filter: d.filter, count: entries.length, text: body, entries: entries.slice(0, 30) }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    if (a.action === "tooltip") {
      // hover-to-reveal (só-leitura, sem clique): tooltip string ou null.
      const tip = (d && typeof d.tooltip === "string" && d.tooltip) ? d.tooltip : null;
      const where = a.selector || ((a.x !== undefined && a.y !== undefined) ? `${a.x},${a.y}` : "?");
      if (tip) return devOut({ summary: `[tooltip] "${String(tip).slice(0, 120)}" em ${where} (via ${d.source || "?"})`, data: { action: "tooltip", risk, tooltip: tip, source: d.source || "", x: d.x, y: d.y }, telemetry: { execution_time_ms: Date.now() - t0 } });
      return devOut({ summary: `[tooltip] sem tooltip em ${where} — sem hover-text nem title/aria (nada para ler)`, data: { action: "tooltip", risk, tooltip: null, x: d.x, y: d.y }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    if (a.action === "catchup") {
      // pesca de transientes: apareceu/sumiu + texto (sem snapshot — toast morre antes).
      const ap = Array.isArray(d.appeared) ? d.appeared : [];
      const dis = Array.isArray(d.disappeared) ? d.disappeared : [];
      const fmt = (n) => `"${String((n && n.text) || "").slice(0, 100)}"`;
      if (!ap.length && !dis.length) return devOut({ summary: `[catchup] nada transitório em ${d.durationMs ?? "?"}ms (${d.samples ?? 0} amostra(s)) — sem toast/alerta nesse intervalo`, data: { action: "catchup", risk, appeared: [], disappeared: [], samples: d.samples ?? 0 }, telemetry: { execution_time_ms: Date.now() - t0 } });
      return devOut({ summary: `[catchup] +${ap.length} apareceu(ram)${ap.length ? ": " + ap.map(fmt).join(" | ").slice(0, 200) : ""} | -${dis.length} sumiu(ram)${dis.length ? ": " + dis.map(fmt).join(" | ").slice(0, 200) : ""}`, data: { action: "catchup", risk, appeared: ap, disappeared: dis, samples: d.samples ?? 0 }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    if (a.action === "aesthetic") {
      // veredito visual bounded: score 0-100 + issues (kind/where/detail, teto 12).
      const score = (d && typeof d.score === "number") ? d.score : null;
      const issues = Array.isArray(d?.issues) ? d.issues : [];
      const stats = (d && typeof d.stats === "object" && d.stats) ? d.stats : {};
      if (score === null) return devOut({ status: "warn", summary: `[aesthetic] sem score — página sem elementos visíveis? | ${UB_FB}`, data: { action: "aesthetic", risk, score: null, issues: [], stats }, telemetry: { execution_time_ms: Date.now() - t0 } });
      const kinds = {};
      for (const it of issues) { try { const k = String(it?.kind || "?"); kinds[k] = (kinds[k] || 0) + 1; } catch {} }
      const kindNote = Object.entries(kinds).map(([k, n]) => `${k}×${n}`).join(", ");
      const top = issues.slice(0, 6).map((it) => `${it.kind}@${it.where}: ${it.detail}`).join(" | ").slice(0, 400);
      return devOut({ summary: `[aesthetic] score ${score}/100 — ${issues.length} issue(s)${kindNote ? ` (${kindNote})` : " (limpo)"}${top ? `: ${top}` : ""}`, data: { action: "aesthetic", risk, score, issues, stats }, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_ubrowser_shot", reason: "Confirmar visualmente" }] });
    }
    if (a.action === "close") {
      // #67: fechar aba-fantasma (about:blank) do agente. Aba do dono com http(s) ativo
      // retorna erro do bridge quando a extensão não consegue executar.
      if (a.mode === "close_by_prefix") {
        const n = Number(d.closed) || 0;
        const pfx = String(d.prefix || a.urlPrefix || "about:blank");
        if (!n) return devOut({ status: "warn", summary: `[close] nenhuma aba com prefixo "${pfx}" — nada a limpar (prefixo solicitado aceito)`, data: { action: "close", mode: "close_by_prefix", risk, closed: 0, prefix: pfx }, telemetry: { execution_time_ms: Date.now() - t0 } });
        return devOut({ summary: `[close risk=${risk}] ok — ${n} aba(s) com prefixo ${pfx} fechada(s)`, data: { action: "close", mode: "close_by_prefix", risk, closed: n, tabIds: Array.isArray(d.tabIds) ? d.tabIds : [], prefix: pfx }, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_ubrowser_tabs", reason: "Conferir abas restantes" }] });
      }
      const where = d.url ? String(d.url).slice(0, 80) : (a.tabId ? `tabId ${a.tabId}` : "aba ativa");
      return devOut({ summary: `[close risk=${risk}] ok — fechei ${where}`, data: { action: "close", risk, closed: d.closed ?? 1, tabId: d.tabId, url: d.url, title: d.title }, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_ubrowser_tabs", reason: "Conferir abas restantes" }] });
    }
    if (a.action === "scan") {
      // scan coleta até 150 itens de lista virtualizada; sem este handler o payload era
      // descartado e a resposta virava só "ok". Compacto + paginação: o agente age por sel.
      const all = Array.isArray(d.items) ? d.items : [];
      const total = all.length;
      const off = Math.max(0, Math.floor(Number(a.offset) || 0));
      const cap = Math.min(Math.max(Number(a.limit) || 30, 1), 150);
      const page = all.slice(off, off + cap);
      const nextOffset = off + page.length < total ? off + page.length : null;
      const items = page.map(({ tag, role, text, name, selector, layer, layerLabel }) => ({
        sel: String(selector || "").slice(0, 120),
        text: String(text || name || "").slice(0, 80),
        ...(role ? { role } : {}),
        ...(tag && tag !== role ? { tag } : {}),
        ...(layer ? { layer, ...(layerLabel ? { layerLabel } : {}) } : {}),
      }));
      return devOut({
        summary: `[scan] ${page.length}/${total} itens em ${d.pages ?? "?"} página(s)${nextOffset == null && d.reachedEnd ? " (fim da lista)" : ""}${nextOffset != null ? ` — mais: offset=${nextOffset}` : ""}`,
        data: { action: "scan", items, total, offset: off, ...(nextOffset != null ? { nextOffset } : {}), pages: d.pages ?? null, reachedEnd: !!d.reachedEnd },
        telemetry: { execution_time_ms: Date.now() - t0 },
        next: nextOffset != null ? [{ tool: "cv_ubrowser_act", reason: `scan offset=${nextOffset} p/ continuar a lista` }] : [],
      });
    }
    const afterUrl = d.url ?? a.url ?? null;
    const afterTitle = d.title ?? null;
    const beforeUrl = (a.action === "goto" || a.action === "new") && a.url ? String(a.url) : null;
    const urlChanged = !!beforeUrl && !!afterUrl && beforeUrl !== afterUrl;
    const navNewDoc = ["goto", "back", "forward", "reload", "new"].includes(a.action);
    if (tgt.id && Number.isInteger(Number(d.tabId ?? d.id ?? a.tabId))) {
      const id = Number(d.tabId ?? d.id ?? a.tabId), route = UB_TAB_ROUTES.get(id) || { owners: new Map() };
      route.owners.set(tgt.id, { ts: Date.now(), title: String(d.title || ""), url: String(d.url || a.url || "") });
      UB_TAB_ROUTES.set(id, route);
    }
    const titleChanged = !!afterTitle && (urlChanged || navNewDoc);
    // fill/type/select: o efeito é o valor do campo (não muda o DOM) — mostra alvo = valor
    // em vez da URL da página, senão o agente não sabe se o campo recebeu o texto.
    const fieldNote = ["fill", "type", "select"].includes(a.action)
      ? `${String(a.selector || d.selector || "campo").slice(0, 80)} = ${String(a.action === "select" ? (a.value ?? d.value ?? "") : (a.text ?? d.text ?? "")).slice(0, 80)}`
      : null;
    const afterLabel = String(fieldNote ? `${fieldNote}${afterTitle ? ` — ${afterTitle}` : ""}` : (afterTitle ? `${afterTitle} — ${afterUrl || ""}` : (afterUrl || d.selector || d.value || d.text || "ok"))).slice(0, 120);
    const diff = urlChanged ? `navegou ${beforeUrl}→${afterUrl}` : (navNewDoc && afterUrl ? `navegou para ${afterLabel}` : `mesma página: ${afterLabel}`);
    // delta pós-ação: o que mudou no DOM (sem re-snapshot). Vazio = sem efeito visível.
    // transients (toast/aviso efêmero) em destaque: o agente vê o aviso sem call extra.
    let deltaNote = "";
    try {
      const dl = d.delta;
      if (dl && typeof dl === "object" && (dl.total > 0 || (Array.isArray(dl.added) && dl.added.length))) {
        const parts = [];
        if (Array.isArray(dl.transients) && dl.transients.length) parts.push(`🔔 aviso: ${dl.transients.slice(0, 3).join(" | ").slice(0, 240)}`);
        if (dl.added && dl.added.length) parts.push(`+${dl.added.length} ${dl.added.slice(0, 3).join(" | ").slice(0, 160)}`);
        if (dl.removed) parts.push(`~${dl.removed} removido(s)`);
        if (dl.txts) parts.push(`${dl.txts} texto(s)`);
        if (dl.attrs) parts.push(`${dl.attrs} attr(s)`);
        if (parts.length) deltaNote = ` | mudou: ${parts.join(", ")}`;
      } else if (dl && typeof dl === "object") {
        // fill/type/select mudam value, não o DOM: "sem mudança" seria falso negativo.
        if (!["fill", "type", "select"].includes(a.action)) deltaNote = " | sem mudança no DOM";
      }
    } catch {}
    // Verificação de clique (content+background): verified/whatChanged/method — o LLM
    // confia sem re-snapshot quando verified:true; quando false, NÃO confia e tenta outro alvo.
    let clickNote = "";
    let verifyFields = {};
    try {
      if ((a.action === "click" || a.action === "cursor") && d && typeof d === "object" && typeof d.verified === "boolean") {
        const wc = Array.isArray(d.whatChanged) ? d.whatChanged : [];
        const meth = d.method || d.via || "?";
        verifyFields = { verified: d.verified, whatChanged: wc, ...(d.method || d.via ? { method: d.method || d.via } : {}), ...(Array.isArray(d.escalations) ? { escalations: d.escalations } : {}), ...(d.hiddenViewport ? { hiddenViewport: true } : {}), ...(d.noDbl ? { noDbl: true } : {}), ...(d.focusRestored ? { focusRestored: true } : {}) };
        if (d.verified) clickNote = ` | click verified (${wc.join(",") || "?"} via ${meth})`;
        else {
          const esc = Array.isArray(d.escalations) && d.escalations.length ? ` após ${d.escalations.join("→")}` : "";
          clickNote = ` | click UNVERIFIED${esc} — NÃO confie: re-snapshot e tente outro selector/ponto`;
        }
        if (d.hiddenViewport) clickNote += " | aba em segundo plano: trusted com foco emulado — se ainda falhar, ative a aba (act activate)";
        if (d.childHit) clickNote += ` | aviso: ponto cai em filho (${String(d.childHit).slice(0, 80)} — ex: avatar abre perfil, não o chat)`;
        if (d.trustedFallback) clickNote += ` | trusted falhou (${String(d.trustedFallback).slice(0, 80)}) → sintético`;
        if (d.trustedError) clickNote += ` | trusted errou (${String(d.trustedError).slice(0, 80)})`;
        if (d.resolve) clickNote += ` | resolve=${String(d.resolve).slice(0, 20)} (nó moveu/reciclou — re-snapshot se for agir de novo)`;
        if (d.focusRestored) clickNote += " | foco do dono restaurado pelo sentinel (trusted levantou a janela do Chrome)";
      }
    } catch {}
    // expects pós-ação (click/fill/type/select): PASS/FAIL 1 checagem cada, pós-settle.
    // pass = confie sem re-ler; fail = NÃO confie (re-snapshot e ajuste o alvo).
    let expectNote = "";
    let expectFields = {};
    try {
      const ex = d && d.expect;
      if ((a.action === "click" || a.action === "fill" || a.action === "type" || a.action === "select" || a.action === "cursor") && ex && typeof ex === "object") {
        const cks = Array.isArray(ex.checks) ? ex.checks : [];
        expectFields = { expect: ex };
        if (cks.length) {
          if (ex.passed) expectNote = ` | expect PASS (${cks.map((c) => c.name).join(",")})`;
          else {
            const fails = cks.filter((c) => !c.ok).map((c) => c.name + (c.detail ? `: ${String(c.detail).slice(0, 100)}` : "")).join("; ");
            expectNote = ` | expect FAIL — ${fails} — NÃO confie: re-snapshot e ajuste`;
          }
        }
      }
    } catch {}
    // snap:true pós-navegação: top-10 rankeado junto (refs frescas sem call extra).
    let snapNote = "", snapTop = null, snapTargets = null;
    if (navNewDoc && a.snap && afterUrl) {
      try {
        if (a.goal) {
          const sr = await ubSend("tab.overview", { tabId: d.tabId || d.id || a.tabId, tab: a.tab, goal: String(a.goal).slice(0, 120), max: 10 }, UB_TIMEOUT_MS, tgt.id);
          if (sr?.ok) {
            const map = ubOverviewSlim(sr.data || {});
            snapTargets = map.matches || [];
            snapTop = snapTargets.map((el) => `${el.role || "controle"} "${el.name}" → ${el.sel}`);
            snapNote = ` | objetivo "${String(a.goal).slice(0, 50)}": ${snapTargets.length} candidato(s)`;
          }
        } else {
          const sr = await ubSend("tab.snapshot", { tabId: d.tabId || d.id || a.tabId, tab: a.tab, max: 40 }, UB_TIMEOUT_MS, tgt.id); // mesmo perfil da ação (multi-perfil)
          const sels = Array.isArray(sr?.data) ? sr.data : (Array.isArray(sr?.data?.items) ? sr.data.items : []);
          if (sr?.ok && sels.length) {
            const ranked = ubSnapRank(sels).slice(0, 10);
            snapTop = ranked.map((el) => `[${el.ref ?? "?"}] ${el.role || el.tag} "${String(el.text || el.name || "").slice(0, 60)}"`);
            snapNote = ` | snap: ${sels.length} interativos (top 10 abaixo)`;
          }
        }
      } catch {}
    }
    // next[] utile: URL mudou = domínio novo → snapshot (refs frescas) vale mais que print.
    const nxtGen = urlChanged && !snapTargets?.length
      ? [{ tool: "cv_ubrowser_snapshot", reason: "URL mudou — refs antigas expiraram; mapeie só se precisar agir de novo" }]
      : [];
    const compactExpect = expectFields.expect ? {
      expect: {
        passed: expectFields.expect.passed,
        checks: (expectFields.expect.checks || []).map(({ name, ok }) => ({ name, ok })),
      },
    } : {};
    return devOut({ summary: `[${a.action}] ${diff}${deltaNote}${snapNote}${clickNote}${expectNote}${ubAlertsHint()}`, data: { action: a.action, ok: true, ...(Number.isInteger(Number(d.tabId ?? d.id ?? a.tabId)) ? { tabId: Number(d.tabId ?? d.id ?? a.tabId) } : {}), ...(tgt.id ? { profile: tgt.id } : {}), ...(d.title ? { title: d.title } : {}), ...(d.url ? { url: d.url } : {}), ...(d.text || d.value ? { result: trimOut(d.text ?? d.value, 240) } : {}), ...verifyFields, ...compactExpect, ...(snapTop ? { snapshotTop: snapTop } : {}), ...(snapTargets ? { targets: snapTargets } : {}) }, telemetry: { execution_time_ms: Date.now() - t0 }, next: nxtGen });
  },
});

reg("cv_ubrowser_shot", {
  description: "Print da aba VISÍVEL do dono (imagem + arquivo). Aba em fundo NÃO imprime — use cv_browser_screenshot headless. Nunca troca de aba. scale:0.5 = metade dos bytes. Confirme visualmente após click/fill importantes. O texto da resposta traz tabId + título/url — aja na mesma aba com act/read sem re-listar tabs.",
  inputSchema: { type: "object", properties: { tabId: { type: "number" }, tab: { type: "string", description: "trecho do título/URL (resolve p/ tabId; IDs mudam)" }, scale: { type: "number", enum: [0.5, 1], default: 1, description: "deviceScaleFactor: 0.5 = metade dos bytes" }, profile: { type: "string", description: "perfil opcional; tabId ou tab conhecido é roteado automaticamente" } }, required: [] },
  run: async ({ tabId, tab, scale, profile }) => {
    const t0 = Date.now();
    const dsf = Number(scale) === 0.5 ? 0.5 : 1;
    const tgt = await ubTarget(profile, tabId, tab);
    if (!tgt.ok) return devOut({ status: "error", summary: tgt.summary, data: { profile: String(profile) }, telemetry: { execution_time_ms: Date.now() - t0 } });
    const r = await ubSendRead("tab.shot", { tabId, tab, scale: dsf }, UB_TIMEOUT_MS, tgt.id);
    if (r.__offline || r.__timeout) return devOut({ status: "error", summary: r.__offline ? UB_OFF_FULL : `${ubTimeoutMsg()} | ${UB_FB}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    if (!r.ok) return devOut({ status: "error", summary: `extensão: ${r.error} | ${UB_FB}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    if (r.data?.background) return devOut({ status: "error", summary: "Chrome só imprime aba VISÍVEL — traga p/ frente ou use cv_browser_screenshot headless", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    // v14 frescor: hash do shot por aba — imagem idêntica à anterior vira aviso, não verde falso.
    try {
      const h = r.data?.hash || null;
      if (h) {
        const key = ubShotCacheKey({ tabId, tab }, r.data);
        const prev = UB_SHOT_LAST.get(key);
        UB_SHOT_LAST.set(key, h);
        if (UB_SHOT_LAST.size > 20) UB_SHOT_LAST.delete(UB_SHOT_LAST.keys().next().value);
        if (prev && prev === h) return devOut({ status: "warn", summary: `imagem idêntica à anterior (hash ${h}) — repita após settle (página pode não ter aquietado) | ${UB_FB}`, data: { hash: h, capturedAt: r.data?.capturedAt || null, tab: r.data?.tab || null }, telemetry: { execution_time_ms: Date.now() - t0 } });
      }
    } catch {}
    const b64 = String(r.data.dataUrl || "").split(",")[1] || "";
    if (!b64) return devOut({ status: "error", summary: `screenshot vazio — traga aba p/ frente e tente de novo | ${UB_FB}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    const kb = Math.round((b64.length * 0.75) / 1024);
    const truncated = b64.length > 1500000;
    const tip = (truncated || kb > 500) ? " — dica: scale:0.5 = metade dos bytes" : "";
    const mime = String(r.data?.mime || "").startsWith("image/") ? String(r.data.mime) : "image/png";
    const tb = (r.data?.tab && typeof r.data.tab === "object") ? r.data.tab : {};
    const tbId = tb.id !== undefined && tb.id !== null ? `tabId ${tb.id} — aja nesta aba (act/read aceitam tabId:${tb.id})` : "";
    return { content: [{ type: "text", text: `Screenshot ${tb.title || ""} — ${tb.url || ""} (${kb} kB base64${truncated ? ", truncado em 1500k chars" : ""})${tip}${tbId ? ` | ${tbId}` : ""}` }, { type: "image", data: truncated ? b64.slice(0, 1500000) : b64, mimeType: mime }] };
  },
});

reg("cv_ubrowser_screencast", {
  description: "Captura SEQUENCIAL de quadros da aba LOGADA do dono (eventos Page.screencastFrame via extensão — o CDP genérico do act NÃO entrega eventos): grava durationMs, salva os quadros amostrados em disco + folha de contato (imagem inline) com timestamps em meta.json. Aba em fundo não emite (render pausado): bringFront:true seleciona a aba na janela SEM focar o SO; janela oculta/não focada também pode pausar o render (0 quadros vêm com visibility/foco no erro) — movimento pede janela visível. Para gesto/animação/movimento em página logada é ESTA tool; estática = screenshot.",
  inputSchema: { type: "object", properties: { tabId: { type: "number" }, tab: { type: "string", description: "trecho do título/URL (resolve p/ tabId; IDs mudam)" }, durationMs: { type: "number", default: 2500, description: "duração da captura (250-15000ms)" }, maxFrames: { type: "number", default: 240, description: "máximo de quadros coletados na origem" }, everyNthFrame: { type: "number", default: 1, description: "1 = todos; >1 reduz a taxa na origem (CDP)" }, width: { type: "number", default: 640, description: "largura máxima dos quadros (160-1920)" }, quality: { type: "number", default: 60, description: "qualidade JPEG (10-100)" }, returnFrames: { type: "number", default: 48, description: "quadros devolvidos/salvos (amostra uniforme; máx 96)" }, bringFront: { type: "boolean", default: false, description: "seleciona a aba na janela se estiver em fundo (sem focar a janela no SO)" }, profile: { type: "string", description: "clientId de um perfil conectado (multi-perfil) — omitir = mais recente" } }, required: [] },
  run: async ({ tabId, tab, durationMs, maxFrames, everyNthFrame, width, quality, returnFrames, bringFront, profile }) => {
    const t0 = Date.now();
    const tgt = await ubTarget(profile, tabId, tab);
    if (!tgt.ok) return devOut({ status: "error", summary: tgt.summary, data: { profile: String(profile ?? "") }, telemetry: { execution_time_ms: Date.now() - t0 } });
    const dur = Math.min(15000, Math.max(250, Math.round(Number(durationMs) || 2500)));
    const to = Math.min(300000, Math.max(UB_TIMEOUT_MS, dur + 45000));
    const r = await ubSend("tab.screencast", { tabId, tab, durationMs: dur, maxFrames, everyNthFrame, width, quality, bringFront: bringFront === true, returnFrames }, to, tgt.id);
    if (r.__offline || r.__timeout) return devOut({ status: "error", summary: r.__offline ? UB_OFF_FULL : `${ubTimeoutMsg(to)} | ${UB_FB}`, data: { action: "screencast" }, telemetry: { execution_time_ms: Date.now() - t0 } });
    if (!r.ok) return devOut({ status: "error", summary: `extensão: ${r.error} | ${UB_FB}`, data: { action: "screencast" }, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_owner_act", reason: "Traga a aba à frente (activate focused:true) ou screencast {bringFront:true} e tente de novo" }] });
    const frames = Array.isArray(r.data?.frames) ? r.data.frames : [];
    const tb = (r.data?.tab && typeof r.data.tab === "object") ? r.data.tab : {};
    const captured = Number(r.data?.count) || frames.length;
    if (!frames.length) {
      const visD = (r.data && r.data.vis) || {};
      const wf = r.data ? r.data.winFocused : null;
      const visNote = `visibility=${visD.vs ?? "?"} hidden=${visD.hidden ?? "?"} janelaFocada=${wf ?? "?"}`;
      const occHint = wf === false ? " — janela não focada/oculta pausa o render (Chrome throttla aba oculta): capture com o Chrome visível (activate focused:true) p/ movimento" : "";
      return devOut({ status: "error", summary: `screencast zero quadros em ${dur}ms (capturados=${captured}; ${visNote})${occHint} — ou página estática sem repaint: interaja antes (act click/scroll) ou use screenshot p/ estática | ${UB_FB}`, data: { action: "screencast", captured, vis: visD, winFocused: wf, broughtFront: !!r.data?.broughtFront, ...(tb.id !== undefined ? { tabId: tb.id } : {}), ...(tb.url ? { url: tb.url } : {}) }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    const dir = join(tmpdir(), `canivete-screencast-${Date.now().toString(36)}`);
    mkdirSync(dir, { recursive: true });
    const files = [];
    for (let i = 0; i < frames.length; i++) {
      const f = join(dir, `frame-${String(i + 1).padStart(5, "0")}.jpg`);
      try { writeFileSync(f, Buffer.from(String(frames[i].data || ""), "base64")); files.push({ file: f, ts: frames[i].ts ?? null }); } catch {}
    }
    const tsList = files.map((f) => f.ts).filter((v) => typeof v === "number");
    const fps = tsList.length >= 2 && tsList[tsList.length - 1] > tsList[0] ? Math.round(((tsList.length - 1) / (tsList[tsList.length - 1] - tsList[0])) * 10) / 10 : null;
    // folha de contato: até 12 amostras uniformes em grade (completando com repetição do último)
    let sheet = null, sheetErr = null, want = 0;
    try {
      want = Math.min(12, files.length);
      const pickIdx = [];
      for (let i = 0; i < want; i++) pickIdx.push(Math.round((i * (files.length - 1)) / Math.max(1, want - 1)));
      const cols = want <= 1 ? 1 : want <= 4 ? want : 4;
      const rows = Math.max(1, Math.ceil(want / cols));
      const total = cols * rows;
      for (let i = 0; i < total; i++) {
        const srcF = files[pickIdx[Math.min(i, want - 1)]].file;
        writeFileSync(join(dir, `sheet-in-${String(i + 1).padStart(2, "0")}.jpg`), readFileSync(srcF));
      }
      const out = join(dir, "sheet.jpg");
      const ff = spawnSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-pattern_type", "glob", "-framerate", "1", "-i", join(dir, "sheet-in-*.jpg"), "-vf", `tile=${cols}x${rows}:margin=4:padding=4`, "-frames:v", "1", out], { timeout: 60000 });
      if (ff.status === 0 && existsSync(out)) sheet = out;
      else sheetErr = String(ff.stderr || "ffmpeg falhou").slice(-160);
      for (let i = 0; i < total; i++) { try { unlinkSync(join(dir, `sheet-in-${String(i + 1).padStart(2, "0")}.jpg`)); } catch {} }
    } catch (e) { sheetErr = String(e?.message || e).slice(0, 120); }
    try { writeFileSync(join(dir, "meta.json"), JSON.stringify({ tab: tb, captured, returned: files.length, durationMs: dur, fps, broughtFront: !!r.data?.broughtFront, timestamps: files.map((f) => f.ts), sheet }, null, 2)); } catch {}
    const imgB64 = sheet ? readFileSync(sheet).toString("base64") : String(frames[0].data || "");
    const imgWhat = sheet ? `folha de contato com ${want} amostras (${join(dir, "sheet.jpg")})` : "primeiro quadro (folha de contato indisponível)";
    const summary = `screencast ${tb.title || ""} — ${tb.url || ""}: ${captured} quadros em ${dur}ms${fps ? ` (~${fps} fps)` : ""}, ${files.length} salvos em ${dir} | ${imgWhat} inline${sheetErr ? ` | folha falhou: ${sheetErr}` : ""} | timestamps em meta.json${r.data?.broughtFront ? " | aba selecionada na janela (bringFront, foco do SO intocado)" : ""}${captured <= 2 ? " | poucos quadros: página quase estática — interaja durante a captura p/ movimento" : ""}`;
    return { content: [{ type: "text", text: summary }, { type: "image", data: imgB64, mimeType: "image/jpeg" }] };
  },
});

