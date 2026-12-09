// canivete — registro de serviços externos (fluxo completo, sem passo faltando):
// descobrir (configs das CLIs + gh/docker/tailscale/adb/vault) → registrar → sondar
// (probe) → listar tools de MCP externo → chamar com timeout e auditoria sem valores.
// Segredos nunca moram aqui: só referências env:NAME / vault:nome resolvidas na chamada.
import { spawn } from "node:child_process";
import { readFileSync, existsSync, appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { reg, devOut, exec, atomicWriteFile, servicesPath, caniveteConfigDir, trimOut } from "./ctx.mjs";
import { normalizeService, mergeServices, servicePublic, serviceName } from "../core/services.mjs";
import { findSecret } from "../core/vault.mjs";

const auditPath = () => join(caniveteConfigDir(), "services-audit.jsonl");
const runtimePath = () => servicesPath();

function readRuntime() {
  try {
    const raw = JSON.parse(readFileSync(runtimePath(), "utf8"));
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.services) ? raw.services : [];
    return list.map((s) => normalizeService(s).service).filter(Boolean);
  } catch { return []; }
}

async function writeRuntime(list) {
  mkdirSync(dirname(runtimePath()), { recursive: true });
  await atomicWriteFile(runtimePath(), JSON.stringify({ version: 1, services: list }, null, 2) + "\n", "utf8");
}

function readVault() {
  try {
    const p = join(caniveteConfigDir(), "secrets.json");
    const raw = JSON.parse(readFileSync(p, "utf8"));
    return Array.isArray(raw) ? raw : Array.isArray(raw?.secrets) ? raw.secrets : [];
  } catch { return []; }
}

const SEED = [
  { name: "github", type: "cli", command: "gh", notes: "gh CLI do dono (contas via gh auth); token nunca ecoado" },
  { name: "codespaces", type: "cli", command: "gh", notes: "ciclo de vida via cv_codespace_*; arquivos persistem, processos não" },
  { name: "docker", type: "cli", command: "docker" },
  { name: "tailscale", type: "cli", command: "tailscale" },
  { name: "adb", type: "cli", command: "adb", notes: "Android do dono via cv_android_*" },
  { name: "supabase", type: "cloud", envRefs: ["env:SUPABASE_ACCESS_TOKEN"], notes: "migrar o token p/ vault: cv_secrets set" },
  { name: "render", type: "cloud", envRefs: ["env:RENDER_API_KEY"] },
  { name: "e2b", type: "cloud", envRefs: ["env:E2B_API_KEY"] },
  { name: "browserapi", type: "cloud", envRefs: ["env:BROWSERAPI_KEY"] },
  { name: "mcp-colab-cli", type: "mcp", command: "/root/Colab-MCP/.venv/bin/colab-cli-mcp", origin: "config Codex/OpenCode (host)", notes: "Colab via MCP já configurado no host; daemon tork pode não executar se /root sem acesso" },
  { name: "mcp-sentry", type: "mcp", origin: "config OpenCode (host)", notes: "comando gerido pelo host; registre com add p/ chamar daqui" },
  { name: "mcp-cloudflare", type: "mcp", origin: "config OpenCode (host)", notes: "comando gerido pelo host; registre com add p/ chamar daqui" },
  { name: "mcp-kaggle", type: "mcp", origin: "config OpenCode (host)", notes: "comando gerido pelo host; registre com add p/ chamar daqui" },
];

const looksSecret = (s) => typeof s === "string" && (s.length > 120 || /\b(sk-|ghp_|gho_|ghu_|eyJ|AKIA)/.test(s));
const cleanArgs = (arr) => (Array.isArray(arr) ? arr.map(String).filter((a) => !looksSecret(a)).slice(0, 12) : []);

