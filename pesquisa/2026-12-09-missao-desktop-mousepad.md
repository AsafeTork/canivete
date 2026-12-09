# Missão desktop — documento real via GUI (Mousepad + cv_desktop)

- **Data:** 2026-12-09 · **App:** Mousepad (X11 `:0`, XFCE) · **Alvo:** `/home/tork/relatorio-pc`
- **Resultado:** arquivo criado 100% pela interface (digitação na janela + salvar pelo diálogo), conferido no disco no fim.
- **Regras cumpridas:** nenhuma action de cursor real (`click/move/drag/scroll` físicos) foi usada — só `status/windows/activate/snapshot/pointer` (passivos), `type/key` (teclado) e `vcursor-click` (sintético). O arquivo-alvo **não** foi criado/editado por escrita direta em disco; o disco foi usado só para verificar depois. Só foram fechadas as janelas do Mousepad abertas nesta missão.

## Acesso às tools

`cv_desktop` não apareceu no catálogo Code Mode desta sessão; usei o MCP direto em `http://127.0.0.1:19423/mcp` (header `x-token`) via helper Python `/tmp/opencode/mcp_call.py`, roteado por `cv_bash` — mesmo caminho da missão anterior (`pesquisa/2026-12-09-reversa-xeyes.md`). Schema conferido via `cv_help {query:"cv_desktop", detail:true}`.

**Falha inicial minha (declarada):** as 4 primeiras chamadas paralelas (`status/windows/pointer/vcursor-status`) levaram `timeout:60`, interpretado em ms — todas morreram com timeout de ~1s, 0 chars. Repetidas com timeout adequado, funcionaram. O agente principal também relatou falhas transitórias do helper no mesmo período (provável restart do daemon).

## Baseline e abertura (1ª tentativa)

- Baseline do dono (antes de abrir qualquer coisa): 3 janelas — `xfce4-panel` (`0x00c00003`, 0,0,40×1080), `Área de trabalho` (`0x00e0001f`, 1920×1080), `Lite Terminal` (`0x02800007`, 40,0,1880×1080, ativa). Cursor real em (544,725); vcursor oculto em (960,540).
- `DISPLAY=:0 setsid nohup mousepad >/tmp/mousepad-missao.log 2>&1 &` → PID **825765**. Poll via `windows` (1ª sondagem): `0x03600007`, x=44 y=68 w=1068 h=600, título “Sem título 1 - Mousepad” (4 janelas).
- `activate {window:"Mousepad"}` → “janela ativada: Sem título 1 - Mousepad”. Snapshot `/tmp/canivete-snap-mxgq02d9.jpg` (26287B, 182ms): editor vazio, cursor na linha 1. Cursor real inalterado (544,725).

## Falha de digitação nº 1 — `\n` do `type` não vira Enter

Digitei o texto em 3 trechos com `\n` no JSON. As 3 chamadas retornaram `type ok`, janela ativa `*Sem título 1 - Mousepad`, mas o snapshot (`/tmp/canivete-snap-mxgq0bi2.jpg`, 48255B) mostrou **tudo numa linha só, concatenado** (“…(so socket X11)Achado 2: …”), com scroll horizontal. Os `\n` se perderam no caminho (helper → JSON → `xdotool type`) nesta stack.

**Correção aplicada:** limpei o buffer pela própria GUI (`activate` + `key ctrl+a` + `key Delete`, snapshot `/tmp/canivete-snap-mxgq0h3y.jpg` confirmando vazio) e passei a digitar **linha a linha**: `type` da linha + `key Return`.

## Falha de foco — linhas digitadas no Lite Terminal

Na redigitação em cadeia longa (sem `activate` imediato), o foco havia saído do Mousepad: as 14 chamadas retornaram janela ativa **Lite Terminal**. As linhas foram para a janela/sessão do dono no terminal — **não para o Mousepad** (título permaneceu “Sem título 1”, sem asterisco). O dono estava assistindo ao próprio terminal e o cursor real variava durante a missão (544,725 → 431,792 → 375,295 → 852,723), coerente com uso físico simultâneo do mouse e troca de foco para o Lite Terminal. Registro sem maquiagem: houve digitação indevida na janela do dono nessa etapa; o agente principal tomou ciência pelo log colado pelo dono. Mitigação adotada daí em diante: **`activate` imediatamente antes de cada `type`/`Return`, conferindo `activeWindow=="Mousepad"` a cada passo e abortando em caso de divergência** — a partir daí nenhuma linha foi para a janela errada.

## Morte anormal do 1º Mousepad (PID 825765) e 2ª abertura

Com o método guardado, as linhas 1–2 entraram no editor 1 (título `*Sem título 1`). Na linha 3, a chamada `cv_bash` morreu com `ECONNRESET: The socket connection was closed unexpectedly` (conexão MCP caiu no meio — “other calls completed: 1”). Na sondagem seguinte: **a janela do Mousepad sumiu** (voltaram as 3 do dono), `pgrep mousepad` vazio, log `/tmp/mousepad-missao.log` só com Gtk-WARNINGs do start, nenhum diálogo de crash visível. O conteúdo não salvo (2 linhas) se perdeu com o processo.

