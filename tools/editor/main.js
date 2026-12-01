// Editor de Spork (CodeMirror 6) para spkui-android. Se empaqueta con make-editor.mjs → assets/editor/editor.js
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab, undo, redo } from '@codemirror/commands';
import { StreamLanguage, HighlightStyle, syntaxHighlighting, indentOnInput, bracketMatching } from '@codemirror/language';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { setDiagnostics } from '@codemirror/lint';
import { tags as t } from '@lezer/highlight';

const KW = new Set('def class struct if else elif return and or not while case when otherwise for in pass begin rescue ensure do then foreach unless until break next continue loop yield import from as async await is try except finally global fn new let mut'.split(' '));
const VISUAL = new Set('app page state card row col column grid button text input label image img list table form select textarea checkbox switch slider canvas html css ts js wasm bun python h1 h2 h3 h4 h5 h6 style onClick onChange bind'.split(' '));
const ATOM = new Set('true false True False nil None null'.split(' '));
const BUILTIN = new Set('print input int float str len range sqrt sin cos tan abs min max round floor ceil PI E rand sleep push pop map filter reduce join split keys values'.split(' '));

const spork = StreamLanguage.define({
  startState: () => ({ afterDef: false }),
  token(stream, state) {
    if (stream.eatSpace()) return null;
    if (stream.match('#') && !stream.match('{', false)) { stream.skipToEnd(); return 'comment'; }
    const q = stream.peek();
    if (q === '"' || q === "'") {
      stream.next(); let esc = false, c;
      while ((c = stream.next()) != null) { if (c === q && !esc) break; esc = !esc && c === '\\' && q === '"'; }
      return 'string';
    }
    if (stream.match(/^0x[0-9a-fA-F_]+|^\d[\d_]*(\.\d+)?([eE][+-]?\d+)?/)) return 'number';
    if (stream.match(/^[A-Za-z_À-￿][\wÀ-￿]*[?!]?/)) {
      const w = stream.current();
      if (state.afterDef) { state.afterDef = false; return 'def'; }
      if (w === 'def' || w === 'fn' || w === 'class' || w === 'struct') { state.afterDef = true; return 'keyword'; }
      if (KW.has(w)) return 'keyword';
      if (ATOM.has(w)) return 'atom';
      if (VISUAL.has(w)) return 'typeName';
      if (BUILTIN.has(w)) return 'variableName.standard';
      return 'variableName';
    }
    if (stream.match(/^(\*\*|\/\/|==|!=|>=|<=|&&|\|\||[-+*\/%]=|[-+*\/%<>=!&|^~?:.])/)) return 'operator';
    stream.next();
    return null;
  },
  languageData: { commentTokens: { line: '#' }, closeBrackets: { brackets: ['(', '[', '{', '"', "'"] } },
});

const highlight = HighlightStyle.define([
  { tag: t.keyword, color: '#c678dd', fontWeight: 'bold' },
  { tag: t.comment, color: '#7f848e', fontStyle: 'italic' },
  { tag: t.string, color: '#98c379' },
  { tag: t.number, color: '#d19a66' },
  { tag: t.atom, color: '#d19a66' },
  { tag: t.typeName, color: '#61afef' },
  { tag: t.definition(t.variableName), color: '#e5c07b' },
  { tag: t.standard(t.variableName), color: '#56b6c2' },
  { tag: t.operator, color: '#abb2bf' },
]);

const theme = EditorView.theme({
  '&': { height: '100%', backgroundColor: '#1e2127', color: '#d7dae0', fontSize: '14px' },
  '.cm-scroller': { fontFamily: 'ui-monospace, Menlo, Consolas, monospace', lineHeight: '1.45', overflow: 'auto' },
  '.cm-content': { caretColor: '#fff', padding: '6px 0' },
  '.cm-gutters': { backgroundColor: '#1e2127', color: '#5c6370', border: 'none' },
  '.cm-activeLine': { backgroundColor: '#2c313a55' },
  '.cm-activeLineGutter': { backgroundColor: '#2c313a', color: '#abb2bf' },
  '&.cm-focused .cm-cursor': { borderLeftColor: '#fff' },
  '&.cm-focused': { outline: 'none' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: '#3e4451' },
  '.cm-lintRange-error': { backgroundImage: 'none', textDecoration: 'underline wavy #ff6b6b', textUnderlineOffset: '3px' },
  '.cm-diagnostic-error': { borderLeft: '3px solid #ff6b6b', padding: '2px 6px' },
}, { dark: true });

/** Crea el editor. opts: { parent, doc, onChange(text) } */
export function createEditor({ parent, doc, onChange }) {
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        lineNumbers(), highlightActiveLine(), highlightActiveLineGutter(), drawSelection(),
        history(), indentOnInput(), bracketMatching(), closeBrackets(),
        keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, indentWithTab]),
        spork, syntaxHighlighting(highlight), theme,
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' }),
        EditorView.updateListener.of((u) => { if (u.docChanged) onChange(view.state.doc.toString()); }),
      ],
    }),
  });
  return {
    view,
    text: () => view.state.doc.toString(),
    insert(s) { const r = view.state.selection.main; view.dispatch({ changes: { from: r.from, to: r.to, insert: s }, selection: { anchor: r.from + s.length }, scrollIntoView: true }); view.focus(); },
    gotoLine(n) { const l = view.state.doc.line(Math.max(1, Math.min(n, view.state.doc.lines))); view.dispatch({ selection: { anchor: l.from }, scrollIntoView: true }); view.focus(); },
    /** errs: [{line, message}] */
    setErrors(errs) {
      const doc = view.state.doc;
      view.dispatch(setDiagnostics(view.state, errs.filter((e) => e.line >= 1 && e.line <= doc.lines).map((e) => {
        const l = doc.line(e.line); return { from: l.from, to: Math.max(l.to, l.from + 1 <= doc.length ? l.from + 1 : l.from), severity: 'error', message: e.message };
      })));
    },
    undo() { undo(view); view.focus(); },
    redo() { redo(view); view.focus(); },
  };
}
globalThis.__createEditor = createEditor;
