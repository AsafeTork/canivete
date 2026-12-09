// canivete — engenharia reversa local: ELF/APK/strings/símbolos/desmontagem/traço.
// Usa binutils do sistema (strings/readelf/nm/objdump/ldd/strace) — nada sai da máquina.
// radare2/Ghidra/jadx/apktool/frida não instalados são reportados, nunca fingidos.
import { statSync } from "node:fs";
import { reg, devOut, exec, fpath, humanSize, trimOut } from "./ctx.mjs";

const OPTIONAL = ["radare2", "r2", "ghidra", "jadx", "apktool", "aapt2", "frida", "rz-bin", "cutter"];
const cap = (s, n = 6000) => trimOut(String(s || ""), n);

async function toolPresent(name) {
  try {
    const r = await exec("bash", ["-lc", `command -v ${name}`], { timeout: 5000 });
    return r.code === 0;
  } catch { return false; }
}

async function optionalTools() {
  const out = {};
  for (const t of OPTIONAL) out[t] = await toolPresent(t);
  return out;
}

function resolveFile(p) {
  const file = fpath(String(p || ""));
  const st = statSync(file);
  if (!st.isFile()) throw new Error("não é arquivo");
  return { file, size: st.size };
}

const runCap = async (cmd, args, limit = 6000, timeout = 60000) => {
  const r = await exec(cmd, args, { timeout });
  return { code: r.code, text: cap(r.so || r.se || "", limit), err: (r.se || "").slice(0, 300) };
};

