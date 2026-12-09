# Dossiê: ambiente de teste sempre disponível para o Canivete (Colab × Codespaces × local)

**Data:** 2026-11-27 · **Rotas usadas:** busca paralela (web) + fontes primárias oficiais (GitHub Docs, Colab FAQ) + inspeção local das tools Canivete e da máquina.
**Pergunta original:** «sempre preciso de um ambiente de teste o tempo todo, e acho que dá pra usar o Colab… o que acha ou tem opção melhor? considere facilidade e velocidade de configurar e se persiste ou não»
**Pergunta operacional:** qual backend o Canivete deve usar por padrão numa tool de ambiente de teste que esteja sempre disponível, com setup rápido e persistência — e qual a ressalva que muda o desenho?

## 1. Hipóteses pré-registradas (antes da coleta; só a coluna "resultado" mudou depois)

| # | Hipótese (afirmativa) | O que a mata | Fonte-alvo | Kent prévia | Resultado |
|---|---|---|---|---|---|
| H1 | Colab dá um ambiente completo e persistente o bastante para teste contínuo | VM some no idle; proibição de SSH/remote desktop no tier free | FAQ oficial Colab | provavelmente-não 30% | **morta — FICHA 1, 3, 4** |
| H2 | Codespaces preserva arquivos entre sessões mas encerra processos quando para | doc "stopping and starting" | GitHub Docs | quase-certo 93% | confirmada — FICHA 5, 7 |
| H3 | Codespaces pode ficar ligado indefinidamente (sem teto de vida) | teto explícito de 12h de lifetime | GitHub Docs | provável 75% | **morta — FICHA 6** |
| H4 | Sandbox local é o caminho mais rápido e persistente nesta máquina | RAM/CPU locais esgotados; cloud já integrada | `free`, `cv_codespace_status` | provável 75% | parcial — FICHA 9, 10 |
| H5 | O Canivete já tem superfície suficiente para virar tool sem novo fornecedor | tools de status/create/exec ausentes | código local | quase-certo 93% | confirmada — FICHA 9 |
| H6 | O limite "60h/mês" local contradiz a cota oficial de 120h/mês | multiplicador por core na billing | GitHub Docs | 50% | reconciliada — FICHA 8 |

## 2. Coleta / fichas (diagnosticidade anotada)

- **FICHA 1** — 2026-11-27 · https://research.google.com/colaboratory/faq.html · «Code is executed in a virtual machine private to your account. Virtual machines are deleted when idle for a while, and have a maximum lifetime enforced by the Colab service.» *Diagnóstica: mata H1.*
- **FICHA 2** — 2026-11-27 · mesmo URL · «the virtual machine you're using, including any custom files and libraries that you've setup, will not be shared.» *Mostra que notebook ≠ ambiente — discrimina H1/H2.*
- **FICHA 3** — 2026-11-27 · mesmo URL · «remote control such as SSH shells, remote desktops … are disallowed from managed Colab runtimes running free of charge». *Mata H1 para automação via tool.*
- **FICHA 4** — 2026-11-27 · mesmo URL · «notebooks can run for at most 12 hours, depending on availability and your usage patterns … Colab Pro+ supports continuous code execution for up to 24 hours». *Teto temporal; limites "not published" e flutuantes.*
- **FICHA 5** — 2026-11-27 · https://docs.github.com/en/codespaces/developing-in-a-codespace/stopping-and-starting-a-codespace · «When you stop a codespace, any running processes are stopped. Any saved changes in your codespace will still be available when you next start it.» *Confirma H2.*
- **FICHA 6** — 2026-11-27 · mesmo URL · «A codespace also has a maximum lifetime of 12 hours, regardless of its idle timeout setting.» *Mata H3 — a surpresa do dossiê.*
- **FICHA 7** — 2026-11-27 · https://docs.github.com/en/codespaces/managing-codespaces-for-your-organization/restricting-the-idle-timeout-period · «By default, codespaces time out after 30 minutes of inactivity. When a codespace times out it is stopped and will no longer incur charges for compute usage.» *Refina H2.*
- **FICHA 8** — 2026-11-27 · https://docs.github.com/en/billing/managing-billing-for-github-codespaces/about-billing-for-github-codespaces · «GitHub Free for personal accounts | 15 GB-month | 120 hrs» e «2 core … Included usage multiplier 2». *Reconcilia H6: 120h de cota ÷ 2 = 60h de relógio em 2-core.*
- **FICHA 9** — 2026-11-27 · ferramenta local `cv_codespace_status {action:"list"}` · «1 codespace(s) — 1×parada | ativa: Financia-Brasil … cota: parado não consome os 60h/mês». *Confirma H5 e mostra que o backend já existe, hoje parado.*
- **FICHA 10** — 2026-11-27 · `free -h` / `nproc` nesta máquina · 3,6 GiB totais, **226 MiB disponíveis**, 2 núcleos. *Limita H4.*
- **FICHA 11** — 2026-11-27 · https://boxd.sh/blog/cloud-dev-environment-complete-guide (secundária) · «files persist while a codespace is stopped, but running processes don't, and a codespace stops after 30 idle minutes by default.» *Corrobora H2 sem virar fonte decisória.*

## 3. ACH — cruzamento evidência × hipóteses

