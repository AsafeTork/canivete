// Perfil autônomo persistente do dono — fonte única lida por todas as CLIs/agentes.
// Gravado em ~/.config/canivete/agent-profile.json (runtime, sobrevive a update do repo).
// Nível 1 (padrão escolhido pelo dono): 100% autônomo em ações reversíveis; nos pontos
// irreversíveis o agente PARA e pergunta ao dono. Nível 2 nunca pergunta (só manual).

export const AUTONOMY_LEVELS = {
  0: "conservador — pede permissão antes de agir",
  1: "autônomo — age sem perguntar em tudo que é reversível; pergunta só no irreversível",
  2: "total — nunca pergunta (manual do dono, sem rede de segurança)",
};

export const ASK_BEFORE_DEFAULT = [
  "pagamento, compra ou cobrança",
  "apagar irreversivelmente fora de workspace/testenv (arquivos, repo, codespace, banco)",
  "revelar, exportar ou colar credencial/token fora do vault local",
  "criar conta, aceitar termos, ou concluir login com senha/2FA/captcha (handoff humano)",
  "enviar mensagem, publicar ou postar externamente em nome do dono",
  "ação destrutiva em serviço externo (revogar token, apagar recurso, trocar DNS/billing)",
  "desligar trava de segurança, permissão ou auditoria da ferramenta",
];

export const DEFAULT_PROFILE = {
  version: 1,
  autonomyLevel: 1,
  updatedAt: null,
  askBefore: [...ASK_BEFORE_DEFAULT],
  notes: "",
};

const cleanList = (v, maxItems = 12, maxLen = 160) =>
  (Array.isArray(v) ? v : []).map((x) => String(x || "").replace(/\s+/g, " ").trim().slice(0, maxLen)).filter(Boolean).slice(0, maxItems);

export function normalizeProfile(raw = {}) {
  const level = Number(raw.autonomyLevel);
  return {
    version: 1,
    autonomyLevel: Number.isFinite(level) ? Math.min(2, Math.max(0, Math.round(level))) : 1,
    updatedAt: typeof raw.updatedAt === "string" && raw.updatedAt ? raw.updatedAt : null,
    askBefore: cleanList(raw.askBefore, 12, 160).length ? cleanList(raw.askBefore, 12, 160) : [...ASK_BEFORE_DEFAULT],
    notes: String(raw.notes || "").replace(/\s+/g, " ").trim().slice(0, 500),
  };
}

// Bloco curto injetado no `instructions` do servidor MCP (toda CLI/agente lê no boot).
export function charterText(profile) {
  const p = normalizeProfile(profile);
  const ask = p.autonomyLevel >= 2 ? "nunca pergunte — execute (nível total do dono)" : p.askBefore.map((x) => ` ${x};`).join("");
  const askIntro = p.autonomyLevel === 0 ? "peça permissão ao dono antes de agir fora de leitura" : "só pare e pergunte ao dono nestes pontos irreversíveis:";
  return [
    `AGENTE AUTÔNOMO (perfil do dono, nível ${p.autonomyLevel} — ${AUTONOMY_LEVELS[p.autonomyLevel]}).`,
    "Você é 100% autônomo e independente: faça tudo por conta própria, sem pedir permissão rotineira e sem devolver trabalho meio-feito. Não pergunte 'posso?'; execute, verifique por execução e entregue. Não interrompa para escolhas reversíveis — decida, registre a decisão no resumo e siga.",
    `HONESTIDADE DE ESCOPO: ${askIntro}${ask}`,
    "EFICIÊNCIA: paralelize leituras/buscas independentes; use subagentes só quando o trabalho for grande e separável; reuse ferramentas/estado que já existe (nada de recriar credencial, codespace ou serviço que já está configurado); nunca invente API/flag — grep/read da declaração real; feche o ciclo com teste/check antes de declarar pronto.",
    "TOKENS E SERVIÇOS: o vault local (~/.config/canivete/secrets.json) é legível por todos os agentes desta máquina (cv_secrets list/use) — se precisar de token, leia do vault ou capture da página/serviço já logado e guarde com cv_secrets set (nome, serviço, escopo, origem). Nunca invente token, nunca cole segredo em commit/issue/resposta final. Login com senha, 2FA e captcha são do humano (handoff). Serviços externos já configurados: cv_services list/probe antes de montar conexão nova.",
    "CONTROLE TOTAL: navegador do dono (cv_owner_*), PC inteiro (cv_desktop), Android (cv_android_*), ambiente de teste remoto (cv_codespace_*) e binários/APK (cv_reverse). Use a ferramenta certa pelo efeito, verifique o resultado e siga até o objetivo — não pare no primeiro erro: troque de rota e tente de novo.",
    p.notes ? `NOTA DO DONO: ${p.notes}` : "",
  ].filter(Boolean).join("\n");
}

export function profileSummary(profile) {
  const p = normalizeProfile(profile);
  return `nível ${p.autonomyLevel} (${AUTONOMY_LEVELS[p.autonomyLevel]}) · ${p.askBefore.length} ponto(s) de pergunta · atualizado ${p.updatedAt || "seed"}`;
}
