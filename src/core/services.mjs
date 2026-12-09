// Registro de serviços externos — definição pura (sem I/O). Valores de segredo NUNCA
// entram aqui: só referências (env:NAME ou vault:nome) para o conector resolver na hora.

export const SERVICE_TYPES = ["mcp", "cli", "http", "ssh", "db", "cloud", "browser", "other"];
export const SERVICE_NAME_RE = /^[a-z0-9][a-z0-9._-]{1,60}$/i;

export function serviceName(raw) {
  const n = String(raw || "").trim().toLowerCase();
  return SERVICE_NAME_RE.test(n) ? n : null;
}

const cleanRefs = (v) =>
  (Array.isArray(v) ? v : []).map((x) => String(x || "").trim()).filter((x) => /^(env|vault):[A-Za-z0-9._-]+$/.test(x)).slice(0, 8);

export function normalizeService(raw = {}) {
  const name = serviceName(raw.name);
  if (!name) return { error: `nome de serviço inválido: ${String(raw.name || "").slice(0, 40)}` };
  const type = SERVICE_TYPES.includes(raw.type) ? raw.type : "other";
  return {
    service: {
      name,
      type,
      ...(raw.command ? { command: String(raw.command).slice(0, 300) } : {}),
      ...(Array.isArray(raw.args) ? { args: raw.args.map((a) => String(a).slice(0, 200)).slice(0, 12) } : {}),
      ...(raw.url ? { url: String(raw.url).slice(0, 300) } : {}),
      ...(raw.host ? { host: String(raw.host).slice(0, 120) } : {}),
      envRefs: cleanRefs(raw.envRefs),
      notes: String(raw.notes || "").replace(/\s+/g, " ").trim().slice(0, 300),
      enabled: raw.enabled !== false,
    },
  };
}

export function mergeServices(seedList, runtimeList) {
  const byName = new Map();
  for (const s of [...(Array.isArray(seedList) ? seedList : []), ...(Array.isArray(runtimeList) ? runtimeList : [])]) {
    if (s && s.name) byName.set(s.name, s);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// Visão pública: comando/args ok (são caminhos), segredo só como referência env:/vault:.
export function servicePublic(s) {
  if (!s) return null;
  return {
    name: s.name,
    type: s.type || "other",
    ...(s.command ? { command: s.command } : {}),
    ...(Array.isArray(s.args) && s.args.length ? { args: s.args } : {}),
    ...(s.url ? { url: s.url } : {}),
    ...(s.host ? { host: s.host } : {}),
    envRefs: Array.isArray(s.envRefs) ? s.envRefs : [],
    ...(s.notes ? { notes: s.notes } : {}),
    enabled: s.enabled !== false,
    ...(s.origin ? { origin: s.origin } : {}),
    ...(s.probe ? { probe: s.probe } : {}),
  };
}