| Evidência | H1 | H2 | H3 | H4 | H5 | H6 |
|---|---|---|---|---|---|---|
| F1 VM deletada no idle | **mata** | reforça | — | — | — | — |
| F2 VM não é compartilhada | **mata** | reforça | — | apoia | — | — |
| F3 sem SSH/desktop no free | **mata** | — | — | — | — | — |
| F4 teto 12h (24h Pro+) | **mata** | reforça | — | — | — | — |
| F5 arquivos sim, processos não | — | **confirma** | — | — | — | — |
| F6 lifetime 12h | — | reforça | **mata** | — | — | — |
| F7 idle 30 min | — | **confirma** | reforça | — | — | — |
| F8 cota 120h × multiplicador | — | — | — | apoia contra | — | **confirma** |
| F9 codespace já existe/parado | — | reforça | — | — | **confirma** | reforça |
| F10 226 MiB livres | — | — | — | **mata como padrão** | reforça | — |

Eliminadas: **H1, H3** e **H4 como padrão**. Nenhuma conclusão veio de prova direta — veio de inconsistência entre "sempre disponível" e os tetos de lifetime/idle.

## 4. Premortem + linchpin

- **Premortem:** daqui a 1 ano a tool falha porque confiou num único codespace permanente; ele atingiu as 12h de lifetime (F6) e o agente achou que o ambiente "sempre ligado" estava vivo.
- **Riscos/indicadores datáveis:** (a) estado `Shutdown` em `cv_codespace_status` após ~12h → verificar diariamente; (b) cota em 100% com 2-core (~60h de relógio) → checar `cv_codespace_status` antes de cada create; (c) processos de servidor mortos após idle de 30 min → checar health do serviço no codespace após retomada.
- **Linchpin:** "arquivos persistem, processos não" (F5). Se isso mudar, todo o desenho de auto-restart muda.

## 5. Resumo executivo (Kent prévia → final)

- **Colab como backend padrão: 30% → ~5% (quase-certo que não serve).** Mata: VM descartada no idle, proibição de SSH/desktop no tier free, limites não publicados.
- **Codespaces como backend padrão: 93% → 93% (quase-certo), com ressalva de 12h.** Arquivos persistem; processos e VM não.
- **Sandbox local como padrão: 75% → ~30% (provavelmente-não).** É o mais rápido, mas a máquina tem 226 MiB livres e 2 núcleos; serve como fallback leve, não como "ambiente completo".
- **Tool própria no Canivete reaproveitando `cv_codespace_*`: 93% → 93%.**

## 6. Surpresa & implicação

- Esperava (H3, provável 75%, pré-registrado em 2026-11-27): Codespaces aguenta aberto indefinidamente.
- Veio (FICHA 6, 2026-11-27, GitHub Docs): «A codespace also has a maximum lifetime of 12 hours, regardless of its idle timeout setting.»
- Divergência: **infinito → 12h**; baseline da classe aponta na mesma direção (Colab também 12h, F4): provedores cloud não vendem "sempre ligado", vendem "recriável rapidamente".
- Implicação: sem o achado, a tool manteria uma VM única e quebraria silentemente; com ele, a tool deve **tratar o ambiente como volátil e os dados como persistentes** — prebuild + restart automático + commit/restore via git.
- Confiança final (Kent): quase-certo 93% com 2 fontes primárias independentes (GitHub Docs + Colab FAQ).

## 7. Comparativo · alternativas descartadas

| Critério | Colab (free/Pro) | Codespaces (já no Canivete) | Sandbox local (Docker/cv_bash) |
|---|---|---|---|
| Setup até estar pronto | conta Google + notebook + `pip install` a cada VM nova | stopped → start ~segundos; prebuild reduz a "instantâneo" | imediato, mas sem isolated "ambiente completo" |
| Persistência de arquivos | só notebook/Drive; VM não | **sim**, mesmo parado | sim, enquanto o disco existir |
| Processos contínuos | não (VM deletada) | não no idle (30 min) — volta no start | sim, enquanto o host vivo |
| Teto de vida | 12h (24h Pro+) | **12h** também | nenhum, mas host já com 226 MiB livres |
| Automação via tool | hostil (sem SSH/desktop no free) | nativa (`status/create/exec/login`) | nativa (`cv_bash`/background) |
| Custo | 0 / assinatura | 120h-multiplicador ≈ 60h relógio em 2-core; parado só storage | 0, mas compete com o daemon e o Chrome do dono |

Descartadas: Colab (volatilidade + restrições), sandbox local como padrão (RAM), VMs próprias/self-hosted (setup e manutenção, fora do pedido de "facilidade").

## 8. Lacunas & incertezas

- Não verifiquei o tempo real de `start` do codespace existente (só o estado `Shutdown`); a estimativa "segundos" vem da categoria, não de medição local.
- A doc não detalha se o lifetime de 12h é contínuo ou reinicia a cada start — tratei como contínuo (premissa conservadora).
- A cota da conta `Financia-Brasil` (pessoal vs organização) não foi confirmada na página de billing; o número "60h/mês" do tool local presume pessoal 2-core.
- Preços/limites mudam: fichas com data de acesso 2026-11-27; revalidar antes de cobrar do dono.

## 9. Fontes

1. https://research.google.com/colaboratory/faq.html — Colab FAQ (acesso 2026-11-27)
2. https://docs.github.com/en/codespaces/developing-in-a-codespace/stopping-and-starting-a-codespace — stop/start, persistência, lifetime 12h (acesso 2026-11-27)
3. https://docs.github.com/en/codespaces/managing-codespaces-for-your-organization/restricting-the-idle-timeout-period — idle 30 min (acesso 2026-11-27)
4. https://docs.github.com/en/billing/managing-billing-for-github-codespaces/about-billing-for-github-codespaces — cota 120h e multiplicador por core (acesso 2026-11-27)
5. Ferramenta local `cv_codespace_status` e `free -h`/`nproc` (2026-11-27)
6. https://boxd.sh/blog/cloud-dev-environment-complete-guide — comparativo secundário (acesso 2026-11-27)
