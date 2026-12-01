// test-web.mjs — comprueba que sporkc.web.js compila igual que `bun sporkc.js --print-html`.
//
//   node test-web.mjs [--spork C:/00/spork] [--bun ruta/a/bun] [--assets carpeta con sporkc.web.js]
//
// El compilador se ejecuta en un contexto `vm` SIN Bun, process, Buffer ni require (como un Worker del WebView).
// Para cada ejemplo:
//   1) el HTML sin el contenido de <script> debe ser idéntico al de Bun (en el móvil no se minifica el JS)
//   2) ambos HTML se ejecutan en jsdom y la consola de la página (#spork-console) debe coincidir
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { webcrypto } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';

// las páginas de los ejemplos pueden dejar promesas rechazadas (p. ej. CanvasKit sin red): no deben tumbar el test
process.on('unhandledRejection', () => {});
process.on('uncaughtException', () => {});

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const sporkRoot = path.resolve(opt('--spork', path.join(here, '..', '..')));
const assets = path.resolve(opt('--assets', path.join(here, '..', 'app', 'src', 'main', 'assets', 'spork')));
const bun = opt('--bun', process.env.BUN || '');
const sporkcJs = path.join(sporkRoot, 'run', 'src', 'sporkc.js');

const CASES = [
  'spkui/pru/ajedrez.htx',
  'spkui/pru/pascua2.htx',
  'spkui/pru/demo.spk',
  'spkui/pru/mario.spk',
  'spkui/pru/excel_spk.htv',
];

// ── contexto tipo navegador ──────────────────────────────────────────────────
function browserContext() {
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    TextEncoder, TextDecoder, URL, URLSearchParams, performance, atob, btoa, structuredClone,
    crypto: webcrypto,
  });
  vm.runInContext(fs.readFileSync(path.join(assets, 'web-shim.js'), 'utf8'), ctx, { filename: 'web-shim.js' });
  vm.runInContext(fs.readFileSync(path.join(assets, 'sporkc.web.js'), 'utf8'), ctx, { filename: 'sporkc.web.js' });
  for (const g of ['Bun', 'process', 'Buffer', 'require']) {
    if (vm.runInContext(`typeof ${g}`, ctx) !== 'undefined') throw new Error(`el contexto no debería tener ${g}`);
  }
  return ctx;
}

// host síncrono sobre el disco: /app → carpeta del ejemplo, /spork → carpeta con libs/
function diskHost(appDir) {
  const real = (p) => (p === '/app' || p.startsWith('/app/')) ? path.join(appDir, p.slice(4))
    : (p === '/spork' || p.startsWith('/spork/')) ? path.join(sporkRoot, 'src', p.slice(6)) : null;
  const st = (p) => { const r = real(p); if (!r) return null; try { const s = fs.statSync(r); return { isDir: s.isDirectory(), isFile: s.isFile(), size: s.size, mtimeMs: s.mtimeMs }; } catch { return null; } };
  return {
    cwd: '/app', sporkDir: '/spork',
    readText: (p) => { const r = real(p); try { return r ? fs.readFileSync(r, 'utf8') : null; } catch { return null; } },
    readBytes: (p) => { const r = real(p); try { return r ? new Uint8Array(fs.readFileSync(r)) : null; } catch { return null; } },
    stat: st,
    readDir: (p) => { const r = real(p); try { return r ? fs.readdirSync(r) : null; } catch { return null; } },
  };
}

const maskScripts = (h) => h.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '<script>…</script>');

async function runPage(html) {
  const vc = new VirtualConsole();
  const errors = [];
  vc.on('jsdomError', (e) => errors.push(String(e.message).split('\n')[0]));
  const dom = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true, url: 'http://localhost/', virtualConsole: vc });
  await new Promise((r) => setTimeout(r, 400));
  const out = dom.window.document.getElementById('spork-console')?.textContent ?? null;
  // (no se cierra la ventana: jsdom falla si queda un requestAnimationFrame pendiente; el script termina con process.exit)
  return { out, errors };
}

