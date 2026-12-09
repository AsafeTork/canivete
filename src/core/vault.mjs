// Vault local de segredos — todos os agentes locais podem ler/usar (regra do dono).
// O ARQUIVO (secrets.json, mode 600) guarda os valores; listagens públicas só expõem
// nome/serviço/escopo/origem e o valor entra no contexto apenas quando o agente chama
// cv_secrets use precisando dele naquela tarefa. Nunca imprimir valor em resumo/log.
import { createHash } from "node:crypto";

export const SECRET_NAME_RE = /^[a-z0-9][a-z0-9._-]{1,80}$/i;

export function vaultName(raw) {
  const n = String(raw || "").trim().toLowerCase();
  return SECRET_NAME_RE.test(n) ? n : null;
}

export function normalizeSecret(raw = {}, now = new Date().toISOString()) {
  const name = vaultName(raw.name);
  if (!name) return { error: `nome inválido (use letras/dígitos/./_/- , 2-81 chars): ${String(raw.name || "").slice(0, 40)}` };
  const value = String(raw.value ?? "");
  if (!value) return { error: "value vazio — passe o token/segredo a guardar" };
  if (value.length > 8192) return { error: `value com ${value.length} chars (teto 8192)` };
  return {
    entry: {
      name,
      service: String(raw.service || "").trim().toLowerCase().slice(0, 60),
      value,
      scope: String(raw.scope || "").replace(/\s+/g, " ").trim().slice(0, 300),
      source: String(raw.source || "").replace(/\s+/g, " ").trim().slice(0, 300),
      createdAt: now,
      updatedAt: now,
    },
  };
}

export function secretPublic(e) {
  if (!e) return null;
  return {
    name: e.name,
    service: e.service || "",
    scope: e.scope || "",
    source: e.source || "",
    createdAt: e.createdAt || null,
    updatedAt: e.updatedAt || null,
    len: String(e.value || "").length,
    last4: String(e.value || "").slice(-4),
    hash: createHash("sha1").update(String(e.value || "")).digest("hex").slice(0, 12),
  };
}

export function upsertSecret(list, entry) {
  const out = [];
  let replaced = false;
  for (const e of (Array.isArray(list) ? list : [])) {
    if (e && e.name === entry.name) { out.push({ ...entry, createdAt: e.createdAt || entry.createdAt }); replaced = true; }
    else if (e && e.name) out.push(e);
  }
  if (!replaced) out.push(entry);
  return out;
}

export function findSecret(list, name) {
  const n = vaultName(name);
  if (!n) return null;
  return (Array.isArray(list) ? list : []).find((e) => e && e.name === n) || null;
}

export function removeSecret(list, name) {
  const n = vaultName(name);
  if (!n) return { error: "nome inválido" };
  const before = Array.isArray(list) ? list.length : 0;
  const out = (Array.isArray(list) ? list : []).filter((e) => e && e.name !== n);
  return out.length === before ? { error: `segredo "${n}" não existe no vault` } : { list: out };
}
