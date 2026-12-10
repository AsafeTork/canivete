// id: test-run — runner genérico de testes (sem nome de arquivo): traduz falha em módulo+linha
// Uso: node test/run.mjs [--grep <re>] [arquivos...]  (default: test/snapshot.mjs test/smoke.mjs)
// Cada suíte declara `export const tests = [{label, fn}]` OU só roda (legado): o runner captura
// o stack do erro, resolve o id: do cabeçalho do arquivo e imprime "módulo (id) linha N".
// Flags: --speed mede ms por teste; --maxout N trunca saída (default 2000 chars).
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const speed = args.includes("--speed");
let grepRe = null;
let maxOut = 2000;
const files = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--grep") grepRe = new RegExp(args[++i] || "", "i");
  else if (args[i] === "--maxout") maxOut = Math.max(200, Number(args[++i]) || 2000);
  else if (!args[i].startsWith("--")) files.push(args[i]);
}
const ROOT = resolve(dirname(new URL(import.meta.url).pathname), "..");
const suiteFiles = files.length ? files : ["test/snapshot.mjs", "test/smoke.mjs"];
const idCache = new Map();

function moduleId(file) {
  const abs = resolve(ROOT, file);
  if (idCache.has(abs)) return idCache.get(abs);
  let id = file;
  try {
    const first = String(readFileSync(abs, "utf8").split("\n")[0]);
    const m = first.match(/id:\s*([a-z0-9_-]+)/i);
    if (m) id = m[1];
  } catch {}
  idCache.set(abs, id);
  return id;
}

function locate(err) {
  const stack = String((err && err.stack) || err || "");
  const lines = stack.split("\n").slice(0, 6);
  for (const ln of lines) {
    const m = ln.match(/\(?([^()\s]+\.(?:mjs|js)):(\d+):(\d+)\)?/);
    if (!m) continue;
    const file = m[1].replace(/^.*?(src|test|extension|scripts)\//, "$1/");
    return { file, line: Number(m[2]), col: Number(m[3]), id: moduleId(file), frame: ln.trim().slice(0, 160) };
  }
  return null;
}

let pass = 0, fail = 0;
const t0all = Date.now();
for (const f of suiteFiles) {
  const abs = resolve(ROOT, f);
  if (!existsSync(abs)) { console.log(`FAIL (arquivo ausente) ${f}`); fail++; continue; }
  let mod = null;
  const t0 = Date.now();
  try {
    mod = await Promise.race([
      import(pathToFileURL(abs).href + `?t=${Date.now()}`),
      new Promise((_, rej) => setTimeout(() => rej(new Error("import timeout 60s")), 60000)),
    ]);
  }
  catch (e) {
    const loc = locate(e);
    console.log(`FAIL ${f} :: ${loc ? `${loc.id} (${loc.file}:${loc.line})` : e.message}`.slice(0, maxOut));
    fail++;
    continue;
  }
  const tests = Array.isArray(mod?.tests) ? mod.tests : null;
  const ms = Date.now() - t0;
  if (!tests) {
    // suíte legada (snapshot/smoke) já imprime seus próprios PASS/FAIL e sai com código
    console.log(`-- ${f} (legado, ${ms}ms)`);
    pass++;
    continue;
  }
  for (const t of tests) {
    if (grepRe && !grepRe.test(`${t.label} ${f}`)) continue;
    const ts = Date.now();
    try {
      await t.fn();
      pass++;
      if (speed) console.log(`PASS ${t.label} :: ${Date.now() - ts}ms`);
      else console.log(`PASS ${t.label}`);
    } catch (e) {
      fail++;
      const loc = locate(e);
      const msg = loc ? `módulo ${loc.id} · ${loc.file}:${loc.line}:${loc.col} · ${loc.frame}` : String(e && e.message || e);
      console.log(`FAIL ${t.label} :: ${msg}`.slice(0, maxOut));
    }
  }
}
console.log(`\nrun: ${pass} pass, ${fail} fail (${Date.now() - t0all}ms)`);
process.exit(fail ? 1 : 0);