A continuação da missão pedia reutilizar esse Mousepad e não abrir outro; a premissa deixou de valer (a janela não existia mais), então abri **um** Mousepad novo, documentando aqui o desvio: `setsid nohup mousepad >/tmp/mousepad-missao2.log 2>&1 &` → PID **831778**, janela `0x03200008` 583×127+670+510, título “Mousepad”.

Essa janela era o **diálogo de recuperação de sessão** (“…quer restaurar os dados disponíveis? Caso contrário, todos esses dados serão perdidos”, botões Não/Sim) — evidência de que o processo anterior terminou de forma anormal, com dados não salvos.

- `vcursor-click` em “Não”, ponto (805,592) derivado da geometria (janela 670+583×510+127), `durationMs:800` → entregue como `xsend-overlay-click` na janela certa (`0x3200008` “Mousepad”), cursor real intocado (852,723 → 852,723), **mas o diálogo não dispensou** (snapshot `/tmp/canivete-snap-mxgq305k.jpg`: diálogo intacto, seta sintética visível sob o “Não”).
- Resolvido por teclado na minha própria janela: `activate` + `key Tab` (snapshot `/tmp/canivete-snap-mxgq36hm.jpg`: moldura de foco saiu de “Sim” para “Não”) + `key Return`. Editor vazio aberto: `0x0320004b`, 1068×600+44+68, “Sem título 1 - Mousepad” (snapshot `/tmp/canivete-snap-mxgq3ct9.jpg`).

## Digitação final (guardada por foco)

7 linhas, cada uma: `activate` (confere foco) → `type` da linha (confere foco) → `activate` (confere foco) → `key Return` (confere foco). As 7 concluíram com `activeWindow` = `*Sem título 1 - Mousepad` em todas as etapas. Snapshot pré-save `/tmp/canivete-snap-mxgq3s8g.jpg` (54938B, 171ms): as 7 linhas corretas, cursor na linha 8 (newline final após a linha 7).

Texto digitado:

```
RELATORIO DE CONTROLE DO PC - CANIVETE
Data: 2026-12-09
App analisado: xeyes 1.3.0 (/usr/bin/xeyes)
Achado 1: Xt classico, PIE x86-64, sem rede propria (so socket X11)
Achado 2: desenho via GC/XRender/SHAPE/Present
Achado 3: trace de -version limpo, 192 syscalls, zero rede
Conclusao: binario pequeno e legivel; proxima fatia de RE exige radare2/Ghidra.
```

## Salvamento pela GUI

`activate` + `key ctrl+s` → diálogo **“Salvar Como”** (`0x032002d1`, 1280×741+322+203; apareceu com um pequeno atraso — sondagem imediata ainda mostrava o editor, a seguinte já tinha 5 janelas). O diálogo abriu na pasta do repo (`tork > Projetos > canivete`), mas a verificação da missão espera `~/` ou `~/Documentos/`:

- `vcursor-click` em “Pasta pessoal” (397,243; `durationMs:800`) → **funcionou**: item selecionado, lista passou a ser o home (`.cache`, `Documentos`, `Projetos`…), cursor real intocado. Snapshot `/tmp/canivete-snap-mxgq4f3f.jpg`.
- `activate` no diálogo + `type "relatorio-pc"` → snapshot de tela cheia `/tmp/canivete-snap-mxgq4syg-thumb.jpg` confirmou o campo **Nome:** com `relatorio-pc` antes de confirmar.
- `key Return` → diálogo fechou, título do editor virou **`~/relatorio-pc - Mousepad`** (sem asterisco; snapshot `/tmp/canivete-snap-mxgq53um-thumb.jpg`). O Mousepad **não** anexou `.txt` (o filtro “Arquivos de Texto” não forçou extensão) — o arquivo ficou `~/relatorio-pc`, como no nome pedido no passo 4.

## Fechamento da janela — sintético falhou 2×, fallback Ctrl+Q

Geometria do editor: x=44, y=68, w=1068, h=600 → X em (x+w−18, y+12) = (1094,80).

- **Tentativa 1:** `vcursor-click {x:1094, y:80, durationMs:1000}` → `clique sintético … via xsend-overlay-click na janela "~/relatorio-pc - Mousepad"`, cursor real intocado (852,723 → 852,723). **A janela não fechou.**
- **Tentativa 2:** `vcursor-click {x:1100, y:82, durationMs:1000}` → mesmo método/alvo, cursor real intocado. **Também não fechou** (`windows` seguia com 4 janelas, `pgrep` com o PID).
- **Fallback (previsto na missão):** `activate` no Mousepad + `key ctrl+q` → janela fechada; `windows` voltou ao baseline de 3, `pgrep mousepad` vazio, cursor real seguiu em (852,723). As 3 janelas do dono permanecem intactas, mesmos ids/geometrias do baseline.