reg("cv_reverse", {
  description: "Engenharia reversa local (binutils): analyze (tipo/hash/ELF/símbolos/ldd), strings, symbols, disasm (objdump), hex, apk (manifesto/permissões/strings do dex), trace (strace com execute:true). Nada sai da máquina. Ex: {action:\"strings\",path:\"/bin/ls\",grep:\"usage\"}.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["analyze", "strings", "symbols", "disasm", "hex", "apk", "trace"], default: "analyze" },
      path: { type: "string", description: "binário/APK (analyze|strings|symbols|disasm|hex|apk)" },
      grep: { type: "string", description: "filtro substring/regex sobre as linhas (strings)" },
      minLen: { type: "number", description: "comprimento mínimo da string (default 6)" },
      limit: { type: "number", description: "máx linhas retornadas (default 200, máx 1000)" },
      startAddress: { type: "string", description: "endereço inicial hex p/ disasm (ex: 0x401000)" },
      offset: { type: "number", description: "offset do hexdump" },
      length: { type: "number", description: "bytes do hexdump (default 4096, máx 65536)" },
      command: { type: "array", items: { type: "string" }, description: "comando a traçar, como array (trace)" },
      execute: { type: "boolean", description: "trace executa o alvo — exija true ciente do risco" },
      timeoutSec: { type: "number", description: "timeout do trace em s (default 15, máx 60)" },
    },
    required: [],
  },
  run: async (a = {}) => {
    const t0 = Date.now();
    const action = a.action || "analyze";
    const fail = (summary, data = {}) => devOut({ status: "error", summary, data: { action, ...data }, telemetry: { execution_time_ms: Date.now() - t0 } });
    try {
      if (action === "trace") {
        if (a.execute !== true) return fail("trace exige execute:true (executa o alvo sob strace nesta máquina)", {});
        const cmd = Array.isArray(a.command) ? a.command.map(String).slice(0, 20) : [];
        if (!cmd.length || !cmd[0]) return fail("trace exige command como array [binário, ...args]");
        const tmo = Math.min(Math.max(Number(a.timeoutSec) || 15, 1), 60);
        const r = await exec("strace", ["-f", "-c", "--", ...cmd], { timeout: tmo * 1000 });
        const outTxt = cap((r.so || "") + (r.se || ""), 8000);
        return devOut({
          summary: `trace de "${cmd.join(" ")}" (${tmo}s máx, exit ${r.code}${r.killed ? ", MATOU NO TIMEOUT" : ""}) — resumo strace abaixo`,
          data: { action, command: cmd, exitCode: r.code, killed: !!r.killed, strace: outTxt },
          telemetry: { execution_time_ms: Date.now() - t0 },
        });
      }
      let file, size;
      try { ({ file, size } = resolveFile(a.path)); }
      catch (e) { return fail(`arquivo não encontrado: ${String(a.path || "").slice(0, 120)} (${e.message})`); }
      const limit = Math.min(Math.max(Number(a.limit) || 200, 1), 1000);
      if (action === "analyze") {
        const [type, sha, elf, dyn, linked, opt] = await Promise.all([
          runCap("file", ["-b", file], 500),
          runCap("sha256sum", [file], 200),
          runCap("readelf", ["-h", file], 3000),
          runCap("nm", ["-D", "--defined-only", file], 3000),
          runCap("ldd", [file], 2000),
          optionalTools(),
        ]);
        const present = Object.entries(opt).filter(([, v]) => v).map(([k]) => k);
        return devOut({
          summary: `${file} (${humanSize(size)}) — ${type.text.trim().slice(0, 160)}${present.length ? `; RE extra: ${present.join(", ")}` : "; sem radare2/ghidra/jadx instalados (só binutils)"}`,
          data: { action, file, size, type: type.text.trim(), sha256: (sha.text.trim().split(/\s+/)[0] || null), elfHeader: elf.code === 0 ? elf.text : null, dynamicSymbols: dyn.code === 0 ? dyn.text : null, linked: linked.code === 0 ? linked.text : null, optionalTools: opt },
          telemetry: { execution_time_ms: Date.now() - t0 },
        });
      }
      if (action === "strings") {
        const minLen = Math.min(Math.max(Number(a.minLen) || 6, 3), 32);
        const r = await exec("strings", ["-n", String(minLen), file], { timeout: 120000 });
        if (r.code !== 0) return fail(`strings falhou: ${(r.se || "").trim().slice(0, 200)}`);
        let lines = (r.so || "").split("\n");
        const total = lines.length;
        if (a.grep) {
          let re;
          try { re = new RegExp(String(a.grep), "i"); } catch { re = null; }
          lines = re ? lines.filter((l) => re.test(l)) : lines.filter((l) => l.toLowerCase().includes(String(a.grep).toLowerCase()));
        }
        const picked = lines.slice(0, limit);
        return devOut({
          summary: `${file}: ${total} strings (min ${minLen})${a.grep ? `, ${lines.length} com "${String(a.grep).slice(0, 40)}"` : ""} — mostrando ${picked.length}`,
          data: { action, file, totalStrings: total, matched: lines.length, strings: picked },
          telemetry: { execution_time_ms: Date.now() - t0 },
        });
      }
      if (action === "symbols") {
        const r = await runCap("nm", ["-C", file], 10000, 120000);
        if (r.code !== 0) {
          const dyn = await runCap("nm", ["-D", "-C", file], 10000, 120000);
          if (dyn.code !== 0) return fail(`nm falhou (sem símbolos?): ${dyn.err || r.err}`);
          return devOut({ summary: `${file}: símbolos dinâmicos demangled`, data: { action, file, symbols: dyn.text }, telemetry: { execution_time_ms: Date.now() - t0 } });
        }
        return devOut({ summary: `${file}: tabela de símbolos (demangled)`, data: { action, file, symbols: r.text }, telemetry: { execution_time_ms: Date.now() - t0 } });
      }
      if (action === "disasm") {
        const args = ["-d", "--no-show-raw-insn"];
        if (a.startAddress && /^0x[0-9a-fA-F]+$/.test(String(a.startAddress))) args.push(`--start-address=${a.startAddress}`);
        args.push(file);
        const r = await runCap("objdump", args, 12000, 120000);
        if (r.code !== 0) return fail(`objdump falhou: ${r.err || "arquivo não é ELF/PE executável"}`);
        return devOut({ summary: `${file}: desmontagem${a.startAddress ? ` desde ${a.startAddress}` : ""} (capada — use startAddress p/ trechos)`, data: { action, file, disasm: r.text }, telemetry: { execution_time_ms: Date.now() - t0 } });
      }
      if (action === "hex") {
        const off = Math.max(Number(a.offset) || 0, 0);
        const len = Math.min(Math.max(Number(a.length) || 4096, 16), 65536);
        const r = await exec("od", ["-A", "x", "-t", "x1z", "-j", String(off), "-N", String(len), file], { timeout: 30000 });
        if (r.code !== 0) return fail(`hexdump falhou: ${(r.se || "").trim().slice(0, 200)}`);
        return devOut({ summary: `${file}: hexdump offset=${off} len=${len}`, data: { action, file, offset: off, length: len, hex: cap(r.so, 12000) }, telemetry: { execution_time_ms: Date.now() - t0 } });
      }
      if (action === "apk") {
        const script = [
          "import sys,zipfile,re",
          "z=zipfile.ZipFile(sys.argv[1])",
          "names=z.namelist()",
          "print('ENTRIES',len(names))",
          "print('\\n'.join(sorted(names)[:300]))",
          "pat=re.compile(rb'[ -~]{5,}')",
          "for n in ['AndroidManifest.xml']+[x for x in names if x.endswith('.dex')]:",
          "    try: data=z.read(n)",
          "    except Exception: continue",
          "    hits=[s.decode('utf-8','ignore') for s in pat.findall(data)]",
          "    keep=[s for s in hits if re.search(r'permission|ACTION|http|\\.so|\\.dex|package|activity|service|receiver|provider',s,re.I)]",
          "    print('STRINGS',n,len(hits))",
          "    print('\\n'.join(keep[:400]))",
        ].join("\n");
        const r = await exec("python3", ["-c", script, file], { timeout: 120000 });
        if (r.code !== 0) return fail(`análise APK falhou: ${(r.se || "").trim().slice(0, 240)} — é .apk válido?`);
        const opt = await optionalTools();
        return devOut({
          summary: `${file} (${humanSize(size)}): APK — entradas + strings de manifesto/dex abaixo${opt.aapt2 ? "" : " (sem aapt2/apktool: permissões exatas exigem eles)"}`,
          data: { action, file, size, listing: cap(r.so, 12000), optionalTools: opt },
          telemetry: { execution_time_ms: Date.now() - t0 },
        });
      }
      return fail(`action "${action}" inválida — use analyze|strings|symbols|disasm|hex|apk|trace`);
    } catch (e) {
      return fail(`reversa falhou: ${String(e && e.message ? e.message : e).slice(0, 240)}`);
    }
  },
});
