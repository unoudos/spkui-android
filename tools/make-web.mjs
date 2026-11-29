// make-web.mjs — genera sporkc.web.js (el compilador de Spork para el navegador / WebView)
// a partir de sporkc.js (el bundle de Bun), SIN editarlo a mano: se vuelve a generar cada vez que
// regeneres sporkc.js.
//
//   node make-web.mjs [--in ../run/src/sporkc.js] [--out ../app/src/main/assets/spork] [--libs ../src/libs]
//
// Qué hace (con un parser real, así que NO toca el texto de las plantillas que generan código):
//   · quita el shebang
//   · los `import … from "fs" | "path" | "url" | …` de nivel superior pasan a leerse de `__mods`
//     (y se suben al principio: en ESM los imports se enlazan antes de ejecutar nada)
//   · `import.meta` → `__meta`
//   · el `export { … }` final → `return { … }` (+ unas funciones internas que necesita el shim)
//   · todo queda dentro de  globalThis.__sporkc_factory = async function (Bun, process, Buffer, __mods, __meta) { … }
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, def) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? path.resolve(process.argv[i + 1]) : path.resolve(here, def);
};
const input = arg('--in', '../../run/src/sporkc.js');
const outDir = arg('--out', '../app/src/main/assets/spork');
const libsDir = arg('--libs', '../../src/libs');

// funciones internas de sporkc.js que web-shim.js necesita además de las exportadas
const EXTRA = ['isVisual', 'withFavicon', 'detectTarget', 'normalizeImports', 'parseScript', 'parseVisual'];

const src = fs.readFileSync(input, 'utf8').replace(/^#!.*\n/, '');
const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module' });

const edits = [];      // {start,end,text}
const hoisted = [];    // líneas `const … = __mods[…]`
const returns = [];    // "nombre: local"
const declared = new Set();

for (const node of ast.body) {
  if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') declared.add(node.id.name);
  if (node.type === 'VariableDeclaration')
    for (const d of node.declarations) if (d.id.type === 'Identifier') declared.add(d.id.name);

  if (node.type === 'ImportDeclaration') {
    const mod = JSON.stringify(node.source.value);
    const named = [];
    for (const s of node.specifiers) {
      if (s.type === 'ImportSpecifier') {
        const imp = s.imported.name ?? s.imported.value;
        named.push(imp === s.local.name ? imp : `${imp}: ${s.local.name}`);
      } else if (s.type === 'ImportNamespaceSpecifier') hoisted.push(`const ${s.local.name} = __mods[${mod}];`);
      else if (s.type === 'ImportDefaultSpecifier') hoisted.push(`const ${s.local.name} = __mods[${mod}].default ?? __mods[${mod}];`);
    }
    if (named.length) hoisted.push(`const { ${named.join(', ')} } = __mods[${mod}];`);
    edits.push({ start: node.start, end: node.end, text: '' });
  } else if (node.type === 'ExportNamedDeclaration' && !node.declaration && !node.source) {
    for (const s of node.specifiers) {
      const exported = s.exported.name ?? s.exported.value;
      returns.push(`${JSON.stringify(exported)}: ${s.local.name}`);
    }
    edits.push({ start: node.start, end: node.end, text: '/*export*/' });
  } else if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration' || node.type === 'ExportAllDeclaration') {
    throw new Error('Forma de export no prevista en sporkc.js: ' + node.type);
  }
}
for (const n of EXTRA) if (declared.has(n) && !returns.some((r) => r.startsWith(JSON.stringify(n) + ':'))) returns.push(`${JSON.stringify(n)}: ${n}`);
const missing = EXTRA.filter((n) => !declared.has(n));
if (missing.length) console.warn('aviso: no se encontraron en sporkc.js:', missing.join(', '));

let metaCount = 0;
walk.full(ast, (node) => {
  if (node.type === 'MetaProperty') {
    edits.push({ start: node.start, end: node.end, text: '__meta' });
    metaCount++;
  }
});

let body = src;
for (const e of edits.sort((a, b) => b.start - a.start)) body = body.slice(0, e.start) + e.text + body.slice(e.end);

const sha = crypto.createHash('sha1').update(src).digest('hex').slice(0, 10);
const out =
  `// sporkc.web.js — GENERADO por tools/make-web.mjs a partir de sporkc.js (sha1 ${sha}). No editar a mano.\n` +
  `globalThis.__sporkc_factory = async function (Bun, process, Buffer, __mods, __meta) {\n"use strict";\n` +
  hoisted.join('\n') + '\n' +
  body + '\n' +
  `return { ${returns.join(', ')} };\n};\n`;

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'sporkc.web.js'), out);
fs.copyFileSync(path.join(here, 'web-shim.js'), path.join(outDir, 'web-shim.js'));

let libs = 0;
if (fs.existsSync(libsDir)) {
  const dst = path.join(outDir, 'libs');
  fs.mkdirSync(dst, { recursive: true });
  for (const f of fs.readdirSync(libsDir)) {
    if (f.endsWith('.spk')) { fs.copyFileSync(path.join(libsDir, f), path.join(dst, f)); libs++; }
  }
}
console.log(`ok · ${path.basename(input)} (${(src.length / 1e6).toFixed(2)} MB) → sporkc.web.js (${(out.length / 1e6).toFixed(2)} MB)`);
console.log(`   imports reescritos: ${hoisted.length} · import.meta: ${metaCount} · exportadas: ${returns.length} · libs .spk: ${libs}`);
console.log(`   → ${outDir}`);