## Verificação no disco (só leitura)

- `ls`: `/home/tork/relatorio-pc` existe (354 bytes, 19:53); `~/relatorio-pc.txt` e `~/Documentos/relatorio-pc.txt` não existem.
- `sha256sum ~/relatorio-pc` → `b9eb3f6d7bbcdf8f4416f1a65a61a92d7a93d27f1185a97982fd5e805bfe6864`
- `wc -l -c` → `7 354`
- Hash esperado calculado do conteúdo digitado (7 linhas, `\n` ao fim de cada uma): **idêntico** (`b9eb3f6d…e6864`, 354 bytes). `file` → `ASCII text`. As 7 linhas lidas com `cat -n` conferem palavra por palavra com o passo 3.

## Onde o sintético funcionou / falhou

| Ação sintética | Resultado | Evidência |
|---|---|---|
| `vcursor-click` “Não” no diálogo de recuperação (805,592) | Entregue (`xsend-overlay-click`, janela certa, cursor real parado), mas **não ativou o botão** | snapshot pós-clique com diálogo intacto; resolvido com Tab+Return |
| `vcursor-click` “Pasta pessoal” no Salvar Como (397,243) | **Funcionou** — navegou para o home | lista do diálogo trocou para o conteúdo de `~/` |
| `vcursor-click` X da barra de título (1094,80) e (1100,82), 2 tentativas | Entregue nas duas, cursor real parado, **janela não fechou** | `windows`/`pgrep` inalterados; fechou via Ctrl+Q |

Padrão das falhas: eventos XSendEvent chegam à janela/alvo certos (o servidor do vcursor identifica a janela corretamente e o cursor real nunca se move), mas nem todo widget Gtk reage — botão de diálogo mú modal e botão de fechar da decoração de janela (servidor do WM, não do app) resistiram; já o item de lista do GtkFileChooser aceitou. São 2 falhas de ativação em 3 alvos distintos, com entrega confirmada nas 3.

## O que a missão provou sobre o controle do PC

1. **Documento real pela GUI é viável de ponta a ponta** com o kit permitido: abrir app, digitar (teclado), navegar no diálogo Salvar Como, nomear, confirmar, fechar — com o cursor físico do dono intocado (leituras `pointer` e `realBefore/realAfter` dos vcursors estáveis durante toda a 2ª tentativa).
2. **`type` com `\n` embutido não é confiável nesta stack** — os newlines somem e as linhas concatenam numa só. O caminho robusto é `type` por linha + `key Return` explícito.
3. **Foco é o ponto frágil nº 1 quando o dono está ativo na máquina.** Sem `activate` imediatamente antes de digitar, o foco muda (clique físico do dono no terminal dele) e o teclado vai para a janela errada — nesta missão, linhas foram parar no Lite Terminal antes de eu adotar a guarda por linha (activate → confere `activeWindow` → age → confere). Com a guarda, zero desvios.
4. **O clique sintético (XSendEvent) é entrega-confirmada, ativação inconsistente:** acertou o item do GtkFileChooser, mas não ativou o botão “Não” do diálogo de recuperação nem o X da decoração da janela — nesses casos o fallback por teclado (Tab+Return; Ctrl+Q) resolveu dentro das regras.
5. **Robustez do app sob interferência externa:** o 1º Mousepad morreu no meio da digitação (coincidente com um `ECONNRESET` do daemon MCP; causa-raiz não isolada — o log de `/tmp/mousepad-missao.log` só tem avisos GTK de tema, sem stack de crash), mas o diálogo de recuperação na instância seguinte preservou o estado e permitiu seguir do zero. Conteúdo não salvo, porém, se perde com o processo — a missão só se completou após redigitar.

## Resumo verificável

- Arquivo: `/home/tork/relatorio-pc` — **7 linhas, 354 bytes, ASCII**
- SHA-256: `b9eb3f6d7bbcdf8f4416f1a65a61a92d7a93d27f1185a97982fd5e805bfe6864` (idêntico ao hash do conteúdo digitado)
- Relatório: este arquivo (`pesquisa/2026-12-09-missao-desktop-mousepad.md`) — **sem commit**, conforme instruído
- Janelas do dono ao fim: idênticas ao baseline (`xfce4-panel`, `Área de trabalho`, `Lite Terminal`); nenhum processo `mousepad` restante
- Desvios declarados: (a) digitação desviada ao Lite Terminal na 1ª redigitação, antes da guarda de foco; (b) abertura de um 2º Mousepad após a morte anormal do 1º, contra a letra da continuação (“não abra outro”) mas porque a janela reutilizável não existia mais; (c) fechamento por Ctrl+Q após 2 cliques sintéticos no X sem efeito
