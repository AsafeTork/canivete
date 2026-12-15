// id: adb — Android via ADB (pareamento Wi-Fi, inspeção, ação)
import { readFileSync, writeFileSync, mkdirSync, statSync, appendFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { tmpdir, homedir } from "node:os";
import { reg, devOut, exec } from "./ctx.mjs";
import { acdpTargets, acdpEvaluate, acdpSend, acdpScreencast, acdpSaveScreencast } from "./android-cdp.mjs";

const ADB_BIN = () => process.env.CANIVETE_ADB_BIN || "adb";
const ADB_TMO = () => Math.min(Math.max(Number(process.env.CANIVETE_ADB_TMO) || 15000, 3000), 60000);
const ADB_CFG = () => join(process.env.CANIVETE_CONFIG_DIR || join(homedir(), ".config/canivete"), "adb.json");

function loadProfile() {
  try { const p = JSON.parse(readFileSync(ADB_CFG(), "utf8")); return p && typeof p === "object" ? p : {}; } catch { return {}; }
}
function saveProfile(prof) {
  try { mkdirSync(dirname(ADB_CFG()), { recursive: true }); writeFileSync(ADB_CFG(), JSON.stringify(prof, null, 1)); } catch {}
}

async function adbRun(args, tmo) {
  const r = await exec(ADB_BIN(), args, { timeout: Math.min(tmo || ADB_TMO(), 300000) });
  return { code: r.code, so: (r.so || "").trim(), se: (r.se || "").trim(), killed: r.killed };
}

// devices: parse de `adb devices -l` → [{serial, state, model, usb}]
async function adbDevices() {
  const r = await adbRun(["devices", "-l"], 10000);
  if (r.code !== 0 && !r.so) return [];
  return r.so.split("\n").slice(1).map((l) => {
    const m = l.trim().match(/^(\S+)\s+(\S+)(.*)$/);
    if (!m) return null;
    const mo = (m[3] || "").match(/model:([^\s]+)/);
    return { serial: m[1], state: m[2], model: mo ? mo[1] : "", usb: /usb:/.test(m[3] || "") };
  }).filter(Boolean);
}

// Alarme ao dono quando o ADB não está logado/conectado: notify-send na mesa + linha
// em ~/.config/canivete/alerts.jsonl. Throttle por título (padrão sem alarme repetido).
const ADB_ALARM_LAST = new Map();
async function adbAlarm(level, title, body, throttleMs = 0) {
  const now = Date.now();
  const last = ADB_ALARM_LAST.get(title) || 0;
  if (throttleMs && now - last < throttleMs) return { alarmed: false, throttled: true };
  ADB_ALARM_LAST.set(title, now);
  const rec = { ts: new Date().toISOString(), source: "adb", level, title: String(title).slice(0, 120), body: String(body).slice(0, 300) };
  try { mkdirSync(dirname(ADB_CFG()), { recursive: true }); appendFileSync(join(dirname(ADB_CFG()), "alerts.jsonl"), JSON.stringify(rec) + "\n", "utf8"); } catch {}
  let notified = false;
  try {
    const r = await exec("notify-send", [`--urgency=${level === "critical" ? "normal" : level}`, "-a", "Canivete ADB", String(title).slice(0, 120), String(body).slice(0, 300)], { timeout: 8000 });
    notified = r.code === 0;
  } catch {}
  return { alarmed: true, notified, ...rec };
}

// entrada comum: garante device; sem device → 1 tentativa de reconexão WiFi pelo perfil
// ("ficar conectado rapidamente": o cabo pode sair, a conexão volta sozinha na próxima call).
async function ensureDevice(serial) {
  let devs = await adbDevices();
  let reconnected = false;
  if (!devs.length) {
    const prof = loadProfile();
    if (prof.ip) {
      const c = await adbRun(["connect", `${prof.ip}:${prof.port || 5555}`], 12000);
      devs = await adbDevices();
      if (devs.length) reconnected = true;
      else {
        const alarm = await adbAlarm("normal", "ADB sem device", `Reconexão WiFi falhou (${prof.ip}:${prof.port || 5555}). Pareie com QR: cv_android_connect {action:"qr"}`, 300000);
        return { ok: false, summary: `sem device e reconexão WiFi falhou (${c.se || c.so || "timeout"} em ${prof.ip}:${prof.port || 5555}) — ${PAIR_HINT} | ALARME: notificação enviada ao dono (detalhe em ~/.config/canivete/alerts.jsonl)`, data: { profile: prof, alarm } };
      }
    } else {
      const alarm = await adbAlarm("normal", "ADB sem device", "Nenhum device ADB conectado. Pareie com QR: cv_android_connect {action:\"qr\"}", 300000);
      return { ok: false, summary: `nenhum device ADB — ${PAIR_HINT} | ALARME: notificação enviada ao dono (detalhe em ~/.config/canivete/alerts.jsonl)`, data: { alarm } };
    }
  }
  const hit = serial ? devs.find((d) => d.serial === serial || (d.model && d.model.toLowerCase().includes(String(serial).toLowerCase()))) : devs[0];
  if (!hit) return { ok: false, summary: `device "${serial}" não está entre: ${devs.map((d) => d.serial).join(", ")} — passe o serial certo ou omita p/ usar o primeiro`, data: { devices: devs } };
  return { ok: true, dev: hit, devs, reconnected };
}

const PAIR_HINT = "conecte: (a) cabo USB com depuração USB ativa (Opções do desenvolvedor) OU (b) WiFi: Opções do desenvolvedor → Depuração por WiFi → Parear dispositivo com código → cv_adb_connect {ip, pairPort, code} (o pairPort é o do diálogo de PAREAMENTO, ≠ porta de conexão) OU cabo→WiFi com cv_adb_connect {} (sem args: converte USB→WiFi sozinho)";

// uiautomator XML → elementos [{t,d,cls,id,b:[x,y,w,h],cx,cy,click,scroll,focus}] (cap por max)
function parseUiXml(xml, max) {
  const els = [];
  if (!xml) return els;
  const re = /<node[^>]*>/g;
  let m;
  while ((m = re.exec(xml)) && els.length < (max || 150)) {
    const a = m[0];
    const attr = (k) => { const r = a.match(new RegExp(`${k}="([^"]*)"`)); return r ? r[1] : ""; };
    const b = attr("bounds").match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
    if (!b) continue;
    const x1 = +b[1], y1 = +b[2], w = +b[3] - x1, h = +b[4] - y1;
    const t = attr("text"), d = attr("content-desc");
    if (!t && !d && attr("NAF") !== "true" && attr("clickable") !== "true" && attr("scrollable") !== "true") continue;
    els.push({
      t: t.slice(0, 120) || undefined, d: d.slice(0, 120) || undefined,
      cls: attr("class").replace(/^android\.widget\./, "").slice(0, 30),
      id: attr("resource-id").replace(/^.*?:id\//, "") || undefined,
      b: [x1, y1, w, h], cx: x1 + Math.floor(w / 2), cy: y1 + Math.floor(h / 2),
      click: attr("clickable") === "true" || undefined, scroll: attr("scrollable") === "true" || undefined,
    });
  }
  return els;
}

// ---- cv_adb_status: devices + versão + perfil WiFi + estado de conexão ----
reg("cv_adb_status", {
  description: "Android: devices ADB (USB/WiFi), versão do adb, perfil WiFi salvo e estado de conexão — reconecta sozinho se o perfil existir. Sem device? erro traz os passos de pareamento. Antes de cv_adb_extract/act/screen; pareamento WiFi novo via cv_adb_connect.",
  inputSchema: { type: "object", properties: {}, required: [] },
  run: async () => {
    const t0 = Date.now();
    const g = await ensureDevice();
    const prof = loadProfile();
    const ver = await adbRun(["version"], 8000).catch(() => ({ so: "" }));
    if (!g.ok) return devOut({ status: "error", summary: g.summary, data: { profile: prof.ip ? prof : null, version: (ver.so || "").split("\n")[0] || null }, telemetry: { execution_time_ms: Date.now() - t0 } });
    return devOut({ summary: `${g.devs.length} device(s): ${g.devs.map((d) => `${d.model || "?"}(${d.serial.slice(0, 12)}, ${d.state}${d.usb ? ", usb" : ""})`).join(" · ")}${g.reconnected ? " — reconectado pelo perfil WiFi" : ""}${prof.ip ? ` · perfil: ${prof.ip}:${prof.port || 5555}` : " · sem perfil WiFi"}`, data: { devices: g.devs, profile: prof.ip ? prof : null, version: (ver.so || "").split("\n")[0] || null }, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_adb_extract", reason: "Extrair TUDO da tela em 1 call" }] });
  },
});

// QR de pareamento (Android 11+): o host gera WIFI:T:ADB;S:<svc>;P:<code>;; — o celular
// escaneia em Depuração Wi-Fi → "Parear dispositivo com QR code", anuncia
// _adb-tls-pairing via mDNS com o nome do S, e nós completamos pair+connect sozinhos.
function adbPairingPayload() {
  const svc = `canivete-${Math.random().toString(36).slice(2, 8)}`;
  const code = String(Math.floor(100000 + Math.random() * 900000));
  return { svc, code, payload: `WIFI:T:ADB;S:${svc};P:${code};;` };
}
async function renderPairingQr(payload, out) {
  const script = "import segno,sys\nqr=segno.make(sys.argv[1],error='m')\nqr.save(sys.argv[2],scale=20,border=4)\n";
  const pylib = join(homedir(), ".local/share/canivete/pylib");
  const env = { PYTHONPATH: [pylib, process.env.PYTHONPATH || ""].filter(Boolean).join(":") };
  const r = await exec("python3", ["-c", script, payload, out], { timeout: 20000, env });
  try { return r.code === 0 && statSync(out).size > 0; } catch { return false; }
}
function parseMdnsSvc(text, kind, svc) {
  for (const ln of String(text || "").split("\n")) {
    if (!ln.includes(kind) || !ln.includes(svc)) continue;
    const m = ln.match(/(\d+\.\d+\.\d+\.\d+):(\d+)\s*$/);
    if (m) return { ip: m[1], port: Number(m[2]) };
  }
  return null;
}
async function mdnsText() {
  const r = await adbRun(["mdns", "services"], 8000);
  return r.so || "";
}
async function adbPrevFocus(env) {
  try { const pr = await exec("xdotool", ["getactivewindow"], { timeout: 4000, env }); return (pr.so || "").trim() || null; } catch { return null; }
}
async function adbRestoreFocus(env, prevId) {
  if (!prevId) return false;
  try { const r = await exec("wmctrl", ["-i", "-a", prevId], { timeout: 4000, env }); return r.code === 0; } catch { return false; }
}

async function openOnScreen(file, svc) {
  try {
    const env = { ...process.env, DISPLAY: process.env.DISPLAY || ":0", XAUTHORITY: process.env.XAUTHORITY || join(homedir(), ".Xauthority") };
    // captura a janela ativa ANTES de abrir qualquer coisa (restore no fim, padrão open-app)
    const prevId = await adbPrevFocus(env);
    const child = spawn("xdg-open", [file], { detached: true, stdio: "ignore", env });
    child.once("error", () => {});
    child.unref();
    // xdg-open pode abrir atrás de janela maximizada (terminal): procura a janela do
    // QR (título com o nome do serviço) e a traz à frente por até ~8s.
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const r = await exec("wmctrl", ["-lG"], { timeout: 4000, env });
      const hit = String(r.so || "").split("\n").find((ln) => svc && ln.includes(svc));
      const id = hit && hit.match(/^(0x[0-9a-fA-F]+)/)?.[1];
      if (id) {
        await exec("wmctrl", ["-i", "-a", id], { timeout: 4000, env });
        // traz o QR à frente SÓ p/ o scan (é o gesto pedido pelo fluxo qr); foco não
        // volta no meio do pareamento p/ não perder a tela de scan — o handler restaura.
        return true;
      }
      await new Promise((res) => setTimeout(res, 700));
    }
    void prevId;
    return true; // abriu em algum lugar; sem janela localizável, o arquivo segue válido
  } catch { return false; }
}
const pollSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- cv_adb_connect: USB→WiFi (sem args), pareamento com código, ou reconnect manual ----
reg("cv_adb_connect", {
  description: "Conecta ADB por WiFi e SALVA o perfil (reconexão automática dali em diante). {action:\"qr\"}: gera QR na tela do PC — escaneie no celular (Depuração Wi-Fi → Parear com QR) e o pareamento+conexão completam sozinhos via mDNS. {} sem args: USB→tcpip 5555→WiFi. {ip,port}: conecta direto. {ip,pairPort,code}: pareamento por código. Sem device, alarma o dono (notify-send + alerts.jsonl).",
  inputSchema: { type: "object", properties: { action: { type: "string", enum: ["qr", "connect", "usb-wifi"], description: "qr = pareamento por QR code mostrado na tela do PC (espera o scan via mDNS)" }, timeoutSec: { type: "number", description: "qr: segundos esperando o scan (default 90, máx 180)" }, show: { type: "boolean", description: "qr: abre o QR na tela do PC (default true)" }, ip: { type: "string", description: "IP do celular na rede (aparece no diálogo Depuração WiFi)" }, port: { type: "number", description: "porta de CONEXÃO (5555 após tcpip; a do diálogo de pareamento NÃO serve aqui)" }, pairPort: { type: "number", description: "porta de PAREAMENTO (diálogo 'Parear dispositivo com código', ex: 37xxx) — só com code" }, code: { type: "string", description: "código de pareamento de 6 dígitos" } }, required: [] },
  run: async ({ ip, port, pairPort, code, action, timeoutSec, show }) => {
    const t0 = Date.now();
    const prof = loadProfile();
    // 0) QR: sem device nenhum — gera, mostra na tela, alarma e completa o pareamento sozinho
    if (action === "qr") {
      const waitSec = Math.min(Math.max(Number(timeoutSec) || 90, 10), 180);
      const { svc, code: pairCode, payload } = adbPairingPayload();
      const qrFile = join(tmpdir(), `canivete-adb-qr-${svc}.png`);
      const rendered = await renderPairingQr(payload, qrFile);
      if (!rendered) {
        const alarm = await adbAlarm("critical", "ADB QR não gerado", "Falta o gerador de QR (segno). Instale: python3 -m pip install --target ~/.local/share/canivete/pylib segno");
        return devOut({ status: "error", summary: `QR não renderizado (segno ausente) — alarme ao dono enviado. Payload manual (efêmero): ${payload} | instale: python3 -m pip install --target ~/.local/share/canivete/pylib segno`, data: { action, serviceName: svc, payload, alarm }, telemetry: { execution_time_ms: Date.now() - t0 } });
      }
      const qrEnv = { DISPLAY: process.env.DISPLAY || ":0", XAUTHORITY: process.env.XAUTHORITY || join(homedir(), ".Xauthority") };
      const prevFocus = await adbPrevFocus(qrEnv);
      const shown = show === false ? false : await openOnScreen(qrFile, svc);
      const alarm = await adbAlarm("normal", "Parear ADB por QR", "Escaneie o QR da tela do PC: no celular, Depuração Wi-Fi → Parear dispositivo com QR code. O pareamento completa sozinho.");
      const deadline = Date.now() + waitSec * 1000;
      let lastMdns = "";
      while (Date.now() < deadline) {
        lastMdns = await mdnsText();
        const pairSvc = parseMdnsSvc(lastMdns, "_adb-tls-pairing._tcp", svc);
        if (pairSvc) {
          const pr = await adbRun(["pair", `${pairSvc.ip}:${pairSvc.port}`, pairCode], 20000);
          if (!/success|paread|paired/i.test(`${pr.so} ${pr.se}`)) {
            const a2 = await adbAlarm("normal", "Pareamento QR falhou", `${pr.se || pr.so || "sem resposta"} — gere um QR novo e tente de novo.`);
            await adbRestoreFocus(qrEnv, prevFocus);
          return devOut({ status: "error", summary: `adb pair falhou: ${pr.se || pr.so || "sem resposta"} — alarme ao dono enviado; gere um QR novo`, data: { action, qrFile, serviceName: svc, alarm: a2 }, telemetry: { execution_time_ms: Date.now() - t0 } });
          }
          const cDeadline = Date.now() + 30000;
          let connSvc = null;
          while (Date.now() < cDeadline && !connSvc) {
            const txt = await mdnsText();
            connSvc = parseMdnsSvc(txt, "_adb-tls-connect._tcp", svc);
            if (!connSvc) {
              const all = parseMdnsSvc(txt, "_adb-tls-connect._tcp", "");
              if (all && !String(txt).includes("_adb-tls-pairing")) connSvc = all;
            }
            if (!connSvc) await pollSleep(2000);
          }
          let devs = await adbDevices();
          if (connSvc) {
            await adbRun(["connect", `${connSvc.ip}:${connSvc.port}`], 15000);
            devs = await adbDevices();
            if (devs.some((d) => d.state === "device")) saveProfile({ ip: connSvc.ip, port: connSvc.port, ts: new Date().toISOString() });
          }
          const a3 = await adbAlarm("low", "ADB conectado por QR", devs.some((d) => d.state === "device") ? "Pareado e conectado — perfil Wi-Fi salvo." : "Pareado; conecte com cv_android_connect {ip,port} do diálogo de Depuração Wi-Fi.");
          await adbRestoreFocus(qrEnv, prevFocus);
          return devOut({ summary: `pareado por QR (${svc})${devs.some((d) => d.state === "device") ? " e conectado — perfil Wi-Fi salvo" : "; conecte pelo cv_android_connect com ip/porta de conexão"}`, data: { action, qrFile, serviceName: svc, devices: devs, alarm: a3 }, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_adb_extract", reason: devs.some((d) => d.state === "device") ? "Extrair a tela inteira em 1 call" : "Conferir devices após conectar" }] });
        }
        await pollSleep(2000);
      }
      const a4 = await adbAlarm("normal", "QR ADB expirado sem pareamento", `Nada recebido em ${waitSec}s. Verifique: Depuração Wi-Fi ligada, celular e PC na mesma rede, mDNS (UDP 5353) não bloqueado. Alternativa: cabo USB → cv_android_connect {}.`);
      await adbRestoreFocus(qrEnv, prevFocus);
          return devOut({ status: "error", summary: `QR expirou sem pareamento (${waitSec}s, serviço ${svc}) — alarme ao dono enviado. Confira Depuração Wi-Fi ligada + mesma rede; tente de novo ou via USB`, data: { action, qrFile, serviceName: svc, payload, shown, alarm: a4, mdnsTail: lastMdns.slice(-500) }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    // 1) pareamento com código (Android 11+)
    if (code) {
      if (!ip || !pairPort) return devOut({ status: "error", summary: `pareamento por código exige ip + pairPort (a porta do diálogo de PAREAMENTO, ex 37xxx — a de conexão é outra) — veja o diálogo "Depuração WiFi" no celular`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
      const pr = await adbRun(["pair", `${ip}:${pairPort}`, String(code)], 20000);
      if (!/success|paread|paired/i.test(`${pr.so} ${pr.se}`)) return devOut({ status: "error", summary: `adb pair falhou: ${pr.se || pr.so || "sem resposta"} — código expira rápido; refaça o diálogo e tente de novo`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    // 2) ip dado (com ou sem code): conecta e salva
    if (ip) {
      const c = await adbRun(["connect", `${ip}:${port || 5555}`], 15000);
      const okMsg = /connected|conectad/i.test(`${c.so} ${c.se}`);
      const devs = await adbDevices();
      if (okMsg && devs.some((d) => d.state === "device")) {
        saveProfile({ ip, port: port || 5555, ts: new Date().toISOString() });
        return devOut({ summary: `conectado por WiFi em ${ip}:${port || 5555} — perfil salvo (reconexão automática nas próximas calls)`, data: { ip, port: port || 5555, devices: devs }, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_adb_extract", reason: "Extrair a tela inteira em 1 call" }] });
      }
      return devOut({ status: "error", summary: `connect falhou: ${c.so || c.se || "timeout"} — celular e máquina na MESMA rede? depuração por WiFi ligada? firewall?`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    // 3) sem ip: USB→WiFi — tcpip 5555 + descobre IP do wlan0
    const g = await ensureDevice();
    if (!g.ok) return devOut({ status: "error", summary: g.summary, data: { profile: prof.ip ? prof : null }, telemetry: { execution_time_ms: Date.now() - t0 } });
    const S = ["-s", g.dev.serial];
    if (prof.ip) { // perfil existe: tenta conectar direto primeiro
      const c = await adbRun(["connect", `${prof.ip}:${prof.port || 5555}`], 12000);
      const devs = await adbDevices();
      if (devs.some((d) => d.state === "device" && !d.usb)) return devOut({ summary: `reconectado por WiFi em ${prof.ip}:${prof.port || 5555} (perfil salvo)`, data: { devices: devs, profile: prof }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    const tcp = await adbRun([...S, "tcpip", "5555"], 15000);
    if (!/restarting|reiniciad/i.test(`${tcp.so} ${tcp.se}`)) return devOut({ status: "error", summary: `tcpip falhou: ${tcp.se || tcp.so || "sem resposta"} — precisa de device em USB p/ ativar a porta WiFi (ou use {ip, port} direto)`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    const ipr = await adbRun([...S, "shell", "ip -f inet addr show wlan0"], 10000);
    const mip = (ipr.so.match(/inet (\d+\.\d+\.\d+\.\d+)/) || [])[1];
    if (!mip) return devOut({ status: "error", summary: `não achei o IP do wlan0 (${ipr.so || ipr.se || "vazio"}) — celular na rede WiFi? passe {ip} manualmente`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    const c = await adbRun(["connect", `${mip}:5555`], 15000);
    const devs = await adbDevices();
    if (devs.some((d) => d.state === "device" && d.serial.includes(":"))) {
      saveProfile({ ip: mip, port: 5555, ts: new Date().toISOString() });
      return devOut({ summary: `USB→WiFi pronto: ${mip}:5555 conectado, perfil salvo — pode DESCONECTAR o cabo (reconexão automática dali em diante)`, data: { ip: mip, port: 5555, devices: devs }, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_adb_extract", reason: "Extrair a tela inteira em 1 call" }] });
    }
    return devOut({ status: "error", summary: `tcpip ok mas connect ${mip}:5555 falhou (${c.so || c.se || "timeout"}) — rede bloqueando? espere 2s e repita {ip:"${mip}"}`, data: { ip: mip }, telemetry: { execution_time_ms: Date.now() - t0 } });
  },
});

// ---- cv_adb_extract: 1 RTT = tela inteira (uiautomator + dumpsys) ----
reg("cv_adb_extract", {
  description: "EXTRAÇÃO COMPLETA do Android em 1 call (o cv_browser_extract do celular): hierarquia da TELA ATUAL (elementos com texto/desc/coords/centro/clickable — pronto p/ cv_adb_act tap), app em foco, resolução, bateria/plugado, apps de usuário, notificações; extras opt-in: media (galeria), files (Downloads), logcat (erros recentes), clipboard (API 29+). Navega? open no act. O toque do adb É o input de usuário real.",
  inputSchema: { type: "object", properties: { serial: { type: "string", description: "serial/modelo do device (vários conectados? padrão = primeiro)" }, max: { type: "number", default: 150, description: "cap de elementos de UI (30-400)" }, fields: { type: "string", description: "csv de extras: media,files,logcat,clipboard (ui+status+apps+notifications sempre vêm)" } }, required: [] },
  run: async ({ serial, max, fields }) => {
    const t0 = Date.now();
    const g = await ensureDevice(serial);
    if (!g.ok) return devOut({ status: "error", summary: g.summary, data: g.data || {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    const S = ["-s", g.dev.serial];
    const want = String(fields || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    const extra = [];
    if (want.includes("media")) extra.push("echo __MEDIA__; content query --uri content://media/external/images/media --projection _display_name,_size 2>/dev/null | head -14");
    if (want.includes("files")) extra.push("echo __FILES__; ls -t /sdcard/Download 2>/dev/null | head -14");
    if (want.includes("logcat")) extra.push("echo __LOG__; logcat -d -t 150 2>/dev/null | grep -E ' [EF] ' | tail -30");
    if (want.includes("clipboard")) extra.push("echo __CLIP__; cmd clipboard get 2>/dev/null");
    const cmd = [
      "uiautomator dump /sdcard/.cv-ui.xml >/dev/null 2>&1",
      "echo __CUI__; cat /sdcard/.cv-ui.xml 2>/dev/null",
      "rm /sdcard/.cv-ui.xml 2>/dev/null",
      "echo __SIZE__; wm size 2>/dev/null",
      "echo __FOCUS__; dumpsys window 2>/dev/null | grep -E 'mCurrentFocus|mFocusedWindow' | head -2",
      "echo __BATT__; dumpsys battery 2>/dev/null | grep -E 'level|status|powered|temperature' | head -5",
      "echo __PKG__; pm list packages -3 2>/dev/null | head -250",
      "echo __NOTIF__; dumpsys notification 2>/dev/null | grep -E 'android.title|android.text' | head -40",
      ...extra,
    ].join("; ");
    const r = await adbRun([...S, "shell", cmd], ADB_TMO() + 15000);
    if (!r.so) return devOut({ status: "error", summary: `adb shell sem resposta: ${r.se || r.killed ? "timeout" : "device sumiu?"} — cv_adb_status p/ conferir conexão`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    const pegar = (tag) => { const mk = "__" + tag + "__"; const i = r.so.indexOf(mk); if (i < 0) return ""; const j = r.so.indexOf("__", i + mk.length); return r.so.slice(i + mk.length, j < 0 ? undefined : j); };
    const xml = pegar("CUI");
    const els = parseUiXml(xml, Math.min(Math.max(Number(max) || 150, 30), 400));
    const size = ((pegar("SIZE").match(/(\d+)x(\d+)/) || []).slice(1).map(Number)) || [null, null];
    const focus = (pegar("FOCUS").match(/(?:mCurrentFocus|mFocusedWindow)=?([^\n]+)/) || [])[1] || "";
    const batt = {};
    for (const l of pegar("BATT").split("\n")) { const kv = l.trim().match(/^(\w+):\s*(\d+)/); if (kv) batt[kv[1]] = +kv[2]; }
    const apps = pegar("PKG").split("\n").map((l) => l.replace(/^package:/, "").trim()).filter(Boolean);
    const notif = pegar("NOTIF").split("\n").map((l) => l.trim().replace(/^.*?android\.(title|text)=/, (mm, k) => `${k}: `)).filter((l) => l && !/^null/.test(l)).slice(0, 20);
    const out = { serial: g.dev.serial, model: g.dev.model || null, reconnected: g.reconnected || undefined, screen: { w: size[0], h: size[1], app: focus.slice(0, 120) }, battery: { level: batt.level ?? null, plugged: batt.powered ?? null, temp: batt.temperature ? batt.temperature / 10 : null }, ui: els, apps, notifications: notif, note: els.length ? null : "ui vazio — tela bloqueada? desbloqueie e repita (uiautomator não lê lockscreen)" };
    if (want.includes("media")) out.media = pegar("MEDIA").split("\n").map((l) => l.replace(/^Row: \d+ /, "").trim()).filter(Boolean).slice(0, 14);
    if (want.includes("files")) out.files = pegar("FILES").split("\n").filter(Boolean).slice(0, 14);
    if (want.includes("logcat")) out.logcat = pegar("LOG").split("\n").filter(Boolean).slice(0, 30);
    if (want.includes("clipboard")) out.clipboard = pegar("CLIP").slice(0, 400) || null;
    return devOut({ summary: `${out.model || g.dev.serial} · ${out.screen.app || "app?"} · ${els.length} elemento(s) na tela${out.battery.level != null ? ` · bateria ${out.battery.level}%` : ""}${apps.length ? ` · ${apps.length} apps` : ""}${notif.length ? ` · ${notif.length} notificações` : ""}${g.reconnected ? " (reconectado WiFi)" : ""} — extraído em 1 call`, data: out, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_adb_act", reason: "tocar por texto/coords na tela extraída" }] });
  },
});

// ---- cv_adb_act: controle (tap por texto!, text, key, swipe, open, pull/push, install...) ----
reg("cv_adb_act", {
  description: "AGE no Android: tap (x/y ou text=rótulo), text, key, swipe/longpress/drag, open/intent (deeplink), shell arbitrário no device, logcat, ls/cat, getprop/settings, wm size/density, appops, content query, permissions/grant, enable/disable, install/uninstall/clear, pull/push, forward, clipset, wake · cdp {method,params,tab} e evaluate {js,tab} no Chrome do celular via CDP. Depois: cv_adb_extract p/ ver o efeito. O toque do adb É o input de usuário real.",
  inputSchema: { type: "object", properties: { serial: { type: "string" }, action: { type: "string", enum: ["tap", "text", "key", "swipe", "longpress", "drag", "keycombo", "open", "intent", "shell", "logcat", "ls", "cat", "getprop", "settings", "wm", "appops", "content", "permissions", "grant", "enable", "disable", "install", "uninstall", "clear", "pull", "push", "forward", "forward-remove", "clipset", "wake", "cdp", "evaluate"], description: "tap/text/key/swipe/longpress/drag/keycombo · open {pkg} · intent {command:\"am start -a ... -d url\"} · shell {command} · logcat {lines,filter} · ls/cat {remote} · getprop {name} · settings {mode:get|put|list,name,value} · permissions/grant/enable/disable {pkg[,permission]} · install {local} · pull/push {local,remote} · forward {local,remote} · clipset {text} · wake" }, x: { type: "number" }, y: { type: "number" }, x2: { type: "number" }, y2: { type: "number" }, ms: { type: "number", description: "duração do swipe/longpress (padrão 300/800)" }, text: { type: "string", description: "tap: rótulo · text/clipset: conteúdo" }, key: { type: "string" }, key2: { type: "string", description: "2ª tecla do keycombo" }, pkg: { type: "string" }, local: { type: "string" }, remote: { type: "string" }, command: { type: "string", description: "shell no device ou comando am validado" }, name: { type: "string", description: "getprop/settings name" }, value: { type: "string", description: "valor do settings put" }, mode: { type: "string", description: "settings: get|put|list" }, permission: { type: "string", description: "permissão p/ grant (ex: android.permission.CAMERA)" }, lines: { type: "number", description: "linhas do logcat (default 300, máx 2000)" }, filter: { type: "string", description: "filtro substring do logcat (separar por |)" }, tab: { type: "string", description: "cdp/evaluate: trecho de título/URL da aba do Chrome Android" }, method: { type: "string", description: "cdp: método CDP (ex: Runtime.evaluate, Page.captureScreenshot)" }, params: { type: "object", description: "cdp: parâmetros do método" }, js: { type: "string", description: "evaluate: expressão JS na aba (retorna o valor)" } }, required: ["action"] },
  run: async (a) => {
    const t0 = Date.now();
    const g = await ensureDevice(a.serial);
    if (!g.ok) return devOut({ status: "error", summary: g.summary, data: g.data || {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    const S = ["-s", g.dev.serial];
    const sh = (c, tmo) => adbRun([...S, "shell", c], tmo);
    let summary = "", data = { action: a.action };
    try {
      if (a.action === "evaluate") {
        if (!a.js) return devOut({ status: "error", summary: "evaluate precisa {js:\"expressão\"} — roda no Chrome do celular via CDP (Runtime.evaluate)", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        try {
          const ev = await acdpEvaluate(g.dev.serial, a.tab, a.js);
          const preview = ev.value === undefined ? "(undefined)" : JSON.stringify(ev.value)?.slice(0, 200);
          summary = `[cdp·android] evaluate ok · valor: ${preview}`;
          data = { action: "evaluate", value: ev.value, type: ev.type, target: ev.target };
        } catch (e) {
          return devOut({ status: "error", summary: `evaluate falhou: ${e.message} — liste as abas com cv_android_inspect {action:"tabs"} (abra o Chrome no celular se estiver vazio)`, data: { action: "evaluate" }, telemetry: { execution_time_ms: Date.now() - t0 } });
        }
      } else if (a.action === "cdp") {
        if (!a.method) return devOut({ status: "error", summary: "cdp precisa {method:\"Runtime.evaluate\", params:{...}} — ex: {action:\"cdp\", method:\"Runtime.evaluate\", params:{expression:\"document.title\",returnByValue:true}, tab:\"trecho\"}", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        try {
          const oc = await acdpSend(g.dev.serial, a.tab, String(a.method), a.params || {});
          const res = oc.result ?? null;
          const isEval = /Runtime\.evaluate/i.test(String(a.method));
          const val = isEval && res && typeof res === "object" && res.result ? res.result.value : undefined;
          summary = `[cdp·android] ${a.method} ok${val !== undefined ? ` · valor: ${JSON.stringify(val)?.slice(0, 200)}` : ""}`;
          data = { action: "cdp", method: String(a.method), value: val, target: oc.target, result: res && typeof res === "object" && typeof res.data === "string" && res.data.length > 300 ? { ...res, data: `(base64 ${res.data.length}B omitido — screenshot via cv_android_inspect {action:"screen"})` } : res };
        } catch (e) {
          return devOut({ status: "error", summary: `cdp falhou: ${e.message} — liste as abas com cv_android_inspect {action:"tabs"} (abra o Chrome no celular se estiver vazio)`, data: { action: "cdp", method: String(a.method) }, telemetry: { execution_time_ms: Date.now() - t0 } });
        }
      } else if (a.action === "tap") {
        if (a.x == null && a.text) { // acha por texto/desc na tela ATUAL e toca o centro
          const d = await sh("uiautomator dump /sdcard/.cv-ui.xml >/dev/null 2>&1; cat /sdcard/.cv-ui.xml 2>/dev/null; rm /sdcard/.cv-ui.xml 2>/dev/null", 15000);
          const els = parseUiXml(d.so, 300);
          const alvo = a.text.toLowerCase();
          const hit = els.find((e) => (e.t || "").toLowerCase().includes(alvo) || (e.d || "").toLowerCase().includes(alvo));
          if (!hit) return devOut({ status: "error", summary: `nenhum elemento com "${a.text}" na tela — cv_adb_extract lista o que existe (texto pode mudar após scroll; content-desc às vezes é o rótulo)`, data: { elementos: els.length }, telemetry: { execution_time_ms: Date.now() - t0 } });
          a.x = hit.cx; a.y = hit.cy;
          data.hit = { t: hit.t || hit.d, b: hit.b, cls: hit.cls };
        }
        if (a.x == null || a.y == null) return devOut({ status: "error", summary: "tap precisa {x,y} OU {text:\"rótulo na tela\"}", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        const r = await sh(`input tap ${Math.round(a.x)} ${Math.round(a.y)}`);
        summary = `tap ${Math.round(a.x)},${Math.round(a.y)}${data.hit ? ` (alvo "${data.hit.t}")` : ""} — ${r.code === 0 ? "enviado" : `falhou: ${r.se || "rc " + r.code}`}`;
      } else if (a.action === "text") {
        if (!a.text) return devOut({ status: "error", summary: "text precisa {text}", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        // shell do device é outra camada de shell: allowlist de caracteres seguros (espaço → %s,
        // resto fora da lista descartado) — aspas/backtick/$/; etc. nunca chegam ao device.
        const txt = String(a.text).replace(/ /g, "%s").replace(/[^A-Za-z0-9%.,:!?@#*+=_/-]/g, "");
        const r = await sh(`input text ${txt}`);
        summary = `texto digitado (${String(a.text).length} chars) — ${r.code === 0 ? "enviado (campo em foco? confira no extract)" : `falhou: ${r.se || "rc " + r.code}`}`;
      } else if (a.action === "key") {
        const KEY = { back: 4, home: 3, enter: 66, del: 67, tab: 61, up: 19, down: 20, left: 21, right: 22, volup: 24, voldown: 25, power: 26, menu: 82, recents: 187 };
        const kc = KEY[String(a.key || "").toLowerCase()] ?? (Number.isInteger(+a.key) ? +a.key : null);
        if (kc == null) return devOut({ status: "error", summary: `key "${a.key}" desconhecida — use ${Object.keys(KEY).join("|")} ou keyevent numérico`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        const r = await sh(`input keyevent ${kc}`);
        summary = `keyevent ${a.key}(${kc}) — ${r.code === 0 ? "enviado" : `falhou: ${r.se || "rc " + r.code}`}`;
      } else if (a.action === "swipe") {
        if ([a.x, a.y, a.x2, a.y2].some((v) => v == null)) return devOut({ status: "error", summary: "swipe precisa {x,y,x2,y2[,ms]}", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        await sh(`input swipe ${Math.round(a.x)} ${Math.round(a.y)} ${Math.round(a.x2)} ${Math.round(a.y2)} ${Math.round(Number(a.ms) || 300)}`);
        summary = `swipe ${Math.round(a.x)},${Math.round(a.y)} → ${Math.round(a.x2)},${Math.round(a.y2)} enviado`;
      } else if (a.action === "open") {
        if (!a.pkg) return devOut({ status: "error", summary: "open precisa {pkg} — lista em cv_adb_extract (apps)", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        const r = await sh(`monkey -p ${String(a.pkg).replace(/[^A-Za-z0-9._]/g, "")} -c android.intent.category.LAUNCHER 1`, 20000);
        summary = `open ${a.pkg} — ${/Events injected: 1/i.test(r.so) ? "aberto" : `falhou: ${(r.so || r.se).split("\n")[0] || "rc " + r.code}`}`;
      } else if (a.action === "install") {
        if (!a.local) return devOut({ status: "error", summary: "install precisa {local: caminho do .apk}", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        const r = await adbRun([...S, "install", "-r", a.local], 120000);
        summary = `install ${a.local} — ${/Success|sucesso/i.test(r.so) ? "OK" : r.se || r.so || "falhou"}`;
      } else if (a.action === "uninstall") {
        if (!a.pkg) return devOut({ status: "error", summary: "uninstall precisa {pkg}", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        const r = await adbRun([...S, "uninstall", String(a.pkg).replace(/[^A-Za-z0-9._]/g, "")], 60000);
        summary = `uninstall ${a.pkg} — ${/Success/i.test(r.so) ? "OK" : r.se || r.so || "falhou"}`;
      } else if (a.action === "clear") {
        if (!a.pkg) return devOut({ status: "error", summary: "clear precisa {pkg}", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        const r = await sh(`pm clear ${String(a.pkg).replace(/[^A-Za-z0-9._]/g, "")}`);
        summary = `pm clear ${a.pkg} — ${/Success/i.test(r.so) ? "dados apagados" : r.se || r.so || "falhou"}`;
      } else if (a.action === "pull" || a.action === "push") {
        if (!a.local || !a.remote) return devOut({ status: "error", summary: `${a.action} precisa {local, remote}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        const r = await adbRun(a.action === "pull" ? [...S, "pull", a.remote, a.local] : [...S, "push", a.local, a.remote], 120000);
        summary = `${a.action} — ${r.code === 0 ? `${r.so.split("\n")[0] || "OK"}` : r.se || "falhou"}`;
      } else if (a.action === "wake") {
        await sh("input keyevent KEYCODE_WAKEUP");
        summary = "wake enviado (tela acordada)";
      } else if (a.action === "longpress" || a.action === "drag") {
        const dur = a.action === "drag" ? Math.max(Math.round(Number(a.ms) || 800), 400) : Math.max(Math.round(Number(a.ms) || 800), 400);
        if (a.action === "longpress" && (a.x == null || a.y == null)) return devOut({ status: "error", summary: "longpress precisa {x,y[,ms]}", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        if (a.action === "drag" && [a.x, a.y, a.x2, a.y2].some((v) => v == null)) return devOut({ status: "error", summary: "drag precisa {x,y,x2,y2[,ms]}", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        const r = a.action === "longpress"
          ? await sh(`input swipe ${Math.round(a.x)} ${Math.round(a.y)} ${Math.round(a.x)} ${Math.round(a.y)} ${dur}`)
          : await sh(`input draganddrop ${Math.round(a.x)} ${Math.round(a.y)} ${Math.round(a.x2)} ${Math.round(a.y2)} ${dur}`);
        summary = `${a.action} enviado (${dur}ms) — ${r.code === 0 ? "OK" : r.se || "falhou"}`;
      } else if (a.action === "keycombo") {
        const KC = { ctrl_left: 113, ctrl_right: 114, alt_left: 57, shift_left: 59, meta_left: 313, a: 29, c: 31, v: 46, x: 52, z: 44, s: 47, tab: 61, enter: 66, esc: 111, del: 67 };
        const k1 = KC[String(a.key || "").toLowerCase()], k2 = KC[String(a.key2 || "").toLowerCase()];
        if (k1 == null || k2 == null) return devOut({ status: "error", summary: `keycombo precisa {key,key2} de: ${Object.keys(KC).join("|")}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        const r = await sh(`input keycombination ${k1} ${k2}`);
        summary = `keycombination ${a.key}+${a.key2} — ${r.code === 0 ? "enviado" : (r.se || "falhou (Android antigo não suporta keycombination)")}`;
      } else if (a.action === "intent") {
        const cmd = String(a.command || "").trim();
        if (!/^am\s+(start|startservice|broadcast)\b/.test(cmd) || /[;&|$`<>\\'"]/.test(cmd))
          return devOut({ status: "error", summary: "intent exige command \"am start|startservice|broadcast -a ACTION [-d URL] [-t MIME] [-n pkg/cls]\" sem aspas/metacaracteres de shell", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        const r = await sh(cmd, 20000);
        const err = (r.so || r.se || "").match(/Error:[^\n]*/i);
        summary = err ? `intent falhou: ${err[0].slice(0, 160)}` : `intent enviado: ${cmd.slice(0, 120)}`;
        data.intent = cmd.slice(0, 200);
      } else if (a.action === "shell") {
        const cmd = String(a.command || "").trim();
        if (!cmd) return devOut({ status: "error", summary: "shell precisa {command} executado NO device", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        const r = await sh(cmd.slice(0, 2000), 60000);
        const out = String(r.so || r.se || "").slice(0, 20000);
        summary = `shell no device (exit ${r.code}) — saída em data.output`;
        data.output = out;
        data.exitCode = r.code;
      } else if (a.action === "logcat") {
        const n = Math.min(Math.max(Number(a.lines) || 300, 10), 2000);
        const r = await adbRun([...S, "logcat", "-d", "-t", String(n)], 30000);
        let lines = String(r.so || "").split("\n");
        if (a.filter) {
          const needles = String(a.filter).split("|").map((s) => s.trim().toLowerCase()).filter(Boolean);
          lines = lines.filter((l) => needles.some((nd) => l.toLowerCase().includes(nd)));
        }
        data.logcat = lines.slice(-300).join("\n").slice(0, 20000);
        data.matched = lines.length;
        summary = `logcat: últimas ${n} linhas${a.filter ? ` filtradas por "${String(a.filter).slice(0, 60)}"` : ""} — ${lines.length} match(es) (cauda em data.logcat)`;
      } else if (a.action === "ls" || a.action === "cat") {
        const remote = String(a.remote || "").replace(/['";$`\\]/g, "");
        if (!remote) return devOut({ status: "error", summary: `${a.action} precisa {remote: caminho no device}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        const cmd = a.action === "ls" ? `ls -la ${remote}` : `head -c 20000 ${remote}`;
        const r = await sh(cmd, 30000);
        if (r.code !== 0) return devOut({ status: "error", summary: `${a.action} ${remote} falhou: ${(r.se || r.so || "rc " + r.code).slice(0, 200)}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        data.output = String(r.so).slice(0, 20000);
        summary = `${a.action} ${remote} — ${data.output.split("\n").length} linha(s)`;
      } else if (a.action === "getprop") {
        const name = String(a.name || "ro.build.version.release").replace(/[^A-Za-z0-9._-]/g, "");
        const r = await sh(name === "all" ? "getprop" : `getprop ${name}`);
        data.output = String(r.so).slice(0, 8000);
        summary = `getprop ${name}: ${data.output.split("\n")[0] || "(vazio)"}`;
      } else if (a.action === "settings") {
        const mode = ["get", "put", "list"].includes(a.mode) ? a.mode : "get";
        const name = String(a.name || "").replace(/[^A-Za-z0-9._-]/g, "");
        if (!name && mode !== "list") return devOut({ status: "error", summary: "settings precisa {name} (mode get|put|list)", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        let cmd;
        if (mode === "list") cmd = "settings list global";
        else if (mode === "put") {
          if (a.value === undefined || /[;&|$`'"]/.test(String(a.value))) return devOut({ status: "error", summary: "settings put precisa {value} sem metacaracteres", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
          cmd = `settings put global ${name} ${String(a.value).replace(/\s+/g, "_")}`;
        } else cmd = `settings get global ${name}`;
        const r = await sh(cmd, 20000);
        data.output = String(r.so || r.se || "").slice(0, 8000);
        summary = `settings ${mode} ${name}: ${(data.output.split("\n")[0] || "").slice(0, 160)}`;
      } else if (a.action === "wm") {
        const mode = ["size", "density"].includes(a.mode) ? a.mode : "size";
        const what = a.mode === "density" ? "density" : "size";
        let cmd;
        if (a.value === undefined || a.value === "" || a.value === "get") cmd = `wm ${what}`;
        else if (a.value === "reset") cmd = `wm ${what} reset`;
        else if (mode === "size" && /^\d+x\d+$/.test(String(a.value))) cmd = `wm size ${a.value}`;
        else if (mode === "density" && /^\d+$/.test(String(a.value))) cmd = `wm density ${a.value}`;
        else return devOut({ status: "error", summary: `wm ${mode} exige value "get"|"reset"|"${mode === "size" ? "WxH" : "número"}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        const r = await sh(cmd, 15000);
        data.output = String(r.so || r.se || "").trim().slice(0, 2000);
        summary = `${cmd}: ${data.output.split("\n").slice(0, 3).join(" | ").slice(0, 200) || "(sem saída — override aplicado)"}`;
      } else if (a.action === "appops") {
        const pkg = String(a.pkg || "").replace(/[^A-Za-z0-9._]/g, "");
        if (!pkg) return devOut({ status: "error", summary: "appops precisa {pkg} (opcional: {name:operação, value:allow|deny|ignore|default} p/ setar)", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        const op = String(a.name || "").replace(/[^A-Za-z0-9_]/g, "");
        const val = ["allow", "deny", "ignore", "default"].includes(a.value) ? a.value : null;
        const cmd = op && val ? `cmd appops set ${pkg} ${op} ${val}` : `cmd appops get ${pkg}`;
        const r = await sh(cmd, 20000);
        data.output = String(r.so || r.se || "").slice(0, 8000);
        summary = op && val ? `appops ${pkg} ${op} ${val} aplicado` : `appops de ${pkg} (${data.output.split("\n").filter(Boolean).length} linhas)`;
      } else if (a.action === "content") {
        const uri = String(a.remote || a.text || "").trim();
        if (!/^content:\/\/[A-Za-z0-9._\-/%]+$/.test(uri)) return devOut({ status: "error", summary: "content precisa {remote:\"content://com.exemplo.provider/tabela\"} (sem espaços/aspas)", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        const r = await sh(`content query --uri ${uri}`, 30000);
        data.output = String(r.so || r.se || "").slice(0, 12000);
        summary = `content query ${uri}: ${data.output.split("\n").filter(Boolean).length} linha(s)`;
      } else if (a.action === "permissions" || a.action === "grant" || a.action === "enable" || a.action === "disable") {
        const pkg = String(a.pkg || "").replace(/[^A-Za-z0-9._]/g, "");
        if (!pkg) return devOut({ status: "error", summary: `${a.action} precisa {pkg}`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        let r;
        if (a.action === "permissions") {
          r = await sh(`dumpsys package ${pkg} | grep -A2 -i permission`, 30000);
          data.output = String(r.so || r.se || "").slice(0, 12000);
          summary = `permissões de ${pkg} (dumpsys) — cauda em data.output`;
        } else if (a.action === "grant") {
          const perm = String(a.permission || "").replace(/[^A-Za-z0-9._]/g, "");
          if (!perm) return devOut({ status: "error", summary: "grant precisa {pkg,permission} (ex: android.permission.CAMERA)", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
          r = await sh(`pm grant ${pkg} ${perm}`);
          summary = r.code === 0 ? `grant ${perm} p/ ${pkg} OK` : `grant falhou: ${(r.se || r.so || "").slice(0, 160)}`;
        } else {
          r = await sh(`pm ${a.action === "enable" ? "enable" : "disable-user"} ${pkg}`);
          summary = `${a.action} ${pkg} — ${r.code === 0 ? String(r.so).split("\n")[0] : (r.se || "falhou")}`;
        }
      } else if (a.action === "forward" || a.action === "forward-remove") {
        const lp = Math.round(Number(a.local) || 0), rp = Math.round(Number(a.remote) || 0);
        if (!lp || !rp) return devOut({ status: "error", summary: `${a.action} precisa {local,remote} como portas (ex: local 8080 remote 8080)`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        const r = a.action === "forward" ? await adbRun([...S, "forward", `tcp:${lp}`, `tcp:${rp}`], 15000) : await adbRun([...S, "forward", "--remove", `tcp:${lp}`], 15000);
        summary = `${a.action} tcp:${lp}→tcp:${rp} — ${r.code === 0 ? "OK" : (r.se || r.so || "falhou")}`;
      } else if (a.action === "clipset") {
        if (!a.text) return devOut({ status: "error", summary: "clipset precisa {text}", data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
        const safe = String(a.text).replace(/['";$`\\]/g, "").slice(0, 500);
        const r = await sh(`cmd clipboard set -l canivete ${safe}`);
        summary = r.code === 0 ? `clipboard do device atualizado (${safe.length} chars, valor não ecoado)` : `clipset falhou (Android pode negar sem app em foco): ${(r.se || r.so || "").slice(0, 160)}`;
      } else return devOut({ status: "error", summary: `action "${a.action}" desconhecida`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    } finally {
      try { await adbRun([...S, "shell", "rm -f /sdcard/.cv-ui.xml"], 5000); } catch {}
    }
    return devOut({ summary, data, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_adb_extract", reason: "Ver o efeito na tela (delta)" }] });
  },
});

// ---- cv_adb_screen: screenshot → PNG no disco (agente lê a imagem e VÊ a tela) ----
reg("cv_adb_screen", {
  description: "Screenshot do Android → PNG no disco (leia o arquivo p/ VER a tela; o extract dá a estrutura, a imagem dá o visual). Ex: {} · {serial}. Destrutivo não — cria arquivo só nosso em /sdcard e remove em seguida.",
  inputSchema: { type: "object", properties: { serial: { type: "string" }, scale: { type: "number", description: "escala 0.1-1 do PNG final via ffmpeg (default 1 = original)" } }, required: [] },
  run: async ({ serial, scale }) => {
    const t0 = Date.now();
    const g = await ensureDevice(serial);
    if (!g.ok) return devOut({ status: "error", summary: g.summary, data: g.data || {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    const S = ["-s", g.dev.serial];
    const rem = "/sdcard/.cv-shot.png";
    const f = join(tmpdir(), `opencode-adb-${Date.now().toString(36)}.png`);
    // caminho rápido documentado: exec-out = PNG direto no stdout do adb (1 RTT, sem
    // arquivo no device nem pull). Fallback: screencap no device + pull (clássico).
    let pulled = false;
    try {
      const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
      const r = await exec("bash", ["-c", `${q(ADB_BIN())} -s ${q(g.dev.serial)} exec-out screencap -p > ${q(f)}`], { timeout: 30000 });
      pulled = r.code === 0 && statSync(f).size > 1000;
    } catch {}
    if (!pulled) {
      const cap = await adbRun([...S, "shell", `screencap -p ${rem}`], 20000);
      if (cap.code !== 0) return devOut({ status: "error", summary: `screencap falhou: ${cap.se || "sem resposta"} — tela bloqueada não impede, mas device sumido sim (cv_adb_status)`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
      const pull = await adbRun([...S, "pull", rem, f], 30000);
      try { await adbRun([...S, "shell", `rm -f ${rem}`], 5000); } catch {}
      if (pull.code !== 0) return devOut({ status: "error", summary: `pull falhou: ${pull.se || pull.so || "timeout"} — tente de novo (WiFi lento?)`, data: {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    let finalFile = f;
    const sc = Number(scale);
    if (Number.isFinite(sc) && sc > 0 && sc < 1) {
      const scaled = f.replace(/\.png$/, "-scaled.png");
      const fr = await exec("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", f, "-vf", `scale=iw*${sc.toFixed(2)}:-1`, "-y", scaled], { timeout: 30000 });
      if (fr.code === 0) finalFile = scaled;
    }
    const bytes = (await import("node:fs")).statSync(finalFile).size;
    return devOut({ summary: `screenshot ${bytes}B → ${finalFile}${finalFile !== f ? ` (escala ${sc})` : ""} — leia o arquivo p/ ver a tela`, data: { file: finalFile, bytes, serial: g.dev.serial, ...(finalFile !== f ? { original: f } : {}) }, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_adb_extract", reason: "Estrutura dos elementos da tela" }] });
  },
});

// ---- cv_adb_tabs: abas do Chrome Android via CDP (equivalente móvel do tabs.list) ----
reg("cv_adb_tabs", {
  description: "Lista abas do Chrome ANDROID via CDP (forward adb p/ chrome_devtools_remote): id/título/URL de cada página — mire cdp/evaluate/screencast por tabId ou trecho. Não toca em nada no aparelho além do forward local.",
  inputSchema: { type: "object", properties: { serial: { type: "string" }, filter: { type: "string", description: "trecho em título/URL" }, max: { type: "number", default: 30, description: "abas nesta página (default 30)" } }, required: [] },
  run: async ({ serial, filter, max = 30 }) => {
    const t0 = Date.now();
    const g = await ensureDevice(serial);
    if (!g.ok) return devOut({ status: "error", summary: g.summary, data: g.data || {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    let targets;
    try { targets = await acdpTargets(g.dev.serial); }
    catch (e) { return devOut({ status: "error", summary: `${e.message} — abra o Chrome no celular e tente de novo`, data: { serial: g.dev.serial }, telemetry: { execution_time_ms: Date.now() - t0 } }); }
    const pages = targets.filter((t) => t.type === "page");
    const needle = String(filter || "").trim().toLowerCase();
    const kept = needle ? pages.filter((t) => String(t.url || "").toLowerCase().includes(needle) || String(t.title || "").toLowerCase().includes(needle)) : pages;
    const cap = Math.min(Math.max(Number(max) || 30, 1), 120);
    const tabs = kept.slice(0, cap).map((t) => ({ id: t.id, title: String(t.title || "").slice(0, 120), url: String(t.url || "").slice(0, 200) }));
    return devOut({ summary: `${kept.length} aba(s) do Chrome Android via CDP${kept.length > tabs.length ? ` (mostrando ${tabs.length})` : ""}`, data: { serial: g.dev.serial, tabs, total: kept.length }, telemetry: { execution_time_ms: Date.now() - t0 } });
  },
});

// ---- cv_adb_screencast: sequência de quadros de uma aba do Chrome Android (CDP) ----
reg("cv_adb_screencast", {
  description: "Captura SEQUENCIAL de quadros de uma aba do Chrome ANDROID via CDP (Page.screencastFrame): grava durationMs, salva quadros amostrados em disco + folha de contato (imagem inline) + meta.json. Aba em fundo não renderiza (0 quadros vêm com visibility no erro) — capture a aba aberta no Chrome do celular. Equivalente móvel de cv_owner_inspect {action:\"screencast\"}.",
  inputSchema: { type: "object", properties: { serial: { type: "string" }, tab: { type: "string", description: "trecho de título/URL da aba" }, durationMs: { type: "number", default: 2500, description: "duração da captura (250-15000ms)" }, maxFrames: { type: "number", default: 240, description: "máximo de quadros coletados na origem" }, everyNthFrame: { type: "number", default: 1, description: "1 = todos; >1 reduz a taxa na origem (CDP)" }, width: { type: "number", default: 640, description: "largura máxima dos quadros (160-1920)" }, quality: { type: "number", default: 60, description: "qualidade JPEG (10-100)" }, returnFrames: { type: "number", default: 48, description: "quadros devolvidos/salvos (amostra uniforme; máx 96)" } }, required: [] },
  run: async ({ serial, tab, durationMs, maxFrames, everyNthFrame, width, quality, returnFrames }) => {
    const t0 = Date.now();
    const g = await ensureDevice(serial);
    if (!g.ok) return devOut({ status: "error", summary: g.summary, data: g.data || {}, telemetry: { execution_time_ms: Date.now() - t0 } });
    const dur = Math.min(15000, Math.max(250, Math.round(Number(durationMs) || 2500)));
    let sc;
    try {
      sc = await acdpScreencast(g.dev.serial, tab, { durationMs: dur, maxFrames, everyNthFrame, width, quality, returnFrames });
    } catch (e) {
      return devOut({ status: "error", summary: `${e.message} — liste com cv_android_inspect {action:"tabs"} (abra o Chrome no celular se estiver vazio)`, data: { action: "screencast", serial: g.dev.serial }, telemetry: { execution_time_ms: Date.now() - t0 }, next: [{ tool: "cv_android_inspect", reason: "Listar as abas do Chrome Android via CDP" }] });
    }
    if (!sc.frames.length) {
      const vis = sc.vis || {};
      return devOut({ status: "error", summary: `screencast zero quadros em ${dur}ms (capturados=${sc.count}; visibility=${vis.vs ?? "?"} hidden=${vis.hidden ?? "?"}) — aba em fundo não renderiza: abra a aba no Chrome do celular e repita; estática = cv_android_inspect {action:"screen"}`, data: { action: "screencast", captured: sc.count, vis, tab: sc.tab }, telemetry: { execution_time_ms: Date.now() - t0 } });
    }
    const saved = acdpSaveScreencast(sc.frames, { tab: sc.tab, captured: sc.count, durationMs: dur, vis: sc.vis });
    if (!saved.files.length) return devOut({ status: "error", summary: "screencast: quadros recebidos mas falha ao salvar em disco — tente de novo", data: { action: "screencast", captured: sc.count, tab: sc.tab }, telemetry: { execution_time_ms: Date.now() - t0 } });
    const imgB64 = saved.sheet ? readFileSync(saved.sheet).toString("base64") : String(sc.frames[0].data || "");
    const summary = `screencast ${sc.tab.title || ""} — ${sc.tab.url || ""}: ${sc.count} quadros em ${dur}ms${saved.fps ? ` (~${saved.fps} fps)` : ""}, ${saved.files.length} salvos em ${saved.dir} | ${saved.sheet ? `folha de contato (${saved.sheet})` : "primeiro quadro"} inline${saved.sheetErr ? ` | folha falhou: ${saved.sheetErr}` : ""} | timestamps em meta.json${sc.count <= 2 ? " | poucos quadros: página quase estática — interaja durante a captura p/ movimento" : ""}`;
    return { content: [{ type: "text", text: summary }, { type: "image", data: imgB64, mimeType: "image/jpeg" }] };
  },
});
