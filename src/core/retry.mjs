// canivete core/retry — sleep + fetchRetry unificados (zero deps).
// web.mjs: tries=2 delays 1000,2000 (converte throw em {status:0});
// apis.mjs: tries=3 delays 500,2000 (rethrow no fim, só retry em transitório).
// Esta versão parametrizada preserva ambos via defaults do caller.
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const isTransientStatus = (s) => s === 0 || s === 429 || (s >= 500 && s < 600);

export async function fetchRetry(fn, triesOrOpts = 3, maybeDelays) {
  // Compat: fetchRetry(fn, 2) | fetchRetry(fn, 3) | fetchRetry(fn, {tries, delays, swallowThrow})
  let tries = 3, delays = [500, 2000], swallowThrow = false;
  if (typeof triesOrOpts === "number") {
    tries = triesOrOpts;
    // preserva os defaults históricos por tries: 2 → web (1000,2000 + swallow), 3 → apis (500,2000 + throw)
    if (tries === 2 && maybeDelays === undefined) { delays = [1000, 2000]; swallowThrow = true; }
  } else if (triesOrOpts && typeof triesOrOpts === "object") {
    tries = triesOrOpts.tries ?? 3;
    delays = triesOrOpts.delays ?? delays;
    swallowThrow = triesOrOpts.swallowThrow ?? false;
  }
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      last = await fn();
      if (last && typeof last.status === "number") {
        if (isTransientStatus(last.status) && i < tries - 1) {
          await sleep(delays[i] ?? 2000);
          continue;
        }
      }
      return last;
    } catch (e) {
      if (swallowThrow) {
        last = { status: 0, data: null, text: e?.message || "fetch error" };
        if (i === tries - 1) return last;
        await sleep(delays[i] ?? 2000);
        continue;
      }
      if (i === tries - 1) throw e;
      await sleep(delays[i] ?? 2000);
    }
  }
  return last;
}

// Transitório de navegação/transporte: canal/contexto/alvo morreu DURANTE a
// navegação (clique que muda de página) mas a aba segue viva — 1 retry após
// settle resolve. __offline/__timeout NÃO entram (sem resposta ≠ transitório
// conhecido; os callers tratam com hint próprio).
const NAV_TRANSIENT_RE = /transport closed|connection closed|websocket[^a-z0-9]+clos|target closed|session closed|no session|no target|message channel is closed|receiving end does not exist|execution context was destroyed|context was destroyed|frame with id .* was removed|no longer exists|página sem responder|pagina sem responder|back\/forward cache/i;
export function navTransientErr(r) {
  try {
    if (!r || r.__offline || r.__timeout) return false;
    const e = String(r.error ?? r.data?.error ?? r.data?.value?.error ?? r.data?.value?.result?.error?.message ?? "");
    return NAV_TRANSIENT_RE.test(e);
  } catch { return false; }
}
// Retry-once SÓ p/ leitura idempotente (overview/read/snapshot/shot) ou
// Runtime.evaluate: fn rejeitada com transporte morto na troca de página
// não executou — repetir 1× após settle é seguro. Quem chama decide a fn.
export async function navRetryOnce(fn, delayMs = 800) {
  const r1 = await fn();
  if (!navTransientErr(r1)) return r1;
  await sleep(delayMs);
  return fn();
}

// Retry SÓ em recusa de conexão (daemon reiniciando: SYN recusado, o pedido
// NUNCA chegou — repetir é seguro p/ qualquer método, inclusive mutante).
// ECONNRESET/outros NÃO repetem (o efeito pode ter acontecido). Report
// rmxo146vl: restart do daemon não pode derrubar a sessão stdio do Codex.
export function connRefusedErr(e) {
  try { return e?.cause?.code === "ECONNREFUSED" || e?.code === "ECONNREFUSED"; } catch { return false; }
}
export async function refusedRetry(fn, tries = 14, delays = [300, 500, 800, 1200]) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) {
      last = e;
      if (!connRefusedErr(e) || i === tries - 1) throw e;
      await sleep(delays[Math.min(i, delays.length - 1)]);
    }
  }
  throw last;
}

// Atalhos com os defaults históricos (evitam drift nos call sites):
export const webFetchRetry = (fn) => fetchRetry(fn, { tries: 2, delays: [1000, 2000], swallowThrow: true });
export const apiFetchRetry = (fn) => fetchRetry(fn, { tries: 3, delays: [500, 2000], swallowThrow: false });
