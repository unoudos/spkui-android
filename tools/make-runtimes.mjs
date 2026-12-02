// Copia los runtimes de lenguajes (offline) a los assets de la app: Python (Pyodide) y Lua (wasmoon).
//   cd tools && npm i pyodide@314.0.8 wasmoon && node make-runtimes.mjs [../../spkui]
// ui.py y ui.js (capa spkui.ui) se copian del repo spkui; spkui_py.js, spkui.lua… ya están en assets/.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const assets = path.resolve(here, '../app/src/main/assets');
const nm = (p) => path.resolve(here, 'node_modules', p);
const spkui = path.resolve(here, process.argv[2] || '../../spkui');

function need(dir, hint) { if (!fs.existsSync(dir)) { console.error(`Falta ${dir}: ${hint}`); process.exit(1); } }
function copy(src, dst) { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); }

// Python
need(nm('pyodide'), 'npm i pyodide@314.0.8');
const py = path.join(assets, 'pyodide');
for (const f of ['pyodide.js', 'pyodide.asm.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json']) copy(nm('pyodide/' + f), path.join(py, f));
copy(path.join(spkui, 'python/src/spkui/ui.py'), path.join(py, 'py/spkui/ui.py'));
copy(path.join(spkui, 'c/ui/ui.js'), path.join(py, 'ui.js'));
const pv = JSON.parse(fs.readFileSync(nm('pyodide/package.json'), 'utf8')).version;

// Lua
need(nm('wasmoon'), 'npm i wasmoon');
copy(nm('wasmoon/dist/index.js'), path.join(assets, 'lua/wasmoon.js'));
copy(nm('wasmoon/dist/glue.wasm'), path.join(assets, 'lua/glue.wasm'));

const mb = (d) => fs.readdirSync(d).filter((f) => fs.statSync(path.join(d, f)).isFile()).reduce((n, f) => n + fs.statSync(path.join(d, f)).size, 0) / 1048576;
console.log(`Pyodide ${pv}: ${mb(py).toFixed(1)} MB · wasmoon: ${mb(path.join(assets, 'lua')).toFixed(1)} MB`);