function discoverMcpConfigs() {
  const out = [];
  const seen = new Set();
  const push = (svc) => {
    if (!svc.name || seen.has(svc.name)) return;
    seen.add(svc.name);
    out.push(svc);
  };
  for (const p of ["/root/.config/opencode/opencode.json", "/home/tork/.config/opencode/opencode.json"]) {
    try {
      const d = JSON.parse(readFileSync(p, "utf8"));
      const servers = (d.mcp && d.mcp.servers) || {};
      for (const [name, cfg] of Object.entries(servers)) {
        let command = "", args = [];
        if (Array.isArray(cfg?.command)) [command, ...args] = cfg.command.map(String);
        else if (typeof cfg?.command === "string") { command = cfg.command; args = cleanArgs(cfg.args); }
        push({ name: `mcp-${String(name).toLowerCase()}`, type: "mcp", ...(command ? { command } : {}), args: cleanArgs(args), origin: p, envRefs: [] });
      }
    } catch {}
  }
  for (const p of ["/home/tork/.codex/config.toml", "/root/.codex/config.toml"]) {
    try {
      const txt = readFileSync(p, "utf8");
      let cur = null;
      for (const line of txt.split("\n")) {
        const sec = line.match(/^\[mcp_servers\.([A-Za-z0-9_-]+)\]\s*$/);
        if (sec) { cur = { name: `mcp-${sec[1].toLowerCase()}`, type: "mcp", origin: p, envRefs: [] }; push(cur); continue; }
        if (line.startsWith("[")) { cur = null; continue; }
        if (!cur) continue;
        const cmd = line.match(/^command\s*=\s*"([^"]+)"/);
        const args = line.match(/^args\s*=\s*\[([^\]]*)\]/);
        if (cmd) cur.command = cmd[1];
        if (args) cur.args = cleanArgs([...args[1].matchAll(/"([^"]*)"/g)].map((m) => m[1]));
      }
    } catch {}
  }
  try {
    const d = JSON.parse(readFileSync("/root/.claude.json", "utf8"));
    for (const name of Object.keys(d.mcpServers || {})) push({ name: `mcp-${String(name).toLowerCase()}`, type: "mcp", origin: "/root/.claude.json", envRefs: [] });
  } catch {}
  return out;
}

function allServices() {
  return mergeServices([...SEED, ...discoverMcpConfigs()], readRuntime().map((s) => ({ ...s, origin: "runtime" })));
}

function binExists(cmd) {
  if (!cmd) return false;
  if (cmd.startsWith("/") || cmd.startsWith("./")) return existsSync(cmd);
  const dirs = String(process.env.PATH || "/usr/bin:/bin").split(":");
  return dirs.some((d) => { try { return existsSync(join(d, cmd)); } catch { return false; } });
}

async function probeOne(s) {
  const t0 = Date.now();
  const base = { name: s.name, type: s.type, enabled: s.enabled !== false };
  try {
    if (s.type === "mcp" || s.command) {
      if (!s.command) return { ...base, ok: false, detail: "sem comando configurado (só nome descoberto)", ms: 0 };
      if (!binExists(s.command)) return { ...base, ok: false, detail: `binário não encontrado: ${s.command}`, ms: Date.now() - t0 };
      base.detail = `binário ok: ${s.command}`;
      if (s.name === "github" || s.name === "codespaces") {
        const r = await exec("gh", ["auth", "status"], { timeout: 15000 });
        const txt = `${r.so || ""}\n${r.se || ""}`.replace(/gh[posu]_[A-Za-z0-9_]+/g, "***");
        const okAcc = [...txt.matchAll(/Logged in to github\.com account ([A-Za-z0-9-]+)/g)].map((m) => `${m[1]}(ok)`);
        const badAcc = [...txt.matchAll(/Failed to log in to github\.com account ([A-Za-z0-9-]+)/g)].map((m) => `${m[1]}(inválido)`);
        base.detail = `gh (${process.env.HOME || "?"}): ${[...okAcc, ...badAcc].join(", ") || "sem contas visíveis p/ este usuário do daemon"}`;
        base.ok = okAcc.length > 0;
        return { ...base, ms: Date.now() - t0 };
      } else if (s.name === "docker") {
        const r = await exec("docker", ["ps", "--format", "{{.Names}} {{.Status}}"], { timeout: 15000 });
        base.detail = r.code === 0 ? `containers: ${(r.so || "").trim().split("\n").filter(Boolean).slice(0, 5).join("; ") || "(nenhum)"}` : `docker sem resposta: ${String(r.se || r.so || "").trim().split("\n")[0].slice(0, 120)}`;
        base.ok = r.code === 0;
        return { ...base, ms: Date.now() - t0 };
      } else if (s.name === "tailscale") {
        const r = await exec("tailscale", ["status", "--json"], { timeout: 10000 });
        base.detail = r.code === 0 ? "tailscale respondeu" : "tailscale sem resposta";
      } else if (s.name === "adb") {
        const r = await exec("adb", ["devices"], { timeout: 15000 });
        const n = ((r.so || "").match(/^device$/gm) || []).length;
        base.detail = `adb: ${n} device(s)`;
      }
      return { ...base, ok: true, ms: Date.now() - t0 };
    }
    if (s.type === "http" && s.url) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 4000);
      try {
        const res = await fetch(s.url, { signal: ac.signal });
        return { ...base, ok: res.status < 500, detail: `HTTP ${res.status}`, ms: Date.now() - t0 };
      } finally { clearTimeout(timer); }
    }
    if (Array.isArray(s.envRefs) && s.envRefs.length) {
      const vault = readVault();
      const parts = s.envRefs.map((ref) => {
        if (ref.startsWith("env:")) return `${ref}=${process.env[ref.slice(4)] ? "presente" : "ausente"}`;
        if (ref.startsWith("vault:")) return `${ref}=${findSecret(vault, ref.slice(6)) ? "presente" : "ausente"}`;
        return ref;
      });
      base.detail = parts.join(", ");
      base.ok = s.envRefs.some((ref) => (ref.startsWith("env:") && process.env[ref.slice(4)]) || (ref.startsWith("vault:") && findSecret(vault, ref.slice(6))));
      return { ...base, ms: Date.now() - t0 };
    }
    return { ...base, ok: false, detail: "sem comando/url/refs para sondar", ms: Date.now() - t0 };
  } catch (e) {
    return { ...base, ok: false, detail: String(e && e.message ? e.message : e).slice(0, 160), ms: Date.now() - t0 };
  }
}

