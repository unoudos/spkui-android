// Genera assets/spork/ts-strip.js: sucrase (quita tipos de TypeScript) empaquetado para el navegador.
// Uso: node make-ts.mjs [--out ../app/src/main/assets/spork]
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
const i = process.argv.indexOf('--out');
const out = path.resolve(i > 0 ? process.argv[i + 1] : '../app/src/main/assets/spork');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync('.ts-entry.mjs', "import { transform } from 'sucrase';\nglobalThis.__sucrase = { transform };\n");
await build({ entryPoints: ['.ts-entry.mjs'], bundle: true, minify: true, format: 'iife', platform: 'browser', target: 'es2019', outfile: path.join(out, 'ts-strip.js') });
fs.unlinkSync('.ts-entry.mjs');
console.log('ts-strip.js', fs.statSync(path.join(out, 'ts-strip.js')).size, 'bytes');
