# Agente autônomo, vault, serviços externos, desktop, ADB e reversa

Desenho implantado nesta máquina. Fonte única do comportamento: o perfil persistente
(`~/.config/canivete/agent-profile.json`, gerido por `cv_agent_profile`), injetado no
`instructions` do servidor MCP (toda CLI/agente lê no boot), no `orchestrationNote` das
tasks e no fim de cada resposta `cv_skill`.

## Autonomia (nível 1, padrão)

- `cv_agent_profile {action:"get"}` — lê nível, pontos de pergunta e notas.
- `cv_agent_profile {action:"set", autonomyLevel:1, notes:"..."}` — grava; vale já na
  próxima sessão/task, sem restart. Níveis: `0` conservador, `1` autônomo exceto
  irreversível (padrão do dono), `2` total/manual (nunca pergunta).
- No nível 1 o agente **não pede permissão rotineiramente**: executa, verifica por
  execução e entrega. Ele só para e pergunta ao dono em: pagamento/compra; apagar
  irreversivelmente fora de workspace/testenv; revelar/exportar credencial fora do
  vault; criar conta ou concluir login com senha/2FA/captcha; enviar/publicar
  externamente; destrutivo em serviço externo; desligar trava de segurança.
- Anti-auto-amplificação: `agent-profile.json`, `secrets.json` e `services.json` só
  mudam pelas tools próprias. `cv_file_write`/`cv_edit`/shell (`exec`) negam esses
  caminhos — prompt injetado não reescreve as próprias regras.

## Vault de tokens (`cv_secrets`) — legível por todos os agentes locais

Regra do dono, documentada aqui: **todos os agentes locais podem ler e usar os tokens
do vault** (`~/.config/canivete/secrets.json`, mode `0600`, dono = usuário do daemon).

- `list` — nomes, serviço, escopo, origem, tamanho e últimos 4. **Nunca o valor.**
- `set` — guarda token recém-lido/criado, com proveniência (`service`, `scope`, `source`).
- `use` — devolve o valor **só à chamada atual** que precisa dele; resumo continua
  mascarado. Não colar em commit, issue, log de painel ou resposta final.
- `delete` — revoga localmente (revogar no provedor é ponto irreversível: nível 1 pergunta).

Fluxo completo de um token novo (sem passo faltando):

1. O serviço já está logado no Chrome do dono (`cv_owner_inspect`) ou o dono faz o
   login/2FA/captcha por handoff — senha nunca é digitada pelo agente.
2. O agente abre a tela de tokens/API do serviço e **lê o token exibido**
   (`cv_owner_act` overview/read/evaluate, ou `cv_desktop` se for app nativo).
3. Guarda com `cv_secrets set {name, service, value, scope, source}` — origem e escopo
   ficam registrados; o valor não aparece em resumo.
4. Outros agentes reusam via `cv_secrets use` ou por referência `vault:<nome>` num
   serviço registrado (`cv_services`), sem o plaintext circular pelo histórico deles.
5. Se o token apodrecer, `use`/`probe` falham claro: volta ao passo 2 (nunca inventar).

## Serviços externos (`cv_services`)

Fluxo: **descobrir → registrar → sondar → chamar → auditar**.

- `list` funde seed do código + MCPs descobertos nas configs das CLIs
  (`~/.config/opencode/opencode.json`, `~/.codex/config.toml`, `~/.claude.json` —
  nome/comando/args, nunca env) + registro editável (`services.json`).
- `probe` testa em paralelo: binário existe; `gh auth status` sem ecoar token;
  `docker ps`; `tailscale status`; `adb devices`; HTTP `/health`; refs `env:`/`vault:`
  presentes/ausentes (só presença, nunca valor).
- `add`/`remove` mexem só no registro editável. `call` fala MCP stdio com um serviço
  registrado (initialize → tools/call, timeout, kill) e audita em
  `services-audit.jsonl` **sem valores** (só serviço/tool/chaves de args/ms).

Já configurado nesta máquina (descoberto, revalidado por `probe`): MCPs
Canivete/Sentry/Cloudflare/terabox/colab-cli/forma/browse/kaggle; Codex com
`canivete`+`colab-cli`; `gh` (AsafeTork válida; contatork01-web inválida);
Codespaces multi-conta; container Docker `freellmapi`; Tailscale; envs presentes
somente por nome: `SUPABASE_ACCESS_TOKEN`, `RENDER_API_KEY`, `E2B_API_KEY`,
`BROWSERAPI_KEY` (migrar p/ vault quando forem usados).