function resolveChildEnv(s) {
  const env = { ...process.env };
  const vault = readVault();
  for (const ref of (Array.isArray(s.envRefs) ? s.envRefs : [])) {
    if (ref.startsWith("vault:")) {
      const e = findSecret(vault, ref.slice(6));
      if (e) env[`SECRET_${ref.slice(6).toUpperCase().replace(/[^A-Z0-9]/g, "_")}`] = e.value;
    }
    if (ref.startsWith("env:")) {
      const k = ref.slice(4);
      if (process.env[k] !== undefined) env[k] = process.env[k];
    }
  }
  return env;
}

function mcpCall(s, tool, args, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const child = spawn(s.command, Array.isArray(s.args) ? s.args : [], { env: resolveChildEnv(s), stdio: ["pipe", "pipe", "pipe"] });
    let buf = "", errBuf = "", done = false;
    const timer = setTimeout(() => finish({ error: `timeout ${timeoutMs}ms em ${s.name}` }), timeoutMs);
    function finish(v) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.kill("SIGKILL"); } catch {}
      resolve(v);
    }
    const send = (obj) => { try { child.stdin.write(JSON.stringify(obj) + "\n"); } catch {} };
    child.stderr.on("data", (d) => { errBuf = (errBuf + d).slice(-2000); });
    child.on("error", (e) => finish({ error: String(e.message || e) }));
    child.on("close", (code) => { if (!done) finish({ error: `serviço encerrou (exit ${code}) ${errBuf.trim().slice(0, 200)}` }); });
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
          send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args || {} } });
        } else if (msg.id === 2) {
          finish(msg.error ? { error: JSON.stringify(msg.error).slice(0, 500) } : { result: msg.result });
        }
      }
    });
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "canivete-services", version: "1.0.0" } } });
  });
}

function audit(rec) {
  try {
    mkdirSync(dirname(auditPath()), { recursive: true });
    appendFileSync(auditPath(), JSON.stringify({ ts: new Date().toISOString(), ...rec }) + "\n", "utf8");
  } catch {}
}

