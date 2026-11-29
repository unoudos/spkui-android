// Genera assets/editor/editor.js: CodeMirror 6 + modo Spork empaquetados para el WebView.
// Uso: node make-editor.mjs [--out ../app/src/main/assets/editor]
import { build } from 'esbuild';
import path from 'node:path';
import fs from 'node:fs';
const i = process.argv.indexOf('--out');
const out = path.resolve(i > 0 ? process.argv[i + 1] : '../app/src/main/assets/editor');
fs.mkdirSync(out, { recursive: true });
await build({ entryPoints: ['editor/main.js'], bundle: true, minify: true, format: 'iife', platform: 'browser', target: 'es2019', outfile: path.join(out, 'editor.js') });
console.log('editor.js', fs.statSync(path.join(out, 'editor.js')).size, 'bytes →', out);
