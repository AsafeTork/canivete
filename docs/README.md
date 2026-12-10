# docs — central de documentação do Canivete

> id: doc-idx · o que faz: índice único — cada doc aqui tem 1 assunto, 1 dono e link pros vizinhos.

## Índice

| Doc | Assunto | Quando ler |
|---|---|---|
| [`SKILL.md`](SKILL.md) | guia rápido do agente (rotas, regras operacionais, atalhos) | sempre, no boot |
| [`TOOLS.md`](TOOLS.md) | catálogo público de tools (gerado por `scripts/gen-catalog.mjs`) | ao descobrir ferramenta nova |
| [`AGENTE-AUTONOMO.md`](AGENTE-AUTONOMO.md) | perfil autônomo, vault, serviços, desktop, ADB e reversa | ao mexer em permissão/segredo/desktop |
| [`BENCH.md`](BENCH.md) | benchmark registrado + como rodar (`npm run bench`) | ao medir regressão de formato |
| [`UBROWSER-EFICIENCIA.md`](UBROWSER-EFICIENCIA.md) | eficiência do Chrome logado (snapshot/overview/pool) | ao mexer em `extension/content.js` |
| [`UX-EXTENSAO.md`](UX-EXTENSAO.md) | UX da extensão (popup, overlay, grupos) | ao mexer na extensão |
| [`DESIGN.md`](DESIGN.md) | SPEC visual Canivete (Ácido-Noir) | ao mexer em painel/extension UI |

## Convenções (valem p/ todo o repo)

- **Raiz enxuta:** só código de produto, config e pastas de sistema. Scripts avulsos e artefatos de trabalho vão em `artefatos/` (mídia/dados gerados) e `tools-local/` (utilitários locais) — nunca soltos na raiz.
- **Um assunto por arquivo**, em PT-BR, com cabeçalho no topo:
  `// id: <modulo-curto> — <o que faz em 1 frase>` seguido das ENV relevantes.
  Arquivo com shebang mantém `#!/usr/bin/env node` na linha 1 — o `id:` vem depois.
  Arquivo >900 linhas deve ser dividido em módulos nomeados curtos.
- **Nomes curtos e claros:** variável/função/arquivo só com o necessário p/ entender
  (sem prefixo redundante); tool pública renomeada é breaking — fica como alias.
- **Docs de camada:** `test/` é o único lugar de teste; `pesquisa/` guarda dossiês
  datados; `evidencia/` guarda capturas datadas.
- **Saída enxuta:** tool raramente devolve >6k chars; o resto é capado com
  `trimOut`/limites declarados — nunca despejar dump cru no contexto do agente.
- **Erro localizável:** toda falha carrega `arquivo:linha` (stack) e, quando houver,
  o `id:` do cabeçalho do módulo — o teste genérico (`test/run.mjs`) traduz stack em
  `módulo (id) linha N` em vez de exigir nome de arquivo de quem chamou.
- **Testes:** `npm test` roda o runner genérico (`test/run.mjs`, snapshot puros +
  smoke); `npm run test:all` soma a suíte simulada; `--speed` cronometra por teste.
  Suíte nova declara `export const tests = [{label, fn}]` — sem nomear arquivo em
  nenhum lugar de chamada.
- **Backlog declarado** (auditoria 2026-12-09): quebrar `content.js` (3724L),
  `tasks.mjs` (1814L), `background.js` (1602L), `tools-owner.mjs` (1159L) e
  `desktop-cursor.py` (1008L) nos módulos da tabela de auditoria; pool do snapshot
  segue 120 fixo de propósito (paginação honesta vence o atalho).

## Onde fica o quê

```
src/core/      núcleo puro (sem I/O): rpc, snapshot, risk, taxonomia
src/lib/       tools e pontes (com I/O): owner, browser, adb, desktop…
extension/     MV3 do Chrome logado (background/content/mon-hook)
test/          snapshot puro + smoke + bench (npm test roda os dois primeiros)
scripts/       geradores de catálogo/ícones e preview
systemd/       units do usuário (updater)
config/        allowlists de modelos
artefatos/     mídia e dados gerados (fora do produto)
tools-local/   utilitários locais avulsos
```