const ALL = argv.includes('--all');
function discover() {
  const out = [];
  const walkDir = (d, depth) => {
    if (depth > 4) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.') || ['node_modules', 'wasm_out', 'pkg', 'target', 'rust_out', 'assets'].includes(e.name)) continue;
      const f = path.join(d, e.name);
      if (e.isDirectory()) walkDir(f, depth + 1);
      else if (/\.(spk|htx)$/i.test(e.name)) out.push(f);
    }
  };
  for (const d of ['ejemplos', 'spkui/pru']) if (fs.existsSync(path.join(sporkRoot, d))) walkDir(path.join(sporkRoot, d), 0);
  return out;
}

const ctx = browserContext();
let fail = 0, checked = 0;
const list = ALL ? discover() : CASES.map((c) => path.join(sporkRoot, c));
for (const abs of list) {
  const rel = path.relative(sporkRoot, abs).replace(/\\/g, '/'), dir = path.dirname(abs), name = path.basename(abs);
  if (ALL) {
    const probe = await vm.runInContext(`__sporkShim.createCompiler`, ctx)(diskHost(dir), ctx.__sporkc_factory);
    if (!probe.isVisual(fs.readFileSync(abs, 'utf8'), '/app')) continue;   // los scripts de consola no son de este camino
  }
  checked++;
  process.stdout.write(`\n▶ ${rel}\n`);
  // web
  const t0 = performance.now();
  const comp = await vm.runInContext(`__sporkShim.createCompiler`, ctx)(diskHost(dir), ctx.__sporkc_factory);
  const t1 = performance.now();
  const r = await comp.compileVisual('/app/' + name);
  const t2 = performance.now();
  if (!r.ok) { console.log('  ✘ web no compila:', r.errors.join(' | ')); fail++; continue; }
  console.log(`  web: ${(r.html.length / 1024).toFixed(1)} KB · carga ${(t1 - t0).toFixed(0)} ms · compila ${(t2 - t1).toFixed(0)} ms` + (r.warnings.length ? ` · avisos: ${r.warnings.length}` : ''));

  if (!bun) { console.log('  (sin bun: solo se comprueba que compila)'); continue; }
  // referencia
  let ref;
  try {
    ref = execFileSync(bun, [sporkcJs, '--print-html', name], { cwd: dir, env: { ...process.env, SPORK_DIR: path.join(sporkRoot, 'src') }, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  } catch (e) { console.log('  ✘ bun falló:', String(e.message).split('\n')[0]); fail++; continue; }

  const same = maskScripts(ref) === maskScripts(r.html);
  console.log(`  HTML sin scripts idéntico a Bun: ${same ? '✔' : '✘'}`);
  if (!same) {
    const a = maskScripts(ref), b = maskScripts(r.html);
    let i = 0; while (i < a.length && a[i] === b[i]) i++;
    console.log('   bun :', JSON.stringify(a.slice(Math.max(0, i - 60), i + 80)));
    console.log('   web :', JSON.stringify(b.slice(Math.max(0, i - 60), i + 80)));
    fail++;
  }
  const [pb, pw] = [await runPage(ref), await runPage(r.html)];
  const sameErrs = JSON.stringify(pb.errors) === JSON.stringify(pw.errors);
  const sameOut = pb.out === pw.out;
  console.log(`  consola de la página igual a Bun: ${sameOut ? '✔' : '✘'} (${pw.out == null ? 'sin #spork-console' : pw.out.split('\n').length + ' líneas'})` +
    `  ·  errores de la página: ${sameErrs ? 'los mismos que con Bun' : '✘ distintos'}` +
    (pw.errors.length ? ` (${pw.errors.slice(0, 1).join(' | ')})` : ''));
  if (!sameErrs) { console.log('   bun :', JSON.stringify(pb.errors.slice(0, 2))); console.log('   web :', JSON.stringify(pw.errors.slice(0, 2))); fail++; }
  if (!sameOut) { console.log('   bun :', JSON.stringify((pb.out ?? '').slice(0, 120))); console.log('   web :', JSON.stringify((pw.out ?? '').slice(0, 120))); fail++; }
}
console.log(fail ? `\n✘ ${fail} fallo(s) en ${checked} app(s)` : `\n✔ ${checked} app(s): todo igual que Bun`);
process.exit(fail ? 1 : 0);
