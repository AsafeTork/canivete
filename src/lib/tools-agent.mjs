// canivete — perfil autônomo do dono + vault de segredos locais.
// O perfil (agent-profile.json) é a fonte única da carta de autonomia injetada no
// `instructions` do MCP e nas tasks. O vault (secrets.json, mode 600) é legível por
// todos os agentes locais: cv_secrets use devolve o valor só a quem precisa na tarefa;
// listagens nunca expõem valor. Ver docs/AGENTE-AUTONOMO.md.
import { readFileSync, existsSync, mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { reg, out, devOut, atomicWriteFile, agentProfilePath, secretsPath, loadAgentProfile, agentCharter } from "./ctx.mjs";
import { normalizeProfile, profileSummary, AUTONOMY_LEVELS } from "../core/agent-profile.mjs";
import { normalizeSecret, secretPublic, upsertSecret, findSecret, removeSecret, vaultName } from "../core/vault.mjs";

async function writeJson600(p, obj) {
  mkdirSync(dirname(p), { recursive: true });
  await atomicWriteFile(p, JSON.stringify(obj, null, 2) + "\n", "utf8");
  try { chmodSync(p, 0o600); } catch {}
}

function readSecrets() {
  try {
    const raw = JSON.parse(readFileSync(secretsPath(), "utf8"));
    const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.secrets) ? raw.secrets : [];
    return list.filter((e) => e && e.name && typeof e.value === "string");
  } catch { return []; }
}

reg("cv_agent_profile", {
  description: "Perfil autônomo persistente do dono (nível 0 conservador|1 autônomo exceto irreversível|2 total). get = perfil+resumo; set grava nível/notas/pontos-de-pergunta (vale já na próxima sessão/task, sem restart); charter = texto injetado nos prompts. Ex: {action:\"set\",autonomyLevel:1}.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["get", "set", "charter"], default: "get" },
      autonomyLevel: { type: "number", description: "0|1|2 (set)" },
      askBefore: { type: "array", items: { type: "string" }, description: "pontos irreversíveis que exigem perguntar ao dono (set)" },
      notes: { type: "string", description: "nota permanente do dono p/ todos os agentes (set)" },
    },
    required: [],
  },
  run: async (a = {}) => {
    const t0 = Date.now();
    const action = a.action || "get";
    if (action === "charter") return out(agentCharter());
    if (action === "set") {
      const cur = loadAgentProfile();
      const next = normalizeProfile({
        autonomyLevel: a.autonomyLevel !== undefined ? a.autonomyLevel : cur.autonomyLevel,
        askBefore: Array.isArray(a.askBefore) ? a.askBefore : cur.askBefore,
        notes: a.notes !== undefined ? a.notes : cur.notes,
        updatedAt: new Date().toISOString(),
      });
      try { await writeJson600(agentProfilePath(), next); }
      catch (e) { return devOut({ status: "error", summary: `perfil não gravado: ${e.message}`, data: { action }, telemetry: { execution_time_ms: Date.now() - t0 } }); }
      return devOut({ summary: `perfil autônomo gravado — ${profileSummary(next)} (já vale nas próximas sessões/tasks)`, data: { action, profile: next, nivel: AUTONOMY_LEVELS[next.autonomyLevel] }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    if (action === "get") {
      const p = loadAgentProfile();
      return devOut({ summary: `perfil do dono: ${profileSummary(p)}`, data: { action, profile: p, nivel: AUTONOMY_LEVELS[p.autonomyLevel], path: agentProfilePath(), exists: existsSync(agentProfilePath()) }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    return devOut({ status: "error", summary: `action "${action}" inválida — use get|set|charter`, data: { action }, telemetry: { execution_time_ms: Date.now() - t0 } });
  },
});

reg("cv_secrets", {
  description: "Vault local de tokens/segredos (legível por todos os agentes locais). list = nomes/escopo/origem sem valor; set guarda token lido do serviço/navegador logado; use devolve o valor só p/ a tarefa atual; delete remove. Ex: {action:\"set\",name:\"github.pat\",service:\"github\",value:\"...\",scope:\"repo\",source:\"página de tokens\"}.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "set", "use", "delete"], default: "list" },
      name: { type: "string", description: "nome no vault (ex: github.pat, supabase.token)" },
      value: { type: "string", description: "segredo (set) — nunca ecoar em resumo/commit" },
      service: { type: "string", description: "serviço dono do token (set)" },
      scope: { type: "string", description: "escopo/permissões conhecidas (set)" },
      source: { type: "string", description: "origem: onde foi lido/criado (set)" },
    },
    required: [],
  },
  run: async (a = {}) => {
    const t0 = Date.now();
    const action = a.action || "list";
    try {
      if (action === "list") {
        const list = readSecrets();
        return devOut({
          summary: list.length ? `${list.length} segredo(s) no vault (valores omitidos — use cv_secrets use <nome> só se precisar): ${list.map((e) => e.name).join(", ")}` : "vault vazio — guarde com cv_secrets set após ler o token do serviço já logado",
          data: { action, secrets: list.map(secretPublic), path: secretsPath() },
          telemetry: { execution_time_ms: Date.now() - t0 },
        });
      }
      if (action === "set") {
        const { entry, error } = normalizeSecret({ name: a.name, value: a.value, service: a.service, scope: a.scope, source: a.source });
        if (error) return devOut({ status: "error", summary: error, data: { action }, telemetry: { execution_time_ms: Date.now() - t0 } });
        const list = upsertSecret(readSecrets(), entry);
        await writeJson600(secretsPath(), { version: 1, secrets: list });
        const pub = secretPublic(findSecret(list, entry.name));
        return devOut({ summary: `guardado no vault: ${pub.name}${pub.service ? ` (${pub.service})` : ""} len=${pub.len} last4=${pub.last4} — valor não exibido`, data: { action: "set", secret: pub }, telemetry: { execution_time_ms: Date.now() - t0 } });
      }
      if (action === "use") {
        const name = vaultName(a.name);
        if (!name) return devOut({ status: "error", summary: "use exige name válido", data: { action }, telemetry: { execution_time_ms: Date.now() - t0 } });
        const e = findSecret(readSecrets(), name);
        if (!e) return devOut({ status: "error", summary: `segredo "${name}" não está no vault — crie na origem (serviço logado) e guarde com cv_secrets set`, data: { action, name }, telemetry: { execution_time_ms: Date.now() - t0 } });
        const pub = secretPublic(e);
        return devOut({ summary: `segredo ${pub.name} (${pub.service || "?"}) len=${pub.len} last4=${pub.last4} — use só nesta tarefa, não cole em commit/issue/resposta final`, data: { action: "use", name: pub.name, service: pub.service, scope: pub.scope, source: pub.source, value: e.value }, telemetry: { execution_time_ms: Date.now() - t0 } });
      }
      if (action === "delete") {
        const r = removeSecret(readSecrets(), a.name);
        if (r.error) return devOut({ status: "error", summary: r.error, data: { action }, telemetry: { execution_time_ms: Date.now() - t0 } });
        await writeJson600(secretsPath(), { version: 1, secrets: r.list });
        return devOut({ summary: `segredo removido do vault: ${vaultName(a.name)}`, data: { action, name: vaultName(a.name) }, telemetry: { execution_time_ms: Date.now() - t0 } });
      }
    } catch (e) {
      return devOut({ status: "error", summary: `vault falhou: ${String(e && e.message ? e.message : e).slice(0, 200)}`, data: { action }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    return devOut({ status: "error", summary: `action "${action}" inválida — use list|set|use|delete`, data: { action }, telemetry: { execution_time_ms: Date.now() - t0 } });
  },
});