reg("cv_services", {
  description: "Serviços externos (fluxo completo): list descobre configs+registro, probe testa cada um, add/remove registra, call invoca tool de MCP externo com timeout+auditoria. Segredo só por referência env:/vault:. Ex: {action:\"probe\"} {action:\"call\",name:\"mcp-colab-cli\",tool:\"...\",arguments:{}}.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "probe", "add", "remove", "call"], default: "list" },
      name: { type: "string", description: "nome do serviço (add/remove/call)" },
      type: { type: "string", enum: ["mcp", "cli", "http", "ssh", "db", "cloud", "browser", "other"], description: "tipo (add)" },
      command: { type: "string", description: "binário do serviço (add)" },
      args: { type: "array", items: { type: "string" }, description: "argumentos do binário (add)" },
      url: { type: "string", description: "endpoint HTTP (add/probe)" },
      host: { type: "string", description: "host ssh/db (add)" },
      envRefs: { type: "array", items: { type: "string" }, description: "refs env:NAME ou vault:nome (add)" },
      notes: { type: "string" },
      tool: { type: "string", description: "tool do MCP externo (call)" },
      arguments: { type: "object", description: "argumentos da tool externa (call)" },
      timeoutMs: { type: "number", description: "timeout do call (default 30000, máx 120000)" },
    },
    required: [],
  },
  run: async (a = {}) => {
    const t0 = Date.now();
    const action = a.action || "list";
    try {
      if (action === "list" || action === "probe") {
        const services = allServices();
        const probes = action === "probe" ? await Promise.all(services.map((s) => probeOne(s))) : [];
        const byName = new Map(probes.map((p) => [p.name, p]));
        const pub = services.map((s) => servicePublic({ ...s, probe: byName.get(s.name) || undefined }));
        const okCount = probes.filter((p) => p.ok).length;
        return devOut({
          summary: action === "probe"
            ? `${pub.length} serviço(s), ${okCount} ok na sondagem — registro em ${runtimePath()}`
            : `${pub.length} serviço(s) configurados/descobertos — probe p/ testar todos`,
          data: { action, services: pub, ...(action === "probe" ? { probe: { ok: okCount, total: probes.length } } : {}) },
          telemetry: { execution_time_ms: Date.now() - t0 },
        });
      }
      if (action === "add") {
        const { service, error } = normalizeService({ name: a.name, type: a.type, command: a.command, args: a.args, url: a.url, host: a.host, envRefs: a.envRefs, notes: a.notes });
        if (error) return devOut({ status: "error", summary: error, data: { action }, telemetry: { execution_time_ms: Date.now() - t0 } });
        if (!service.command && !service.url && !service.host && !(service.envRefs || []).length)
          return devOut({ status: "error", summary: "add exige command, url, host ou envRefs — serviço sem como conectar não entra no fluxo", data: { action, name: service.name }, telemetry: { execution_time_ms: Date.now() - t0 } });
        const list = readRuntime().filter((s) => s.name !== service.name);
        list.push(service);
        await writeRuntime(list);
        audit({ action: "add", service: service.name, type: service.type });
        return devOut({ summary: `serviço registrado: ${service.name} (${service.type}) — rode probe p/ validar`, data: { action, service: servicePublic(service) }, telemetry: { execution_time_ms: Date.now() - t0 } });
      }
      if (action === "remove") {
        const name = serviceName(a.name);
        if (!name) return devOut({ status: "error", summary: "remove exige name válido", data: { action }, telemetry: { execution_time_ms: Date.now() - t0 } });
        const list = readRuntime();
        const next = list.filter((s) => s.name !== name);
        if (next.length === list.length) return devOut({ status: "error", summary: `"${name}" não está no registro editável (seed/descoberto não remove; use add p/ sobrescrever runtime)`, data: { action, name }, telemetry: { execution_time_ms: Date.now() - t0 } });
        await writeRuntime(next);
        audit({ action: "remove", service: name });
        return devOut({ summary: `serviço removido do registro: ${name}`, data: { action, name }, telemetry: { execution_time_ms: Date.now() - t0 } });
      }
      if (action === "call") {
        const name = serviceName(a.name);
        const svc = name ? allServices().find((s) => s.name === name) : null;
        if (!svc) return devOut({ status: "error", summary: `serviço "${a.name || ""}" não encontrado — cv_services list`, data: { action }, telemetry: { execution_time_ms: Date.now() - t0 } });
        if (!svc.command) return devOut({ status: "error", summary: `serviço "${svc.name}" sem command — call só p/ MCP stdio registrado`, data: { action, name: svc.name }, telemetry: { execution_time_ms: Date.now() - t0 } });
        if (!a.tool) return devOut({ status: "error", summary: "call exige tool do MCP externo", data: { action, name: svc.name }, telemetry: { execution_time_ms: Date.now() - t0 } });
        const timeoutMs = Math.min(Math.max(Number(a.timeoutMs) || 30000, 1000), 120000);
        const started = Date.now();
        const res = await mcpCall(svc, String(a.tool), a.arguments || {}, timeoutMs);
        const ms = Date.now() - started;
        audit({ action: "call", service: svc.name, tool: String(a.tool), ok: !res.error, ms, argKeys: Object.keys(a.arguments || {}) });
        if (res.error) return devOut({ status: "error", summary: `call ${svc.name}.${a.tool} falhou (${ms}ms): ${res.error}`, data: { action, name: svc.name, tool: String(a.tool) }, telemetry: { execution_time_ms: Date.now() - t0 } });
        return devOut({ summary: `call ${svc.name}.${a.tool} ok (${ms}ms) — auditado sem valores`, data: { action, name: svc.name, tool: String(a.tool), result: trimOut(JSON.stringify(res.result), 8000) }, telemetry: { execution_time_ms: Date.now() - t0 } });
      }
    } catch (e) {
      return devOut({ status: "error", summary: `serviços falhou: ${String(e && e.message ? e.message : e).slice(0, 240)}`, data: { action }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    return devOut({ status: "error", summary: `action "${action}" inválida — use list|probe|add|remove|call`, data: { action }, telemetry: { execution_time_ms: Date.now() - t0 } });
  },
});
