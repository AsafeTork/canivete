// Testes puros de src/core/snapshot.mjs — sem rede, sem extensão, <1s.
// Cobrem os bugs que custaram tokens/latência no bench: dedup de fragmentos, overview slim, fold.
import { snapDedupLinks, ubOverviewSlim, snapFold, snapFoldKey } from "../src/core/snapshot.mjs";
import { toolsHashOf } from "../src/core/tool-version.mjs";
import { isMonNoise } from "../src/core/mon-noise.mjs";
import { normalizeProfile, charterText, DEFAULT_PROFILE } from "../src/core/agent-profile.mjs";
import { normalizeSecret, secretPublic, upsertSecret, findSecret, removeSecret } from "../src/core/vault.mjs";
import { normalizeService, mergeServices } from "../src/core/services.mjs";
import { navTransientErr, navRetryOnce, connRefusedErr, refusedRetry } from "../src/core/retry.mjs";
import { acdpPickTarget, acdpSampleFrames } from "../src/lib/android-cdp.mjs";

let fail = 0;
const t = (label, cond, extra = "") => {
  if (!cond) fail++;
  console.log(`${cond ? "PASS" : "FAIL"} ${label}${cond || !extra ? "" : ` :: ${extra}`}`);
};

// 1) Fragmentos distintos são links distintos (bug: split("#") colapsava 40 → 1).
{
  const els = Array.from({ length: 5 }, (_, i) => ({ ref: i, role: "link", tag: "a", text: `Seção ${i}`, href: `#s${i}` }));
  const r = snapDedupLinks(els);
  t("dedup mantém fragmentos distintos", r.elements.length === 5 && r.dupes === 0, `len=${r.elements.length} dupes=${r.dupes}`);
}
// 2) Mesmo texto + mesmo href deduplica (ícone + rótulo apontando pro mesmo destino).
{
  const els = [
    { ref: 0, role: "link", tag: "a", text: "Home", href: "https://x.test/" },
    { ref: 1, role: "link", tag: "a", text: "Home", href: "https://x.test/" },
    { ref: 2, role: "link", tag: "a", text: "Sobre", href: "https://x.test/sobre" },
  ];
  const r = snapDedupLinks(els);
  t("dedup colapsa texto+href idênticos", r.elements.length === 2 && r.dupes === 1, `len=${r.elements.length} dupes=${r.dupes}`);
}
// 3) Mesmo href com textos diferentes fica (link "Home" e "Início" podem ser regiões diferentes).
{
  const els = [
    { ref: 0, role: "link", tag: "a", text: "Home", href: "https://x.test/" },
    { ref: 1, role: "link", tag: "a", text: "Início", href: "https://x.test/" },
  ];
  const r = snapDedupLinks(els);
  t("dedup preserva textos diferentes", r.elements.length === 2, `len=${r.elements.length}`);
}
// 4) Overview compact: sem type/state vazios, sem duplicar nome em text=NAME, headings limitados.
{
  const raw = {
    page: { title: "T", url: "https://x.test/", readyState: "complete" },
    headings: Array.from({ length: 40 }, (_, i) => ({ level: 2, text: `H${i}`, selector: "#h" + i, href: "#" + i })),
    landmarks: [{ role: "main", name: "Conteúdo" }],
    forms: [{ name: "Busca", fields: 1 }],
    controls: [
      { selector: "text=Entrar", name: "Entrar", tag: "button", role: "button", type: "submit", state: "", inViewport: true },
      { selector: "#q", name: "Buscar", tag: "input", role: "textbox", type: "search", state: "enabled", inViewport: false },
    ],
    controlsTotal: 2,
  };
  const d = ubOverviewSlim(raw);
  t("overview compact corta headings", d.headings.length === 15 && d.headingsOmitted === 25, `h=${d.headings.length} omit=${d.headingsOmitted}`);
  const d30 = ubOverviewSlim(raw, { headingsMax: 30 });
  t("overview headingsMax respeita override", d30.headings.length === 30 && d30.headingsOmitted === 10, `h=${d30.headings.length} omit=${d30.headingsOmitted}`);
  t("overview compact não repete text=NAME", d.controls[0].sel === "text=Entrar" && d.controls[0].name === undefined, JSON.stringify(d.controls[0]));
  t("overview compact omite state vazio", !("state" in d.controls[0]));
  t("overview compact omite type redundante de button", !("type" in d.controls[0]));
  t("overview compact mantém type/state úteis", d.controls[1].type === "search" && d.controls[1].state === "enabled" && d.controls[1].off === true);
  t("overview compact mantém headings em tuplas [nível,texto]", Array.isArray(d.headings[0]) && d.headings[0].length === 2 && d.headings[0][1] === "H0");
  t("overview compact achata landmarks em string", d.landmarks[0] === "main: Conteúdo");
  const full = ubOverviewSlim(raw, { detail: "full" });
  t("overview detail=full devolve payload cru", full === raw);
}
// 5) Fold só dobra runs >= 6 e preserva refs.
{
  const els = Array.from({ length: 8 }, (_, i) => ({ ref: i, role: "link", tag: "a", text: "Item", href: "#" + i }));
  const f = snapFold(els);
  t("fold dobra run de 8 em 1", f.elements.length === 1 && f.elements[0].folded === 8, JSON.stringify(f.elements[0]));
  t("fold preserva refs", Array.isArray(f.elements[0].foldRefs) && f.elements[0].foldRefs.length === 8);
  const small = snapFold(els.slice(0, 3));
  t("fold ignora run < 6", small.elements.length === 3);
  t("foldKey usa role+texto", snapFoldKey({ role: "button", text: "OK" }) === "button|ok");
}