## PC inteiro (`cv_desktop`) — universal por detecção

Detecta a sessão: `WAYLAND_DISPLAY` → Wayland; senão prova X11 (`xdotool`/`wmctrl`
como o maestro do Chrome logado). Ações: `status`, `windows`, `activate`,
`screenshot`, `snapshot`, `click`, `move`, `drag`, `scroll`, `type`, `key`, `pointer`, `wait`.
O `snapshot` é a captura otimizada p/ o agente ver rápido: tela cheia, janela focada
(`-u`) ou por título (geometria via `wmctrl` + `scrot -a`), com cursor, escalada por
ffmpeg p/ `width` (default 1280) em JPEG — devolve arquivo, bytes e `ms` medidos.
O `screenshot` continua sendo o PNG tela-cheia sem escala.
Cursor virtual (`vcursor-*`, helper `scripts/desktop-cursor.py`, X11): seta lime
**mesmo desenho** do cursor do navegador (`#c2ff3d`, contorno preto) deslizando com
ease cúbica. **REGRA DO DONO (absoluta): nunca mover o cursor real, nem
temporariamente** — o helper não tem nenhum caminho XTest/warp; clique e hover são
sintéticos (`XSendEvent` Button/MotionNotify na janela sob a seta + anel de pulso).
A seta muda de forma por contexto como a real (I-beam no texto de terminal,
setinhas resize nas bordas, seta na barra de título) e o glide tem estilo
`ease` (curva do navegador) ou `linear`.
Limitação assumida (medida): app que ignora evento sintético não reage — o hover
forjado (Enter+Motion) **não** recoloriu painel/botão de fechar do xfwm4 nos testes
e o drag sintético **não** selecionou texto no VTE; nesses casos para-se e avisa,
jamais se toma o cursor real. `vcursor-hover {x,y,dwellMs}` estaciona a seta no
alvo repetindo Enter/Motion durante a pausa e Leave no fim; `vcursor-drag` e
`vcursor-scroll` fazem press+motion mascarado e Button4/5 sintéticos;
`vcursor-hide` recolhe a seta. A seta/pulso ficam **abaixo da janela ativa do dono
na pilha e nunca são desenhados sobre ela** (ponto coberto pela janela dele =
seta estacionada fora da tela até sair da área dela) — ele só as vê em área exposta
ou minimizando a própria janela; e somem sozinhas após 1,5s paradas.
Por padrão o trabalho é **silencioso** (`show:false` em `vcursor-*`): a seta nem é
desenhada durante glide/clique/hover — só aparece com `show:true` explícito quando
o dono quer ver a trajetória. Janelas do agente ficam sempre em destaque
secundário: abaixo da janela ativa do dono, minimizadas quando abertas por
`open-app`, nunca por cima do que ele está usando.
`open-app {command,args}` abre app minimizado devolvendo o foco anterior (janela
nova nasce na frente por padrão — o flash do primeiro frame é inevitável no X11,
minimizar+refocar logo em seguida é a mitigação). Teclado com foco garantido: `type`/`key` aceitam
`window:"trecho do título"` (uma invocação `windowactivate --sync` + digitação,
multilinha com `Return` explícito entre linhas e delay 2ms — o `type` cru perdia
os `\n` e custava 12ms/char) e abortam sem digitar se a janela não existir.
Fechar janela sem cursor é `close-window` (WM_DELETE do wmctrl) — o botão X da
moldura do xfwm4 ignora clique sintético, medido nas missões.
Medição do ciclo ver→clica→ver→clica: **763ms** (ver ~87ms, clica ~294ms com glide
220ms) depois que o `sessionInfo` passou a cachear a sondagem de binários — antes
era 4,44s porque cada chamada sondava 7 binários via bash.
Coordenadas são validadas contra a geometria do display. X11 usa
`xdotool`/`wmctrl`/`scrot`; Wayland exige `ydotool`/`wtype`/`grim` — sem o binário a
tool falha dizendo o que instalar, nunca finge o clique.

