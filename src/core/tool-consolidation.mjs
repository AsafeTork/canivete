// id: consol — consolidação: catálogo público + aliases legados ocultos
// Public MCP surface: a small set of task-shaped tools over the existing executors.
// Legacy definitions stay callable for compatibility but are hidden from tools/list.
import { TOOLS, reg, out } from "../lib/ctx.mjs";

const clone = (value) => JSON.parse(JSON.stringify(value ?? {}));
const LEGACY_TO_PUBLIC = Object.create(null);

function remapResult(value) {
  if (typeof value === "string") {
    return value.replace(/\bcv_[a-z0-9_]+\b/g, (name) => LEGACY_TO_PUBLIC[name] || name);
  }
  if (Array.isArray(value)) return value.map(remapResult);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "tool" && typeof item === "string") out[key] = LEGACY_TO_PUBLIC[item] || item;
    else out[key] = remapResult(item);
  }
  return out;
}

function setPublic(name, value) {
  const t = TOOLS.get(name);
  if (t) t.public = value;
}

function variantBranch(variant) {
  const tool = TOOLS.get(variant.source);
  if (!tool) return null;
  const schema = clone(tool.inputSchema);
  const properties = { ...(schema.properties || {}) };
  for (const key of variant.omit || []) delete properties[key];
  for (const [from, to] of Object.entries(variant.rename || {})) {
    if (Object.hasOwn(properties, from)) {
      properties[to] = properties[from];
      delete properties[from];
    }
  }
  const required = (schema.required || []).map((key) => variant.rename?.[key] || key).filter((key) => !(variant.omit || []).includes(key));
  return { action: variant.action, properties, required };
}

// Schema achatado: um objeto com `action` enum + união das propriedades. O oneOf antigo
// repetia tabId/tab/profile em cada variante (cv_owner_inspect: 2,5KB → 1,4KB). A validação
// por ação continua no run via requiredByAction — nada de capacidade perdida.
function mergeProp(a, b) {
  const out = { ...a };
  if (b.type && !out.type) out.type = b.type;
  if (Array.isArray(a.enum) && Array.isArray(b.enum)) out.enum = [...new Set([...a.enum, ...b.enum])];
  else if (Array.isArray(a.enum) !== Array.isArray(b.enum)) delete out.enum;
  if (JSON.stringify(a.default) !== JSON.stringify(b.default)) delete out.default;
  if (!out.description && b.description) out.description = b.description;
  return out;
}

function flatVariants(actionField, variants) {
  const props = {};
  const actions = [];
  const requiredByAction = new Map();
  for (const variant of variants) {
    const branch = variantBranch(variant);
    if (!branch) continue;
    actions.push(branch.action);
    requiredByAction.set(branch.action, branch.required);
    for (const [key, value] of Object.entries(branch.properties)) {
      props[key] = props[key] ? mergeProp(props[key], value) : value;
    }
  }
  const actionProp = { type: "string", enum: actions };
  return { schema: { type: "object", properties: { [actionField]: actionProp, ...props }, required: [actionField] }, requiredByAction };
}

function addComposite({ name, description, actionField = "action", variants, mapArgs = {}, onRun }) {
  const available = variants.filter((v) => TOOLS.has(v.source));
  if (!available.length) return;
  const runners = new Map(available.map((v) => [v.source, TOOLS.get(v.source)?._run]));
  for (const v of available) {
    setPublic(v.source, false);
    LEGACY_TO_PUBLIC[v.source] = name;
  }
  const { schema, requiredByAction } = flatVariants(actionField, available);
  reg(name, {
    description,
    inputSchema: schema,
    run: async (args = {}) => {
      const action = String(args[actionField] || "");
      const variant = available.find((v) => v.action === action);
      if (!variant) return out(`ação inválida em ${name}: ${action || "(vazia)"}. Escolha: ${available.map((v) => v.action).join(" | ")}.`, true);
      const missing = (requiredByAction.get(action) || []).filter((key) => args[key] === undefined);
      if (missing.length) return out(`${name} action=${action}: faltam ${missing.join(", ")}.`, true);
      if (!TOOLS.has(variant.source)) return out(`${name}: action=${action} está desligada nas preferências do Canivete.`, true);
      const runner = runners.get(variant.source);
      if (!runner) return out(`${name}: executor indisponível para action=${action}.`, true);
      const callArgs = { ...args };
      delete callArgs[actionField];
      for (const [from, to] of Object.entries(variant.rename || {})) {
        if (Object.hasOwn(callArgs, to)) { callArgs[from] = callArgs[to]; delete callArgs[to]; }
      }
      for (const key of variant.omit || []) delete callArgs[key];
      const mapped = mapArgs[variant.source];
      const result = onRun
        ? await onRun({ variant, args: callArgs, runner })
        : await runner(mapped ? mapped(callArgs) : callArgs);
      return remapResult(result);
    },
  });
}