// 5) hash do catálogo muda quando uma tool entra/sai e ignora ordem de registro.
{
  const a = new Map([["cv_b", { public: true }], ["cv_a", { public: true }], ["cv_hidden", { public: false }]]);
  const b = new Map([["cv_a", { public: true }], ["cv_b", { public: true }]]);
  const c = new Map([["cv_a", { public: true }], ["cv_b", { public: true }], ["cv_c", { public: true }]]);
  t("toolsHash estável e muda com o catálogo", toolsHashOf(a) === toolsHashOf(b) && toolsHashOf(c) !== toolsHashOf(a));
}

// 6) filtro de ruído do mon-hook: site barulhento fora, erro real dentro.
{
  t("Statsig/CSP/telemetria são ruído",
    isMonNoise({ kind: "console", level: "warn", text: "[Statsig] Caught error in _writeToCache" }) &&
    isMonNoise({ kind: "console", level: "error", text: "Creating a worker from 'blob:https://x.test/abc' violates the following Content Security Policy directive" }) &&
    isMonNoise({ kind: "net", status: 0, url: "/forms/x/naLogImpressions?id=1" }) &&
    isMonNoise({ kind: "js-error", text: "" }));
  t("erro real não é ruído",
    !isMonNoise({ kind: "js-error", text: "TypeError: Cannot read properties of null" }) &&
    !isMonNoise({ kind: "net", status: 500, url: "/api/checkout", text: "internal" }));
}

// 7) perfil autônomo: default nível 1, charter injeta pontos irreversíveis, clamps.
{
  const p = normalizeProfile({});
  const p2 = normalizeProfile({ autonomyLevel: 9, askBefore: ["  pagar  "], notes: "nota do dono" });
  const charter = charterText(p);
  t("perfil default nível 1 + charter completo",
    p.autonomyLevel === 1 && p.askBefore.length >= 5 && charter.includes("AGENTE AUTÔNOMO") && charter.includes("cv_secrets") && charter.includes("pagamento"));
  t("perfil clampa nível e limpa listas", p2.autonomyLevel === 2 && p2.askBefore[0] === "pagar" && DEFAULT_PROFILE.autonomyLevel === 1);
}
// 8) vault: normaliza, mascara na listagem pública, upsert/find/remove.
{
  const { entry, error } = normalizeSecret({ name: "GitHub.PAT", value: "tok-abcdefgh1234", service: "GitHub", scope: "repo", source: "página" });
  const pub = entry ? secretPublic(entry) : {};
  let list = entry ? upsertSecret([], entry) : [];
  const found = findSecret(list, "github.pat");
  const removed = removeSecret(list, "github.pat");
  t("vault normaliza/mascara/usa/remove",
    !error && entry.name === "github.pat" && pub.last4 === "1234" && pub.len === 16 && !("value" in pub) && found && found.value.startsWith("tok-") && removed.list && removed.list.length === 0);
  t("vault rejeita nome/vazio", !!normalizeSecret({ name: "x", value: "v" }).error && !!normalizeSecret({ name: "ok.name", value: "" }).error);
}
// 9) serviços: normaliza refs seguras, merge runtime vence seed.
{
  const { service, error } = normalizeService({ name: "My.API", type: "mcp", command: "/bin/true", envRefs: ["vault:my.token", "env:FOO", "bad-ref", "env:BAR"] });
  const merged = mergeServices([{ name: "x", type: "cli" }], [{ ...service, notes: "runtime" }]);
  t("serviço normaliza refs e merge runtime>seed",
    !error && service.name === "my.api" && service.envRefs.length === 3 && merged.length === 2 && merged.find((s) => s.name === "my.api").notes === "runtime");
}

