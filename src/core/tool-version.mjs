// id: tool-hash — hash estável do catálogo público p/ list_changed
// Hash estável do catálogo público — usado para avisar clientes MCP (Codex/claude)
// que a lista de tools mudou sem precisar reiniciar a sessão.
import { createHash } from "node:crypto";

export function toolsHashOf(tools) {
  // Inclui descrição + schema: ação nova num enum existente (ex.: screencast no
  // cv_owner_inspect) TEM que mudar o hash, senão cliente nenhum é avisado.
  const parts = [...tools.entries()]
    .filter(([, t]) => t && t.public !== false)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([n, t]) => `${n}\n${t.description || ""}\n${JSON.stringify(t.inputSchema || {})}`);
  return createHash("sha1").update(parts.join("\n---\n")).digest("hex").slice(0, 12);
}