function addAlias({ name, source, description, inputSchema }) {
  const original = TOOLS.get(source);
  if (!original) return;
  setPublic(source, false);
  LEGACY_TO_PUBLIC[source] = name;
  reg(name, {
    description: description || original.description,
    inputSchema: inputSchema || original.inputSchema,
    run: async (args) => TOOLS.has(source)
      ? remapResult(await original._run(args || {}))
      : out(`${name} está desligada nas preferências do Canivete.`, true),
  });
}

function markHidden(names, publicName) {
  for (const name of names) {
    if (!TOOLS.has(name)) continue;
    setPublic(name, false);
    LEGACY_TO_PUBLIC[name] = publicName;
  }
}

export function installConsol() {
  addComposite({
    name: "cv_file_read",
    description: "Lê um arquivo, lista uma árvore ou encontra arquivos/trechos. Escolha action; para alterar conteúdo use cv_file_write; para comandos use cv_bash.",
    variants: [
      { action: "read", source: "cv_read", rename: { filePath: "path" } },
      { action: "tree", source: "cv_list" },
      { action: "search_files", source: "cv_glob" },
      { action: "search_text", source: "cv_grep" },
    ],
  });
  addComposite({
    name: "cv_file_write",
    description: "Cria ou troca o conteúdo de um arquivo. Escolha action=write para criar/sobrescrever ou action=replace para uma troca textual. Para patch de código use cv_code_edit.",
    variants: [
      { action: "write", source: "cv_write", rename: { filePath: "path" } },
      { action: "replace", source: "cv_edit", rename: { filePath: "path" } },
    ],
  });

  addComposite({
    name: "cv_lookup",
    description: "Consulta uma fonte pública. Escolha source; os campos necessários mudam conforme a fonte (câmbio, CEP, CNPJ, IP, clima, GitHub ou npm).",
    actionField: "source",
    variants: [
      { action: "currency", source: "cv_currency" },
      { action: "cep", source: "cv_cep" },
      { action: "cnpj", source: "cv_cnpj" },
      { action: "ipinfo", source: "cv_ipinfo" },
      { action: "weather", source: "cv_weather" },
      { action: "github", source: "cv_github" },
      { action: "npm", source: "cv_npm" },
    ],
  });

  addComposite({
    name: "cv_browser_read",
    description: "Abre uma página no Chrome headless e lê seu conteúdo. detail=summary retorna texto e links; detail=full extrai tabelas, formulários, listas e metadados. Use snapshot para achar controles e cv_browser_act para agir.",
    actionField: "detail",
    variants: [
      { action: "summary", source: "cv_browser_navigate", omit: ["extract"] },
      { action: "full", source: "cv_browser_extract" },
    ],
  });
  addComposite({
    name: "cv_browser_capture",
    description: "Captura a página headless como imagem/PDF ou mede contraste. Escolha action; screencast com sequência de ações continua em cv_browser_screencast.",
    actionField: "action",
    variants: [
      { action: "screenshot", source: "cv_browser_screenshot" },
      { action: "pdf", source: "cv_browser_pdf" },
      { action: "contrast", source: "cv_browser_contrast" },
    ],
  });

  addComposite({
    name: "cv_owner_inspect",
    description: "Chrome logado: overview {tab,goal} acha alvos; read lê texto; snapshot {find} detalha; screencast captura sequência de quadros (animação/gesto); tabs/status só se necessário.",
    variants: [
      { action: "status", source: "cv_ubrowser_status" },
      { action: "tabs", source: "cv_ubrowser_tabs" },
      { action: "read", source: "cv_ubrowser_read" },
      { action: "snapshot", source: "cv_ubrowser_snapshot" },
      { action: "overview", source: "cv_ubrowser_overview" },
      { action: "screenshot", source: "cv_ubrowser_shot" },
      { action: "screencast", source: "cv_ubrowser_screencast" },
    ],
  });
  addAlias({ name: "cv_owner_act", source: "cv_ubrowser_act", description: "Age sem roubar foco: goto {url,snap:true,goal} retorna alvos; click/fill mostram efeito. Reuse abas do grupo; feche as concluídas (limite soft 12 — o retorno avisa ao passar). CDP genérico não entrega eventos (screencastFrame): sequência de quadros da aba logada é inspect {action:\"screencast\"}." });
  addAlias({ name: "cv_owner_alerts", source: "cv_ubrowser_alerts", description: "Lê e consome alertas pendentes da sessão Chrome do dono." });

  addComposite({
    name: "cv_android_inspect",
    description: "Consulta o Android conectado: estado, hierarquia da tela, captura, abas do Chrome (CDP) ou sequência de quadros de uma aba. Escolha action. Para parear use cv_android_connect; para tocar ou digitar use cv_android_act.",
    variants: [
      { action: "status", source: "cv_adb_status" },
      { action: "extract", source: "cv_adb_extract" },
      { action: "screen", source: "cv_adb_screen" },
      { action: "tabs", source: "cv_adb_tabs" },
      { action: "screencast", source: "cv_adb_screencast" },
    ],
  });
  addAlias({ name: "cv_android_connect", source: "cv_adb_connect", description: "Pareia/conecta ADB por Wi-Fi e salva o perfil. action qr gera QR na tela do PC p/ escanear no celular (pareamento automático via mDNS); sem device, alarma o dono." });
  addAlias({ name: "cv_android_act", source: "cv_adb_act", description: "Age no Android conectado: toque, texto, teclas, operações de app e CDP do Chrome do celular (act {action:\"cdp\",method,params,tab} e {action:\"evaluate\",js,tab})." });

  addComposite({
    name: "cv_codespace_status",
    description: "Consulta contas e Codespaces ou confere o resultado de um login. Escolha action=list ou action=login_status.",
    variants: [
      { action: "list", source: "cv_codespace_list" },
      { action: "login_status", source: "cv_codespace_login_status" },
    ],
  });
  addComposite({
    name: "cv_codespace_lifecycle",
    description: "Cria, para ou apaga um Codespace. Escolha action; para comandos use cv_codespace_exec.",
    variants: [
      { action: "create", source: "cv_codespace_create" },
      { action: "stop", source: "cv_codespace_stop" },
      { action: "delete", source: "cv_codespace_delete" },
    ],
  });

  addComposite({
    name: "cv_code_inspect",
    description: "Entende o código do projeto: arquitetura, causa provável ou impacto de uma mudança. Escolha action.",
    variants: [
      { action: "architecture", source: "cv_get_architecture_summary" },
      { action: "issue", source: "cv_investigate_issue" },
      { action: "impact", source: "cv_analyze_change_impact" },
    ],
  });
  addComposite({
    name: "cv_code_edit",
    description: "Altera código. Escolha action=diff para unified diff ou action=semantic para patch AST validado.",
    variants: [
      { action: "diff", source: "cv_apply_patch" },
      { action: "semantic", source: "cv_apply_semantic_patch" },
    ],
  });
  addComposite({
    name: "cv_code_verify",
    description: "Verifica o projeto ou uma UI. Escolha action=tests para executar testes direcionados ou action=ui para inspecionar estado HTTP.",
    variants: [
      { action: "tests", source: "cv_execute_targeted_tests" },
      { action: "ui", source: "cv_inspect_ui_state" },
    ],
  });

  // The two discovery tools cover the same live catalogue: query searches, no query lists.
  for (const name of ["cv_tools_info", "cv_find_tools"]) markHidden([name], "cv_help");
  reg("cv_help", {
    description: "Ajuda do Canivete. Sem query lista capacidades por categoria; com query encontra a tool certa. detail=true mostra parâmetros e schema.",
    inputSchema: { type: "object", properties: {
      query: { type: "string", description: "Palavras do que você quer fazer; opcional para listar categorias." },
      limit: { type: "integer", minimum: 1, maximum: 20, default: 8 },
      detail: { type: "boolean", default: false },
    }, required: [] },
    run: async ({ query, limit, detail } = {}) => {
      const source = TOOLS.get(query ? "cv_find_tools" : "cv_tools_info");
      return remapResult(await source._run(query ? { query, limit, detail } : { detail }));
    },
  });

  for (const name of ["cv_question", "cv_plan"]) setPublic(name, false);

  // Optional parallel task tools are also consolidated, without changing their executor.
  addAlias({ name: "cv_task_start", source: "cv_task", description: "Inicia uma tarefa de subagente. Use cv_task_progress para acompanhar, cv_task_mailbox para mensagens e cv_task_delete para remover." });
  addComposite({
    name: "cv_task_progress",
    description: "Acompanha subagentes: modelos, status, espera, geração parcial e notificações. Escolha action.",
    variants: [
      { action: "models", source: "cv_list_models" },
      { action: "status", source: "cv_task_status" },
      { action: "wait", source: "cv_task_wait" },
      { action: "tail", source: "cv_task_tail" },
      { action: "notifications", source: "cv_task_notifications" },
    ],
  });
  addComposite({
    name: "cv_task_mailbox",
    description: "Troca mensagens com subagentes: envia, lê e espreita a mailbox. Escolha action; recv esvazia a caixa.",
    variants: [
      { action: "send", source: "cv_task_send" },
      { action: "recv", source: "cv_task_recv" },
      { action: "peek", source: "cv_task_peek" },
    ],
  });
  if (TOOLS.has("cv_task_delete")) {
    const d = TOOLS.get("cv_task_delete");
    d.public = true;
  }
}

export { LEGACY_TO_PUBLIC };