Reuso primeiro, sempre na tela real visível: janela nova nasce na frente por padrão
(abre cobrindo a sua), então o agente deve **reutilizar as janelas já abertas** —
`cv_desktop {action:"apps"}` lista os apps instalados marcando quais já têm janela
aberta (`onlyRunning:true` filtra) — e só abrir janela nova quando realmente precisar.
Ativar/focar janela alguma é proibido por padrão (nem `activate`, nem `focus:true`) — só com pedido explícito do dono naquela ação; e abrir janela nova já a traz pra frente, então ela também não se ativa sem esse pedido. Alvo = janela principal do dono (a ativa no início da sessão do daemon, rastreada
por id mesmo se o foco mudar) é **recusado** em clique/hover/drag/scroll/type/key
sem `allowActive:true` — sobreposição só proposital, com pedido explícito dele.
Digitar em janela de fundo (`type`/`key` com `window:` e sem `focus:true`) usa
`xdotool --window` (XSendEvent): funciona em apps que aceitam evento sintético e é
ignorado onde o toolkit exige foco real (medido: GtkSourceView do Mousepad não
inseriu) — nesses casos o agente avisa em vez de roubar o foco; `focus:true` é o
opt-in explícito por chamada. Captura de janela **sobreposta**: `snapshot {wid}`
usa o pixmap do servidor via Composite (redirect temporário + restauração) e
devolve o conteúdo da janela mesmo coberta por outra — medido no wallpaper do
desktop atrás do terminal fullscreen.

## Android profundo (`cv_android_act`, sem tool nova)

Além de tap/text/key/swipe/open/install/pull/push/wake: `longpress`, `drag`,
`keycombo`, `intent` (deeplink `am start` validado), `shell` arbitrário no device,
`logcat {lines,filter}`, `ls`/`cat`, `getprop`, `settings get|put|list`,
`permissions`/`grant`, `enable`/`disable`, `forward`/`forward-remove`, `clipset`,
`wm size|density` (get/set/reset), `appops` get/set, `content query`.
Screenshot usa `exec-out screencap -p` (PNG direto, 1 RTT sem arquivo no device,
fallback p/ write+pull) e ganha `scale` (ffmpeg) p/ caber no contexto. Sem device, o erro continua
acionável com os passos de pareamento e **alarma o dono** (`notify-send` na mesa +
linha em `~/.config/canivete/alerts.jsonl`, throttle de 5 min por título).

Pareamento sem cabo nem código digitado — `cv_android_connect {action:"qr"}`:

1. Gera payload `WIFI:T:ADB;S:<serviço>;P:<código>;;` e renderiza o QR (segno em
   `~/.local/share/canivete/pylib`; Pillow do sistema), abrindo-o na tela do PC.
2. Alarma o dono com as instruções; no celular: Depuração Wi-Fi → **Parear
   dispositivo com QR code** e escanear (não é o app de câmera).
3. O celular anuncia `_adb-tls-pairing._tcp` via mDNS com o nome do serviço; a tool
   faz poll de `adb mdns services`, roda `adb pair` com o código do payload, acha o
   `_adb-tls-connect._tcp`, conecta e salva o perfil Wi-Fi — sozinho.
4. Timeout (padrão 90s) alarma de novo com o diagnóstico: mesma rede, Depuração
   Wi-Fi ligada, mDNS/UDP 5353 não bloqueado; alternativa é cabo USB → tcpip.

## Engenharia reversa (`cv_reverse`)

Local, binutils: `analyze` (tipo, sha256, ELF, símbolos dinâmicos, `ldd`),
`strings` (minLen + filtro), `symbols` (nm demangled), `disasm` (objdump capado,
`--start-address`), `hex` (od), `apk` (entradas + strings de manifesto/dex via
python/zipfile), `trace` (`strace -f -c`, exige `execute:true`, timeout com kill).

Não instalados hoje (reportados em `optionalTools`, nunca fingidos): `radare2`/`r2`,
`ghidra`, `jadx`, `apktool`, `aapt2`, `frida`, `rz-bin`, `cutter`. Instalar é a
próxima fatia; até lá binutils cobre ELF/APK básico.

## Performance

- Catálogo: descrições curtas (platô de 220 chars no `tools/list`) e schemas sem
  prosa por campo — as 5 tools novas custam ~2,6 KB de schema no total.
- `probe` roda em paralelo; saídas sempre capadas; perfil/vault/listagens mascaradas.
- O `instructions` do boot tem teto de 6000 chars e o loader usa cache por mtime.