// 10) retry-once pós-navegação (report rmxnzszjw, caso Farol "Transport closed"):
{
  t("navTransient: 'Transport closed' é transitório", navTransientErr({ error: "Transport closed" }));
  t("navTransient: canal fechado na navegação (nested cdp) é transitório", navTransientErr({ ok: false, data: { value: { error: "message channel is closed" } } }));
  t("navTransient: contexto destruído é transitório", navTransientErr({ error: "Execution context was destroyed" }));
  t("navTransient: __timeout/__offline NÃO são transitórios", !navTransientErr({ __timeout: true }) && !navTransientErr({ __offline: true }));
  t("navTransient: erro definitivo NÃO é transitório", !navTransientErr({ error: "seletor não encontrado" }) && !navTransientErr({ ok: true, data: {} }));
  let calls = 0;
  const flaky = async () => (++calls === 1 ? { ok: false, error: "Transport closed" } : { ok: true, data: 1 });
  const r1 = await navRetryOnce(flaky, 1);
  t("navRetryOnce repete 1× transitório e adota a 2ª resposta", r1.ok === true && calls === 2);
  calls = 0;
  const hard = async () => { calls++; return { ok: false, error: "seletor não encontrado" }; };
  const r2 = await navRetryOnce(hard, 1);
  t("navRetryOnce NÃO repete erro definitivo", r2.ok === false && calls === 1);
}
// 11) proxy stdio x restart do daemon (report rmxo146vl, caso FAROL-CODEX-RECONNECT):
{
  const refused = () => Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  t("connRefusedErr: só ECONNREFUSED (cause ou direto)", connRefusedErr(refused()) && connRefusedErr({ code: "ECONNREFUSED" }) && !connRefusedErr(new Error("x")));
  let calls = 0;
  const flaky = async () => { calls++; if (calls < 3) throw refused(); return { ok: true }; };
  const rr = await refusedRetry(flaky, 5, [1, 1]);
  t("refusedRetry: recusa repete até o daemon voltar", rr.ok === true && calls === 3);
  calls = 0;
  const reset = async () => { calls++; throw Object.assign(new Error("socket reset"), { cause: { code: "ECONNRESET" } }); };
  let threw = false;
  try { await refusedRetry(reset, 5, [1]); } catch { threw = true; }
  t("refusedRetry: ECONNRESET NÃO repete (efeito ambíguo)", threw && calls === 1);
}
// 12) CDP Android: escolha de alvo + amostragem de quadros (puros, sem device).
{
  const tg = [
    { id: "1", type: "page", title: "Orb azul", url: "http://x/orb", webSocketDebuggerUrl: "ws://a/1" },
    { id: "2", type: "page", title: "GitHub", url: "https://github.com", webSocketDebuggerUrl: "ws://a/2" },
    { id: "3", type: "other", title: "bg", url: "chrome://x", webSocketDebuggerUrl: "ws://a/3" },
  ];
  t("acdpPick: casa por título/URL só entre pages", acdpPickTarget(tg, "orb")?.id === "1" && acdpPickTarget(tg, "GITHUB")?.id === "2");
  t("acdpPick: ambíguo/sem match = null; 1 page sem match = ela", acdpPickTarget(tg, "zzz") === null && acdpPickTarget(tg, "") === null && acdpPickTarget([tg[0]], "")?.id === "1" && acdpPickTarget([tg[0]])?.id === "1");
  const fr = Array.from({ length: 100 }, (_, i) => ({ data: "x".repeat(10), ts: i }));
  const sm = acdpSampleFrames(fr, 10);
  t("acdpSample: uniforme mantém pontas e respeita want", sm.length === 10 && sm[0] === fr[0] && sm[9] === fr[99]);
  t("acdpSample: menos que want devolve tudo", acdpSampleFrames(fr.slice(0, 3), 48).length === 3);
}

if (fail) {
  console.log(`\n${fail} falha(s)`);
  process.exit(1);
}
console.log("\nsnapshot puro OK");
