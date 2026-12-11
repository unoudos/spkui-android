(function (root) {
'use strict';
const defs = {};
defs["./ast"] = function (module, exports, require) {
'use strict';
// Port de src/ast.rs. Tipos: { k: 'Int'|'Float'|'Str'|'Bool'|'Void'|'Any'|'Err'|'Json' } | { k:'Arr', t } | { k:'Dict', key, val } | { k:'Struct', name } | { k:'Func', ps, ret }
// Expresiones: { k, line, ... } con k = Int(v: BigInt) Float(v) Str(v) Bool(v) Var(n) Un(op,e) Bin(op,l,r) Call(n,a) Field(e,f) Index(e,i) Arr(a) Lit(n,fields) Dict(pairs) Bind(n,a)
// Sentencias: { k, ... } con k = Let Assign Expr If While Range Each Try Return Break Continue
const TInt = { k: 'Int' }, TFloat = { k: 'Float' }, TStr = { k: 'Str' }, TBool = { k: 'Bool' }, TVoid = { k: 'Void' }, TAny = { k: 'Any' }, TErr = { k: 'Err' }, TJson = { k: 'Json' };
const tArr = t => ({ k: 'Arr', t });
const tDict = (key, val) => ({ k: 'Dict', key, val });
const tStruct = name => ({ k: 'Struct', name });
const tFunc = (ps, ret) => ({ k: 'Func', ps, ret });
function tyEq(a, b) {
  if (a.k !== b.k) return false;
  switch (a.k) {
    case 'Arr': return tyEq(a.t, b.t);
    case 'Dict': return tyEq(a.key, b.key) && tyEq(a.val, b.val);
    case 'Struct': return a.name === b.name;
    case 'Func': return a.ps.length === b.ps.length && a.ps.every((p, i) => tyEq(p, b.ps[i])) && tyEq(a.ret, b.ret);
    default: return true;
  }
}
function tyStr(t) {
  switch (t.k) {
    case 'Int': return 'int'; case 'Float': return 'float'; case 'Str': return 'string'; case 'Bool': return 'bool'; case 'Void': return 'void';
    case 'Any': case 'Err': return '?'; case 'Json': return 'json';
    case 'Arr': return `[${tyStr(t.t)}]`;
    case 'Dict': return `{${tyStr(t.key)}: ${tyStr(t.val)}}`;
    case 'Struct': return t.name;
    case 'Func': return `fn(${t.ps.map(tyStr).join(', ')})` + (t.ret.k !== 'Void' ? ` -> ${tyStr(t.ret)}` : '');
  }
}
module.exports = { TInt, TFloat, TStr, TBool, TVoid, TAny, TErr, TJson, tArr, tDict, tStruct, tFunc, tyEq, tyStr };

};
defs["./capture"] = function (module, exports, require) {
'use strict';
// Port de src/capture.rs: capturas de las funciones anónimas (lambda$N)
const A = require('./ast');
const { forExprs } = require('./hof');

function locals(b, out) {
  for (const s of b) {
    switch (s.k) {
      case 'Let': if (!s.global) out.add(s.name); break;
      case 'If': locals(s.then, out); locals(s.els, out); break;
      case 'While': locals(s.body, out); break;
      case 'Range': case 'Each': out.add(s.var); locals(s.body, out); break;
      case 'Try': if (s.var !== null) out.add(s.var); locals(s.body, out); locals(s.handler, out); break;
    }
  }
}

function used(body) {
  const b = structuredClone(body);
  const out = [];
  forExprs(b, e => { if ((e.k === 'Var' || e.k === 'Call') && !out.includes(e.n)) out.push(e.n); });
  return out;
}

function lift(p) {
  const isLam = n => n.startsWith('lambda$');
  const lam = new Set(p.funcs.filter(f => isLam(f.name)).map(f => f.name));
  if (lam.size === 0) return;
  const defs = new Map(p.funcs.filter(f => lam.has(f.name)).map(f => [f.name, structuredClone(f)]));
  const memo = new Map();
  const free = (n, stack) => {
    if (memo.has(n)) return memo.get(n).slice();
    if (stack.includes(n)) return [];
    stack.push(n);
    const f = defs.get(n);
    const declared = new Set(f.params.map(([p]) => p));
    locals(f.body, declared);
    const out = [];
    for (const u of used(f.body)) {
      const names = defs.has(u) ? free(u, stack) : [u];
      for (const x of names) if (!declared.has(x) && !out.includes(x)) out.push(x);
    }
    stack.pop();
    memo.set(n, out.slice());
    return out;
  };
  const fv = new Map();
  for (const n of lam) fv.set(n, free(n, []));

  const capsOf = new Map();
  const order = [null];
  p.funcs.forEach((f, i) => { if (!isLam(f.name)) order.push(i); });
  for (let i = p.funcs.length - 1; i >= 0; i--) if (isLam(p.funcs[i].name)) order.push(i);

  for (const ctx of order) {
    let ctxl, body;
    if (ctx === null) { ctxl = new Set(); body = p.stmts; }
    else {
      const f = p.funcs[ctx];
      const s = new Set(f.params.map(([n]) => n));
      if (isLam(f.name)) {
        const c = capsOf.get(f.name);
        if (c) {
          const have = new Set(f.params.map(([n]) => n));
          const pre = c.filter(n => !have.has(n)).map(n => [n, A.TAny]);
          f.params = [...pre, ...f.params];
          for (const [n] of f.params) s.add(n);
        }
      }
      ctxl = s; body = f.body;
    }
    locals(body, ctxl);
    forExprs(body, e => {
      if (e.k !== 'Var' || !lam.has(e.n)) return;
      const caps = fv.get(e.n).filter(c => ctxl.has(c));
      if (caps.length === 0) return;
      const line = e.line;
      const args = caps.map(c => ({ k: 'Var', n: c, line }));
      capsOf.set(e.n, caps);
      e.k = 'Bind'; e.a = args;
    });
  }
  for (const f of p.funcs) {
    const c = capsOf.get(f.name);
    if (c) {
      const have = new Set(f.params.slice(0, c.length).map(([n]) => n));
      if (!c.every(n => have.has(n))) f.params = [...c.map(n => [n, A.TAny]), ...f.params];
    }
  }
}
module.exports = { lift, locals };

};
defs["./checker"] = function (module, exports, require) {
'use strict';
// Port de src/checker.rs
const A = require('./ast');
const { TInt, TFloat, TStr, TBool, TVoid, TAny, TErr, TJson, tArr, tDict, tFunc, tStruct, tyEq, tyStr } = A;
const { STR_FUNCS, DICT_FUNCS, BUILTINS } = require('./lists');
const { NATIVES } = require('./data');
const G = require('./generics');
const { forExprs } = require('./hof');
const { at } = require('./modules');
const sugar = require('./sugar');

const is = (t, k) => t.k === k;
function compat(exp, act) {
  if (exp.k === 'Err' || act.k === 'Err' || exp.k === 'Any' || act.k === 'Any') return true;
  if (exp.k === 'Arr' && act.k === 'Arr') return compat(exp.t, act.t);
  if (exp.k === 'Dict' && act.k === 'Dict') return compat(exp.key, act.key) && compat(exp.val, act.val);
  return tyEq(exp, act);
}
function alwaysReturns(b) {
  const l = b[b.length - 1];
  if (!l) return false;
  if (l.k === 'Return') return true;
  if (l.k === 'If') return l.els.length > 0 && alwaysReturns(l.then) && alwaysReturns(l.els);
  if (l.k === 'Try') return alwaysReturns(l.body) && alwaysReturns(l.handler);
  return false;
}
function rootVar(e) {
  if (e.k === 'Var') return e.n;
  if (e.k === 'Field' || e.k === 'Index') return rootVar(e.e);
  return null;
}
const natTy = c => ({ i: TInt, f: TFloat, s: TStr, b: TBool, a: tArr(TStr), l: tArr(TInt), j: TJson, J: tArr(TJson), x: TAny })[c] || TVoid;

class Checker {
  constructor(lams) {
    this.structs = new Map(); this.funcs = new Map(); this.scopes = []; this.ret = null; this.loops = 0;
    this.globals = new Map(); this.errs = []; this.inLambda = false; this.patches = new Map(); this.lams = lams; this.sites = new Map(); this.floats = new Set();
  }
  noteTypes(name, nparams, tys) {
    let e = this.patches.get(name);
    if (!e) { e = new Array(nparams).fill(TAny); this.patches.set(name, e); }
    tys.forEach((t, i) => { if (i < e.length && e[i].k === 'Any' && t.k !== 'Any' && t.k !== 'Err') e[i] = t; });
  }
  // `e` (de tipo `act`) va donde se espera `exp`: si basta con convertir int a float, se anota y devuelve el tipo final
  coerce(exp, e, act) {
    if (exp.k === 'Float' && act.k === 'Int') { this.floats.add(e); return TFloat; }
    // literales: `let [float] a = [1, 2]`
    if (exp.k === 'Arr' && act.k === 'Arr' && exp.t.k === 'Float' && act.t.k === 'Int') {
      if (e.k === 'Arr') { e.a.forEach(x => this.floats.add(x)); return exp; }
      return act;
    }
    if (exp.k === 'Dict' && act.k === 'Dict' && exp.val.k === 'Float' && act.val.k === 'Int') {
      if (e.k === 'Dict') { e.pairs.forEach(x => this.floats.add(x[1])); return tDict(act.key, TFloat); }
      return act;
    }
    return act;
  }
  e(line, m) { this.errs.push(`${at(line)}: ${m}`); }
  validate(t, line) {
    if (t.k === 'Struct') { if (!this.structs.has(t.name)) this.e(line, `tipo desconocido '${t.name}'`); }
    else if (t.k === 'Arr') this.validate(t.t, line);
  }
  run(p) {
    for (const s of p.structs) {
      if (this.structs.has(s.name)) this.e(s.line, `struct '${s.name}' duplicado`);
      this.structs.set(s.name, s.fields);
    }
    for (const s of p.structs) for (const [, t] of s.fields) this.validate(t, s.line);
    for (const f of p.funcs) {
      if (f.memo && (!is(f.ret, 'Int') || f.params.length === 0 || f.params.some(x => !is(x[1], 'Int')))) this.e(f.line, `@memo solo vale para funciones con parámetros int que devuelven int ('${f.name}')`);
      if (this.funcs.has(f.name) || BUILTINS.includes(f.name) || STR_FUNCS.includes(f.name)) this.e(f.line, `función '${f.name}' duplicada o reservada`);
      this.funcs.set(f.name, [f.params.map(x => x[1]), f.ret]);
    }
    for (const s of p.stmts) {
      if (s.k === 'Let' && s.global) {
        let t = this.expr(s.init);
        let decl;
        if (s.ty) {
          this.validate(s.ty, s.line);
          t = this.coerce(s.ty, s.init, t);
          if (!compat(s.ty, t)) this.e(s.line, `'${s.name}' es ${tyStr(s.ty)} pero el valor es ${tyStr(t)}`);
          decl = s.ty;
        } else if (is(t, 'Void') || is(t, 'Any')) {
          this.e(s.line, `no se puede inferir el tipo de '${s.name}': escribe el tipo`);
          decl = TErr;
        } else decl = t;
        if (this.globals.has(s.name)) this.e(s.line, `global '${s.name}' duplicada`);
        else this.globals.set(s.name, [decl, s.mutable]);
      }
    }
    for (const f of p.funcs) {
      for (const [, t] of f.params) this.validate(t, f.line);
      this.validate(f.ret, f.line);
      const frame = new Map();
      for (const [n, t] of f.params) frame.set(n, [t, false]);
      this.scopes = [frame];
      this.ret = f.ret;
      this.inLambda = f.name.includes('lambda$');
      this.loops = 0;
      this.block(f.body);
      if (!is(f.ret, 'Void') && !alwaysReturns(f.body)) this.e(f.line, `la función '${f.name}' debe devolver ${tyStr(f.ret)} en todos los caminos`);
    }
    const m = this.funcs.get('main');
    if (m && m[0].length) this.e(1, 'main no puede tener parámetros');
    this.scopes = [new Map()];
    this.ret = null;
    this.loops = 0;
    for (const s of p.stmts) this.stmt(s);
  }
  block(b) { this.scopes.push(new Map()); for (const s of b) this.stmt(s); this.scopes.pop(); }
  lookup(n) {
    for (let i = this.scopes.length - 1; i >= 0; i--) { const x = this.scopes[i].get(n); if (x) return x; }
    return this.globals.get(n) || null;
  }
  declare(n, t, m, line) {
    const s = this.scopes[this.scopes.length - 1];
    if (s && s.has(n)) this.e(line, `'${n}' ya está declarada en este bloque`);
    if (s) s.set(n, [t, m]);
  }
  stmt(s) {
    switch (s.k) {
      case 'Let': {
        if (s.global) return;
        let t = this.expr(s.init);
        let decl;
        if (s.ty) {
          this.validate(s.ty, s.line);
          t = this.coerce(s.ty, s.init, t);
          if (!compat(s.ty, t)) this.e(s.line, `'${s.name}' es ${tyStr(s.ty)} pero el valor es ${tyStr(t)}`);
          decl = s.ty;
        } else if (is(t, 'Void') || is(t, 'Any')) {
          this.e(s.line, `no se puede inferir el tipo de '${s.name}': escribe el tipo`);
          decl = TErr;
        } else decl = t;
        this.declare(s.name, decl, s.mutable, s.line);
        return;
      }
      case 'Assign': {
        const r = rootVar(s.target);
        if (r === null) this.e(s.line, 'no se puede asignar a esa expresión');
        else {
          const lk = this.lookup(r);
          if (!lk) this.e(s.line, `variable '${r}' no declarada`);
          else if (!lk[1]) {
            const hint = this.inLambda ? ' (si es una captura de la función anónima: trabaja con una copia y no puede modificar la variable de fuera)' : '';
            this.e(s.line, `'${r}' es let (inmutable); usa var${hint}`);
          }
        }
        if (s.target.k === 'Index') {
          if (is(this.expr(s.target.e), 'Json')) this.e(s.line, 'un json es de solo lectura: usa json.set(j, clave, valor) o json.push(j, valor)');
          if (is(this.expr(s.target.e), 'Str')) this.e(s.line, 'los strings son inmutables: no se puede asignar a s[i]');
        }
        const tt = this.expr(s.target);
        let tv = this.expr(s.value);
        if (s.op === '=' || is(tt, 'Float')) tv = this.coerce(tt, s.value, tv);
        if (s.op === '=') { if (!compat(tt, tv)) this.e(s.line, `no se puede asignar ${tyStr(tv)} a ${tyStr(tt)}`); }
        else if (!is(tt, 'Err') && !is(tv, 'Err')) {
          const ok = tyEq(tt, tv) && (is(tt, 'Int') || is(tt, 'Float') || (is(tt, 'Str') && s.op === '+='));
          if (!ok) this.e(s.line, `'${s.op}' no válido entre ${tyStr(tt)} y ${tyStr(tv)}`);
        }
        return;
      }
      case 'Expr': this.expr(s.e); return;
      case 'If': this.wantBool(s.cond); this.block(s.then); this.block(s.els); return;
      case 'While': this.wantBool(s.cond); this.loops++; this.block(s.body); this.loops--; return;
      case 'Range': {
        for (const e of [s.from, s.to]) {
          const t = this.expr(e);
          if (!is(t, 'Int') && !is(t, 'Err')) this.e(e.line, `el rango necesita int, no ${tyStr(t)}`);
        }
        this.scopes.push(new Map());
        this.declare(s.var, TInt, false, s.from.line);
        this.loops++;
        for (const x of s.body) this.stmt(x);
        this.loops--;
        this.scopes.pop();
        return;
      }
      case 'Each': {
        const t = this.expr(s.iter);
        let et;
        switch (t.k) {
          case 'Arr': et = t.t; break;
          case 'Dict': et = t.key; break;
          case 'Json': et = TJson; break;
          case 'Str': et = TStr; break;
          case 'Err': et = TErr; break;
          default: this.e(s.iter.line, `no se puede recorrer ${tyStr(t)}`); et = TErr;
        }
        this.scopes.push(new Map());
        this.declare(s.var, et, false, s.iter.line);
        this.loops++;
        for (const x of s.body) this.stmt(x);
        this.loops--;
        this.scopes.pop();
        return;
      }
      case 'Try': {
        this.scopes.push(new Map());
        for (const x of s.body) this.stmt(x);
        this.scopes.pop();
        this.scopes.push(new Map());
        if (s.var != null) this.declare(s.var, TStr, false, 0);
        for (const x of s.handler) this.stmt(x);
        this.scopes.pop();
        return;
      }
      case 'Return': {
        let t = s.e ? this.expr(s.e) : TVoid;
        if (this.ret !== null && s.e) t = this.coerce(this.ret, s.e, t);
        if (this.ret === null) this.e(s.line, 'return fuera de una función');
        else if (!compat(this.ret, t)) this.e(s.line, `return devuelve ${tyStr(t)} pero la función devuelve ${tyStr(this.ret)}`);
        return;
      }
      case 'Break': case 'Continue':
        if (this.loops === 0) this.e(s.line, 'break/continue fuera de un bucle');
        return;
    }
  }
  wantBool(e) {
    const t = this.expr(e);
    if (!is(t, 'Bool') && !is(t, 'Err')) this.e(e.line, `la condición debe ser bool, no ${tyStr(t)}`);
  }
  generic(line, base, id, args) {
    const tys = args.map(a => this.expr(a));
    const lam = this.lams.get(id) || null;
    const short = lam !== null;
    const fp = G.fnpos(base);
    const nargs = base === 'reduce' ? 2 : base === 'join' ? 2 : (base === 'sort' || base === 'uniq') ? 1 : (short ? 1 : 2);
    const want = base === 'reduce' ? (short ? 2 : 3) : nargs;
    if (args.length !== want) { this.e(line, `'${base}' espera ${want} argumento(s) (la lista y ${fp !== null ? 'la función' : 'el resto'}), recibió ${args.length}`); return TErr; }
    if (tys.some(t => is(t, 'Err'))) return TErr;
    let elem;
    const t0 = tys[0];
    if (t0.k === 'Arr' && t0.t.k !== 'Any') elem = t0.t;
    else if (t0.k === 'Arr' || t0.k === 'Any') return TAny;
    else { this.e(line, `'${base}' necesita una lista, no ${tyStr(t0)}`); return TErr; }
    if (base === 'join') {
      if (!is(tys[1], 'Str')) { this.e(line, `argumento 2 de 'join': se esperaba string y llegó ${tyStr(tys[1])}`); return TErr; }
      this.sites.set(id, { base, line, elem, aux: TStr, mode: { t: 'None' }, caps: [], lam: null, lamRet: TVoid, fty: null });
      return TStr;
    }
    const aux = base === 'reduce' ? tys[1] : TVoid;
    if (base === 'reduce' && (is(aux, 'Any') || is(aux, 'Void'))) return TAny;
    let mode, lamRet, caps, fty;
    if (lam) {
      const sc = new Map();
      sc.set('_', [elem, false]);
      if (base === 'reduce') sc.set('acc', [aux, false]);
      this.scopes.push(sc);
      const t = this.expr(lam);
      this.scopes.pop();
      const names = [];
      G.varsIn(lam, this.lams, names);
      caps = [];
      for (const n of names) {
        if (n === '_' || (base === 'reduce' && n === 'acc') || caps.some(c => c[0] === n)) continue;
        const lk = this.lookup(n);
        if (lk && !is(lk[0], 'Func')) caps.push([n, lk[0]]);
      }
      if (is(t, 'Any')) return TAny;
      if (is(t, 'Err')) return TErr;
      mode = { t: 'Short' }; lamRet = t; fty = null;
    } else if (fp !== null) {
      const ft = tys[fp];
      let ps, r;
      if (ft.k === 'Func') { ps = ft.ps; r = ft.ret; }
      else if (ft.k === 'Err') return TErr;
      else { this.e(line, `'${base}' necesita una función, no ${tyStr(ft)}`); return TErr; }
      const wantp = base === 'reduce' ? 2 : 1;
      if (ps.length !== wantp) { this.e(line, `'${base}': la función debe tener ${wantp} parámetro(s)`); return TErr; }
      if (!compat(ps[ps.length - 1], elem)) { this.e(line, `'${base}': la función recibe ${tyStr(ps[ps.length - 1])} pero la lista es de ${tyStr(elem)}`); return TErr; }
      const a = args[fp];
      const named = a.k === 'Var' && !this.lookup(a.n) && this.funcs.has(a.n);
      mode = named ? { t: 'Named', n: a.n } : { t: 'Value' };
      lamRet = r; caps = []; fty = ft;
    } else { mode = { t: 'None' }; lamRet = TVoid; caps = []; fty = null; }
    let ret;
    switch (base) {
      case 'map': if (is(lamRet, 'Void')) { this.e(line, 'map: la función no devuelve nada'); return TErr; } ret = tArr(lamRet); break;
      case 'filter': if (!is(lamRet, 'Bool')) { this.e(line, `filter: la condición debe ser bool, no ${tyStr(lamRet)}`); return TErr; } ret = tArr(elem); break;
      case 'reduce': if (!compat(aux, lamRet)) { this.e(line, `reduce: el acumulador es ${tyStr(aux)} y la función devuelve ${tyStr(lamRet)}`); return TErr; } ret = aux; break;
      case 'each': ret = TVoid; break;
      case 'tap': ret = tArr(elem); break;
      case 'sort': case 'uniq': if (!['Int', 'Float', 'Str', 'Bool'].includes(elem.k)) { this.e(line, `${base} necesita elementos int, float o string, no ${tyStr(elem)}`); return TErr; } ret = tArr(elem); break;
      case 'sort_by': if (!['Int', 'Float', 'Str'].includes(lamRet.k)) { this.e(line, `sort_by: la clave debe ser int, float o string, no ${tyStr(lamRet)}`); return TErr; } ret = tArr(elem); break;
      default: ret = TErr;
    }
    this.sites.set(id, { base, line, elem, aux, mode, caps, lam, lamRet, fty });
    return ret;
  }
  argc(line, name, n, got) {
    if (n !== got) { this.e(line, `'${name}' espera ${n} argumento(s), recibió ${got}`); return false; }
    return true;
  }
  checkArgs(line, name, ps, tys, args) {
    ps.forEach((p, i) => { if (i < tys.length && !compat(p, args ? this.coerce(p, args[i], tys[i]) : tys[i])) this.e(line, `argumento ${i + 1} de '${name}': se esperaba ${tyStr(p)} y llegó ${tyStr(tys[i])}`); });
  }
  expr(e) {
    const line = e.line;
    switch (e.k) {
      case 'Int': return TInt;
      case 'Float': return TFloat;
      case 'Str': return TStr;
      case 'Bool': return TBool;
      case 'Var': {
        const lk = this.lookup(e.n);
        if (lk) return lk[0];
        const f = this.funcs.get(e.n);
        if (f) return tFunc(f[0], f[1]);
        const hint = this.inLambda ? ' (las funciones anónimas no capturan variables de fuera: pásalas como parámetro)' : '';
        this.e(line, `variable '${e.n}' no declarada${hint}`);
        return TErr;
      }
      case 'Un': {
        const t = this.expr(e.e);
        if (is(t, 'Err')) return TErr;
        if (e.op === '-') { if (is(t, 'Int') || is(t, 'Float')) return t; this.e(line, `'-' no vale para ${tyStr(t)}`); return TErr; }
        if (is(t, 'Bool')) return TBool;
        this.e(line, `'!' no vale para ${tyStr(t)}`); return TErr;
      }
      case 'Bin': {
        const op = e.op;
        let ta = this.expr(e.l), tb = this.expr(e.r);
        const cmp = ['==', '!=', '<', '>', '<=', '>=', '&&', '||'].includes(op);
        if (is(ta, 'Err') || is(tb, 'Err')) return cmp ? TBool : TErr;
        const num = t => is(t, 'Int') || is(t, 'Float');
        // int con float: el int se convierte
        if (num(ta) && num(tb) && !tyEq(ta, tb) && op !== '%' && op !== '&&' && op !== '||') { ta = this.coerce(TFloat, e.l, ta); tb = this.coerce(TFloat, e.r, tb); }
        if (op === '&&' || op === '||') {
          if (!is(ta, 'Bool') || !is(tb, 'Bool')) this.e(line, `'${op}' necesita bool, recibió ${tyStr(ta)} y ${tyStr(tb)}`);
          return TBool;
        }
        if (op === '==' || op === '!=') {
          if (!compat(ta, tb)) this.e(line, `no se puede comparar ${tyStr(ta)} con ${tyStr(tb)}`);
          return TBool;
        }
        if (['<', '>', '<=', '>='].includes(op)) {
          if (!tyEq(ta, tb) || !(num(ta) || is(ta, 'Str'))) this.e(line, `'${op}' no vale entre ${tyStr(ta)} y ${tyStr(tb)}`);
          return TBool;
        }
        if (op === '+' && is(ta, 'Str') && is(tb, 'Str')) return TStr;
        if (op === '%') {
          if (is(ta, 'Int') && is(tb, 'Int')) return TInt;
          this.e(line, `'%' solo vale entre int, no ${tyStr(ta)} y ${tyStr(tb)}`); return TErr;
        }
        if (tyEq(ta, tb) && num(ta)) return ta;
        this.e(line, `'${op}' no vale entre ${tyStr(ta)} y ${tyStr(tb)} (usa float(x) o int(x) para convertir)`);
        return TErr;
      }
      case 'Call': return this.call(e);
      case 'Bind': {
        const tys = e.a.map(a => this.expr(a));
        const f = this.funcs.get(e.n);
        if (f && f[0].length >= tys.length) {
          const [ps, r] = f;
          ps.forEach((p, i) => { if (i < tys.length && !compat(p, tys[i])) this.e(line, `la captura ${i + 1} de la función anónima: se esperaba ${tyStr(p)} y llegó ${tyStr(tys[i])}`); });
          const n = tys.length;
          this.noteTypes(e.n, ps.length, tys);
          return tFunc(ps.slice(n), r);
        }
        this.e(line, 'función anónima no válida');
        return TErr;
      }
      case 'Field': {
        const t = this.expr(e.e);
        if (t.k === 'Struct') {
          const fs = this.structs.get(t.name);
          const x = fs && fs.find(y => y[0] === e.f);
          if (x) return x[1];
          this.e(line, `${t.name} no tiene el campo '${e.f}'`); return TErr;
        }
        if (t.k === 'Err') return TErr;
        this.e(line, `${tyStr(t)} no tiene campos`); return TErr;
      }
      case 'Index': {
        const t = this.expr(e.e), ti = this.expr(e.i);
        if (is(t, 'Json')) {
          if (!['Str', 'Int', 'Err'].includes(ti.k)) this.e(line, `un json se indexa con string o int, no ${tyStr(ti)}`);
          return TJson;
        }
        if (t.k === 'Dict') {
          if (!compat(t.key, ti)) this.e(line, `la clave del diccionario es ${tyStr(t.key)} y llegó ${tyStr(ti)}`);
          return t.val;
        }
        if (!is(ti, 'Int') && !is(ti, 'Err')) this.e(line, `el índice debe ser int, no ${tyStr(ti)}`);
        if (t.k === 'Arr') return t.t;
        if (t.k === 'Str') return TStr;
        if (t.k === 'Err') return TErr;
        this.e(line, `no se puede indexar ${tyStr(t)}`); return TErr;
      }
      case 'Dict': {
        const ps = e.pairs;
        if (ps.length === 0) return tDict(TAny, TAny);
        const kt = this.expr(ps[0][0]), vt = this.expr(ps[0][1]);
        if (!['Str', 'Int', 'Err'].includes(kt.k)) this.e(ps[0][0].line, `la clave de un diccionario debe ser string o int, no ${tyStr(kt)}`);
        for (const [k, v] of ps.slice(1)) {
          const a = this.expr(k), b = this.expr(v);
          if (!compat(kt, a)) this.e(k.line, `las claves son ${tyStr(kt)} y esta es ${tyStr(a)}`);
          if (!compat(vt, b)) this.e(v.line, `los valores son ${tyStr(vt)} y este es ${tyStr(b)}`);
        }
        return tDict(kt, vt);
      }
      case 'Arr': {
        if (e.a.length === 0) return tArr(TAny);
        const tys = e.a.map(x => this.expr(x));
        // [1, 2.5] es [float]
        const first = tys[0].k === 'Int' && tys.some(t => t.k === 'Float') ? this.coerce(TFloat, e.a[0], TInt) : tys[0];
        for (const [i, x] of e.a.entries()) {
          if (!i) continue;
          const t = this.coerce(first, x, tys[i]);
          if (!compat(first, t)) this.e(x.line, `el array es de ${tyStr(first)} y este valor es ${tyStr(t)}`);
        }
        return tArr(first);
      }
      case 'Lit': {
        const def = this.structs.get(e.n);
        if (!def) { this.e(line, `struct '${e.n}' no existe`); return TErr; }
        for (const [fname, v] of e.fields) {
          const t = this.expr(v);
          const d = def.find(x => x[0] === fname);
          if (!d) this.e(v.line, `${e.n} no tiene el campo '${fname}'`);
          else if (!compat(d[1], this.coerce(d[1], v, t))) this.e(v.line, `campo '${fname}' es ${tyStr(d[1])} pero el valor es ${tyStr(t)}`);
        }
        for (const [fname] of def) if (!e.fields.some(x => x[0] === fname)) this.e(line, `falta el campo '${fname}' en ${e.n}`);
        return tStruct(e.n);
      }
    }
    return TErr;
  }
  call(e) {
    const line = e.line, name = e.n, args = e.a;
    const sp = G.split(name);
    if (sp) return this.generic(line, sp[0], sp[1], args);
    const tys = args.map(a => this.expr(a));
    const n = name;
    switch (n) {
      case 'print': return TVoid;
      case 'input': if (args.length > 1) this.argc(line, name, 1, args.length); return TStr;
      case 'len':
        if (this.argc(line, name, 1, tys.length) && !['Arr', 'Dict', 'Json', 'Str', 'Err'].includes(tys[0].k)) this.e(line, `len no vale para ${tyStr(tys[0])}`);
        return TInt;
      case 'int': case 'float':
        if (this.argc(line, name, 1, tys.length) && !['Int', 'Float', 'Str', 'Err', 'Bool'].includes(tys[0].k)) this.e(line, `${name} no vale para ${tyStr(tys[0])}`);
        return n === 'int' ? TInt : TFloat;
      case 'str': this.argc(line, name, 1, tys.length); return TStr;
      case 'sqrt':
        if (this.argc(line, name, 1, tys.length) && !['Float', 'Err'].includes(this.coerce(TFloat, args[0], tys[0]).k)) this.e(line, `sqrt necesita float, no ${tyStr(tys[0])}`);
        return TFloat;
      case 'abs':
        if (this.argc(line, name, 1, tys.length)) {
          if (is(tys[0], 'Int') || is(tys[0], 'Float')) return tys[0];
          if (!is(tys[0], 'Err')) this.e(line, `abs no vale para ${tyStr(tys[0])}`);
        }
        return TErr;
      case 'push': {
        if (!this.argc(line, name, 2, tys.length)) return TErr;
        const t = tys[0];
        if (t.k === 'Arr') {
          if (is(t.t, 'Any')) return tArr(tys[1]);
          if (!compat(t.t, this.coerce(t.t, args[1], tys[1]))) this.e(line, `push: el array es de ${tyStr(t.t)} y el valor es ${tyStr(tys[1])}`);
          return tArr(t.t);
        }
        if (t.k === 'Err') return TErr;
        this.e(line, `push necesita un array, no ${tyStr(t)}`); return TErr;
      }
    }
    if (DICT_FUNCS.includes(n) && !this.funcs.has(n)) {
      const want = n === 'get' ? 3 : (n === 'keys' || n === 'values') ? 1 : 2;
      if (!this.argc(line, name, want, tys.length)) return TErr;
      const t = tys[0];
      if (t.k === 'Err') return TErr;
      if (t.k !== 'Dict') { this.e(line, `${n} necesita un diccionario, no ${tyStr(t)}`); return TErr; }
      const kt = t.key, vt = t.val;
      if (want >= 2 && !compat(kt, tys[1])) this.e(line, `${n}: la clave es ${tyStr(kt)} y llegó ${tyStr(tys[1])}`);
      switch (n) {
        case 'has': return TBool;
        case 'keys': return tArr(kt);
        case 'values': return tArr(vt);
        case 'remove': return tDict(kt, vt);
        default:
          if (!compat(vt, tys[2])) this.e(line, `get: el valor es ${tyStr(vt)} y el valor por defecto es ${tyStr(tys[2])}`);
          return is(vt, 'Any') ? tys[2] : vt;
      }
    }
    if (STR_FUNCS.includes(n)) {
      const s = TStr, i = TInt;
      let params, ret;
      switch (n) {
        case 'substr': params = [s, i, i]; ret = TStr; break;
        case 'upper': case 'lower': case 'trim': params = [s]; ret = TStr; break;
        case 'find': params = [s, s]; ret = TInt; break;
        case 'contains': case 'starts_with': case 'ends_with': params = [s, s]; ret = TBool; break;
        case 'replace': params = [s, s, s]; ret = TStr; break;
        case 'split': params = [s, s]; ret = tArr(TStr); break;
        case 'join': params = [tArr(TStr), s]; ret = TStr; break;
        case 'repeat': params = [s, i]; ret = TStr; break;
        case 'chr': params = [i]; ret = TStr; break;
        default: params = [s]; ret = TInt;
      }
      if (this.argc(line, name, params.length, tys.length)) this.checkArgs(line, name, params, tys);
      return ret;
    }
    if (Object.prototype.hasOwnProperty.call(NATIVES, n)) {
      const [params, rc] = NATIVES[n];
      if (this.argc(line, name, params.length, tys.length)) {
        [...params].forEach((p, k) => {
          let a = tys[k];
          if (p === 'x') return;
          if (p === 'n') { if (!['Int', 'Float', 'Err', 'Any'].includes(a.k)) this.e(line, `argumento ${k + 1} de '${name}': se esperaba un número y llegó ${tyStr(a)}`); return; }
          a = this.coerce(natTy(p), args[k], a);
          if (!compat(natTy(p), a)) this.e(line, `argumento ${k + 1} de '${name}': se esperaba ${tyStr(natTy(p))} y llegó ${tyStr(a)}`);
        });
      }
      return natTy(rc);
    }
    const fixed = {
      draw_text_center: [4, TVoid], ui_font: [1, TVoid], draw_stack: [1, TVoid], draw_stack_space: [1, TVoid], draw_stack_ui: [1, TVoid], draw_stack_text: [3, TVoid], draw_stack_image: [3, TVoid], draw_stack_end: [0, TVoid],
      random: [1, TInt], window: [3, TVoid], draw_clear: [1, TVoid], draw_text: [4, TVoid], draw_circle: [4, TVoid], draw_rect: [5, TVoid], draw_line: [5, TVoid],
      key_down: [1, TBool], mouse_x: [0, TInt], mouse_y: [0, TInt], wait: [1, TVoid],
      ui_button: [5, TInt], ui_textbox: [4, TInt], ui_textarea: [4, TInt], ui_label: [5, TInt], ui_set_text: [2, TVoid], ui_set: [3, TVoid], ui_get_text: [1, TStr], ui_clicked: [1, TBool],
      ui_checkbox: [5, TInt], ui_select: [5, TInt], ui_slider: [7, TInt], ui_checked: [1, TBool], ui_value: [1, TInt], ui_theme: [1, TVoid],
      draw_image: [3, TVoid], draw_sprite_ex: [11, TVoid], play_tone: [2, TVoid], draw_sprite: [9, TVoid], draw_image_size: [5, TVoid],
      play_sound: [1, TVoid], play_sound_loop: [1, TVoid], play_sound_loop_volume: [2, TVoid], stop_sound: [0, TVoid], draw_text_size: [5, TVoid],
      ui_box: [3, TInt], ui_end: [0, TVoid], ui_web: [4, TVoid], ui_js: [1, TVoid], ui_web_next: [0, TStr],
    };
    if (n === '__native') return TVoid;
    if (Object.prototype.hasOwnProperty.call(fixed, n)) { this.argc(line, name, fixed[n][0], tys.length); return fixed[n][1]; }
    const lk = this.lookup(name);
    const lt = lk ? lk[0] : null;
    if (lt) {
      if (lt.k === 'Func') {
        if (this.argc(line, name, lt.ps.length, tys.length)) this.checkArgs(line, name, lt.ps, tys, args);
        return lt.ret;
      }
      if (lt.k === 'Err') return TErr;
      this.e(line, `'${name}' es ${tyStr(lt)} y no se puede llamar`); return TErr;
    }
    const f = this.funcs.get(name);
    if (!f) { this.e(line, `función '${name}' no existe`); return TErr; }
    const [ps, r] = f;
    if (this.argc(line, name, ps.length, tys.length)) {
      this.checkArgs(line, name, ps, tys, args);
      if (ps.some(p => is(p, 'Any'))) this.noteTypes(name, ps.length, tys);
    }
    return r;
  }
}

function checkOnce(p, lams) {
  const c = new Checker(lams);
  c.run(p);
  return [c.errs, c.patches, c.globals, c.sites, c.floats];
}

function check(p) {
  let errs = [], floats = new Set();
  sugar.autoGlobals(p);
  const lams = G.prepare(p);
  let converged = false;
  for (let it = 0; it < 10; it++) {
    const [e, patches, gl, sites, fl] = checkOnce(p, lams);
    floats = fl;
    errs = e;
    if (errs.length === 0 && sites.size > 0) {
      try { G.resolve(p, sites); } catch (ex) { return [ex.message]; }
      continue;
    }
    for (const st of p.stmts) {
      if (st.k === 'Let' && st.global && !st.ty) {
        const g = gl.get(st.name);
        if (g && g[0].k !== 'Any' && g[0].k !== 'Err') st.ty = g[0];
      }
    }
    let changed = false;
    for (const f of p.funcs) {
      const tys = patches.get(f.name);
      if (tys) tys.forEach((t, i) => {
        if (i < f.params.length && is(f.params[i][1], 'Any') && t.k !== 'Any' && t.k !== 'Err') { f.params[i][1] = t; changed = true; }
      });
    }
    if (!changed) { converged = true; break; }
  }
  if (errs.length === 0 && converged) sugar.toFloat(p, floats);
  if (errs.length === 0 && !converged) errs.push('no se pudieron deducir todos los tipos (demasiadas pasadas): escribe los tipos explícitos');
  if (errs.length === 0) {
    let left = null;
    const f = e => { if (e.k === 'Call') { const sp = G.split(e.n); if (sp && !left) left = [sp[0], e.line]; } };
    forExprs(p.stmts, f);
    for (const fd of p.funcs) forExprs(fd.body, f);
    if (left) errs.push(`${at(left[1])}: no se puede inferir el tipo de los elementos en '${left[0]}'`);
  }
  return errs;
}
module.exports = { check, alwaysReturns };

};
defs["./compile"] = function (module, exports, require) {
'use strict';
// Pipeline del frontend (main.rs compile()): lex -> parse -> capture -> link -> check -> prune
const { lex, SbError } = require('./lexer');
const { Parser } = require('./parser');
const capture = require('./capture');
const forms = require('./forms');
const modules = require('./modules');
const checker = require('./checker');
const hof = require('./hof');

// opts.sources: módulos del usuario { nombre: código }; opts.ui: contenido de assets/<programa>.ui.json (si lo hay)
function compile(code, opts = {}) {
  const spk3dScript = /^\s*#@spk3d/.test(code);
  let lexed;
  try { lexed = lex(code); } catch (e) { if (e instanceof SbError) { e.phase = 'lex'; } throw e; }
  let prog;
  try { prog = new Parser(lexed.toks).program(); } catch (e) { if (e instanceof SbError) e.phase = 'syntax'; throw e; }
  // modo formulario (VB6/Delphi): `form ...` en el código, o el .ui.json si no hay `main`
  try {
    if (!prog.form && opts.ui && !prog.funcs.some(x => x.name === 'main')) prog.form = forms.fromJson(opts.ui);
    if (prog.form) { forms.expand(prog, prog.form, Parser); prog.form = null; }
  } catch (e) { if (e instanceof SbError) e.phase = 'syntax'; throw e; }
  prog.crates = lexed.crates; prog.rsBlocks = lexed.rsBlocks;
  capture.lift(prog);
  try { prog = modules.link(prog, { sources: opts.sources, loadSource: opts.loadSource, spk3dScript }); } catch (e) { if (e instanceof SbError) e.phase = 'link'; throw e; }
  const errs = checker.check(prog);
  if (errs.length) { const e = new SbError(errs.map(x => `Error de tipos: ${x}`).join('\n') + `\n${errs.length} error(es). No se ejecuta.`); e.phase = 'types'; e.errs = errs; throw e; }
  hof.prune(prog);
  return prog;
}
module.exports = { compile };

};
defs["./data"] = function (module, exports, require) {
// GENERADO por tools/gen_data.py: no lo edites a mano.
"use strict";
const NATIVES = {"fs.read": ["s", "s"], "fs.write": ["ss", "v"], "fs.append": ["ss", "v"], "fs.exists": ["s", "b"], "fs.is_dir": ["s", "b"], "fs.size": ["s", "i"], "fs.remove": ["s", "v"], "fs.mkdir": ["s", "v"], "fs.lines": ["s", "a"], "fs.list": ["s", "a"], "os.args": ["", "a"], "os.env": ["s", "s"], "os.has_env": ["s", "b"], "os.set_env": ["ss", "v"], "os.platform": ["", "s"], "os.cwd": ["", "s"], "os.chdir": ["s", "v"], "os.exit": ["i", "v"], "os.run": ["s", "i"], "os.output": ["s", "s"], "time.now": ["", "f"], "time.millis": ["", "i"], "time.clock": ["", "f"], "time.sleep": ["n", "v"], "time.local": ["n", "l"], "time.utc": ["n", "l"], "time.format": ["ns", "s"], "time.format_utc": ["ns", "s"], "time.make": ["iiiiii", "f"], "time.make_utc": ["iiiiii", "f"], "net.get": ["s", "s"], "net.get_h": ["ss", "s"], "net.post": ["sss", "s"], "net.status": ["s", "i"], "net.download": ["ss", "i"], "net.encode": ["s", "s"], "net.timeout": ["i", "v"], "json.parse": ["s", "j"], "json.encode": ["x", "s"], "json.pretty": ["x", "s"], "json.of": ["x", "j"], "json.kind": ["j", "s"], "json.len": ["j", "i"], "json.keys": ["j", "a"], "json.items": ["j", "J"], "json.has": ["js", "b"], "json.get": ["js", "j"], "json.to_str": ["j", "s"], "json.to_int": ["j", "i"], "json.to_float": ["j", "f"], "json.to_bool": ["j", "b"], "json.set": ["jsj", "j"], "json.push": ["jj", "j"], "json.read": ["s", "j"], "json.write": ["sx", "v"], "text.pad_left": ["sis", "s"], "text.pad_right": ["sis", "s"], "text.center": ["sis", "s"], "text.trim_left": ["s", "s"], "text.trim_right": ["s", "s"], "text.reverse": ["s", "s"], "text.count": ["ss", "i"], "text.index_of": ["ssi", "i"], "text.last_index_of": ["ss", "i"], "text.lines": ["s", "a"], "text.words": ["s", "a"], "text.capitalize": ["s", "s"], "text.title": ["s", "s"], "text.is_int": ["s", "b"], "text.is_float": ["s", "b"], "text.is_blank": ["s", "b"], "text.is_alpha": ["s", "b"], "text.is_digit": ["s", "b"], "text.left": ["si", "s"], "text.right": ["si", "s"], "text.strip_prefix": ["ss", "s"], "text.strip_suffix": ["ss", "s"], "text.replace_first": ["sss", "s"], "text.fixed": ["fi", "s"], "text.hex": ["i", "s"], "text.bin": ["i", "s"], "text.from_hex": ["s", "i"], "text.from_bin": ["s", "i"], "text.base64": ["s", "s"], "text.from_base64": ["s", "s"], "text.format": ["sa", "s"], "re.is_match": ["ss", "b"], "re.pos": ["ss", "i"], "re.find": ["ss", "s"], "re.groups": ["ss", "a"], "re.find_all": ["ss", "a"], "re.replace": ["sss", "s"], "re.replace_first": ["sss", "s"], "re.split": ["ss", "a"], "re.escape": ["s", "s"], "net.connect": ["si", "i"], "net.listen": ["i", "i"], "net.accept": ["i", "i"], "net.port": ["i", "i"], "net.peer": ["i", "s"], "net.send": ["is", "v"], "net.send_bytes": ["il", "v"], "net.recv": ["ii", "s"], "net.recv_bytes": ["ii", "l"], "net.recv_line": ["i", "s"], "net.eof": ["i", "b"], "net.timeout_conn": ["ii", "v"], "net.close": ["i", "v"], "net.ready": ["ii", "b"], "serial.ready": ["ii", "b"], "serial.list": ["", "a"], "serial.open": ["si", "i"], "serial.write": ["is", "v"], "serial.write_bytes": ["il", "v"], "serial.read": ["ii", "s"], "serial.read_bytes": ["ii", "l"], "serial.read_line": ["i", "s"], "serial.eof": ["i", "b"], "serial.timeout": ["ii", "v"], "serial.close": ["i", "v"], "serial.set_dtr": ["ib", "v"], "serial.set_rts": ["ib", "v"], "serial.available": ["i", "i"], "xml.parse": ["s", "j"], "xml.read": ["s", "j"], "xml.encode": ["j", "s"], "xml.pretty": ["j", "s"], "xml.write": ["sj", "v"], "err.fail": ["s", "v"], "math.sqrt": ["n", "f"], "math.abs": ["n", "f"], "math.sin": ["n", "f"], "math.cos": ["n", "f"], "math.tan": ["n", "f"], "math.asin": ["n", "f"], "math.acos": ["n", "f"], "math.atan": ["n", "f"], "math.sinh": ["n", "f"], "math.cosh": ["n", "f"], "math.tanh": ["n", "f"], "math.exp": ["n", "f"], "math.log": ["n", "f"], "math.log2": ["n", "f"], "math.log10": ["n", "f"], "math.floor": ["n", "f"], "math.ceil": ["n", "f"], "math.round": ["n", "f"], "math.trunc": ["n", "f"], "math.cbrt": ["n", "f"], "math.pow": ["nn", "f"], "math.atan2": ["nn", "f"], "math.min": ["nn", "f"], "math.max": ["nn", "f"], "math.hypot": ["nn", "f"]};
const LIB = {"ui": "\n\n\n\n\n\n\n\n\n\n@native(\"window\") fn window(string titulo, int ancho, int alto)\n@native(\"wait\") fn wait(int ms)\n@native(\"ui_theme\") fn theme(string nombre)\n\n\n@native(\"draw_clear\") fn clear(string color)\n@native(\"draw_text\") fn text(int x, int y, string texto, string color)\n@native(\"draw_text_size\") fn text_size(int x, int y, string texto, int tam, string color)\n\n@native(\"draw_text_center\") fn text_center(int y, string texto, int tam, string color)\n\n\n\n\n\n\n\n\n\n@native(\"draw_stack\") fn stack(int separacion)\n@native(\"draw_stack_text\") fn add_text(string texto, int tam, string color)\n@native(\"draw_stack_image\") fn add_image(string ruta, int ancho, int alto)\n@native(\"draw_stack_space\") fn add_space(int alto)\n@native(\"draw_stack_ui\") fn add(int control)\n@native(\"draw_stack_end\") fn stack_end()\n\n@native(\"ui_font\") fn font(string nombre)\n@native(\"draw_circle\") fn circle(int x, int y, int radio, string color)\n@native(\"draw_rect\") fn rect(int x, int y, int ancho, int alto, string color)\n@native(\"draw_line\") fn line(int x1, int y1, int x2, int y2, string color)\n@native(\"draw_image\") fn image(string ruta, int x, int y)\n@native(\"draw_image_size\") fn image_size(string ruta, int x, int y, int ancho, int alto)\n\n\n@native(\"draw_sprite_ex\") fn sprite_ex(string ruta, int sx, int sy, int sw, int sh, int x, int y, int w, int h, int grados, int volteo)\n\n@native(\"play_tone\") fn tone(int hz, int ms)\n@native(\"draw_sprite\") fn sprite(string ruta, int sx, int sy, int sw, int sh, int x, int y, int w, int h)\n\n\n@native(\"ui_button\") fn button(int x, int y, int ancho, int alto, string texto) -> int\n@native(\"ui_textbox\") fn textbox(int x, int y, int ancho, int alto) -> int\n@native(\"ui_textarea\") fn textarea(int x, int y, int ancho, int alto) -> int\n@native(\"ui_label\") fn label(int x, int y, int ancho, int alto, string texto) -> int\n@native(\"ui_checkbox\") fn checkbox(int x, int y, int ancho, int alto, string texto) -> int\n@native(\"ui_select\") fn select(int x, int y, int ancho, int alto, string opciones) -> int\n@native(\"ui_slider\") fn slider(int x, int y, int ancho, int alto, int minimo, int maximo, int valor) -> int\n@native(\"ui_set_text\") fn set_text(int id, string texto)\n@native(\"ui_get_text\") fn get_text(int id) -> string\n@native(\"ui_clicked\") fn clicked(int id) -> bool\n@native(\"ui_checked\") fn checked(int id) -> bool\n@native(\"ui_value\") fn value(int id) -> int\n\n\n@native(\"play_sound\") fn play_sound(string ruta)\n@native(\"play_sound_loop\") fn play_sound_loop(string ruta)\n@native(\"play_sound_loop_volume\") fn play_sound_loop_volume(string ruta, int volumen)\n@native(\"stop_sound\") fn stop_sound()\n\n\n@native(\"key_down\") fn key_down(string tecla) -> bool\n@native(\"mouse_x\") fn mouse_x() -> int\n@native(\"mouse_y\") fn mouse_y() -> int\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n@native(\"ui_box\") fn box(int tipo, int separacion, int columnas) -> int   // 0 = fila, 1 = columna, 2 = rejilla\n@native(\"ui_end\") fn end()\nfn row(int separacion) -> int { return box(0, separacion, 1) }\nfn col(int separacion) -> int { return box(1, separacion, 1) }\nfn grid(int columnas, int separacion) -> int { return box(2, separacion, columnas) }\n\n\n\n\n\n\n\n\n\n\n\n\n\n@native(\"ui_web\") fn web(string ruta, string titulo, int ancho, int alto)\n@native(\"ui_js\") fn js(string codigo)\n@native(\"ui_web_next\") fn web_next() -> string\n", "game": "\n\n\n\n\n\n\n\n\n\n\n\n\n\nimport time\nimport ui\n\nglobal var int last_ms = 0\n\n\n\n\nfn frame(int fps) -> int {\n    var f = fps\n    if f < 1 { f = 1 }\n    let target = 1000 / f\n    ui.wait(target)\n    let now = time.millis()\n    var dt = target\n    if last_ms > 0 { dt = now - last_ms }\n    if dt > 100 { dt = 100 }\n    if dt < 1 { dt = 1 }\n    last_ms = now\n    return dt\n}\n\n\nfn secs(int dt) -> float { return float(dt) / 1000.0 }\n\n\nfn pressed() -> bool { return ui.key_down(\"mouse\") }\n\n\nfn hit_point_rect(int px, int py, int rx, int ry, int rw, int rh) -> bool {\n    return px >= rx && px < rx + rw && py >= ry && py < ry + rh\n}\n\n\nfn hit_rect(int ax, int ay, int aw, int ah, int bx, int by, int bw, int bh) -> bool {\n    return ax < bx + bw && bx < ax + aw && ay < by + bh && by < ay + ah\n}\n\n\nfn hit_circle(int ax, int ay, int ar, int bx, int by, int br) -> bool {\n    let dx = ax - bx\n    let dy = ay - by\n    let r = ar + br\n    return dx * dx + dy * dy <= r * r\n}\n\n\nfn hit_circle_rect(int cx, int cy, int r, int rx, int ry, int rw, int rh) -> bool {\n    var nx = cx\n    if nx < rx { nx = rx }\n    if nx > rx + rw { nx = rx + rw }\n    var ny = cy\n    if ny < ry { ny = ry }\n    if ny > ry + rh { ny = ry + rh }\n    let dx = cx - nx\n    let dy = cy - ny\n    return dx * dx + dy * dy <= r * r\n}\n\n\nfn clamp(int v, int lo, int hi) -> int {\n    if v < lo { return lo }\n    if v > hi { return hi }\n    return v\n}\n\nfn sign(int v) -> int {\n    if v < 0 { return -1 }\n    if v > 0 { return 1 }\n    return 0\n}\n\n\n\n\nfn sprite_frame(string ruta, int n, int fw, int fh, int x, int y, int w, int h) {\n    ui.sprite(ruta, n * fw, 0, fw, fh, x, y, w, h)\n}\n\n\n\nfn anim_frame(int fps, int n) -> int {\n    if fps < 1 || n < 1 { return 0 }\n    return (time.millis() * fps / 1000) % n\n}\n\n\nfn sprite_cell(string ruta, int col, int fila, int fw, int fh, int x, int y, int w, int h) {\n    ui.sprite(ruta, col * fw, fila * fh, fw, fh, x, y, w, h)\n}\n\n\nfn beep() { ui.tone(880, 90) }\nfn boom() { ui.tone(110, 220) }\nfn coin() { ui.tone(988, 60)  ui.tone(1319, 140) }\n\n\n\n\n\nfn tilemap_draw(string ruta, [int] mapa, int cols, int tcols, int tw, int th, int x, int y) {\n    var c = 0\n    var py = y\n    for t in mapa {\n        if t >= 0 {\n            ui.sprite(ruta, (t % tcols) * tw, (t / tcols) * th, tw, th, x + c * tw, py, tw, th)\n        }\n        c = c + 1\n        if c >= cols { c = 0  py = py + th }\n    }\n}\n\n\nfn tile_at([int] mapa, int cols, int tw, int th, int px, int py) -> int {\n    if px < 0 || py < 0 { return -1 }\n    let c = px / tw\n    let r = py / th\n    if c >= cols { return -1 }\n    let i = r * cols + c\n    if i >= len(mapa) { return -1 }\n    return mapa[i]\n}\n", "spk3d": "\n\n\n\n\n\n\n\n\n\n\n\n\n\n\nfn decir(string texto) { }\nfn decir_a(string texto, string quien) { }\nfn elegir(string pregunta, [string] opciones) -> int { return 0 }\nfn aviso(string texto) { }\nfn sonido(string nombre) { }\nfn esperar(float segundos) { }\nfn azar(int n) -> int { return 0 }\n\n\nfn guardar(string clave, int valor) { }\nfn leer(string clave) -> int { return 0 }\nfn guardar_txt(string clave, string valor) { }\nfn leer_txt(string clave) -> string { return \"\" }\nfn dar(string objeto) { }\nfn dar_n(string objeto, int n) { }\nfn quitar(string objeto) -> bool { return false }\nfn quitar_n(string objeto, int n) -> bool { return false }\nfn tiene(string objeto) -> bool { return false }\nfn cuenta(string objeto) -> int { return 0 }\n\n\nfn abrir(string sala) { }\nfn cerrar(string sala) { }\nfn ir(string mapa, float x, float y) { }\nfn poner(float x, float y) { }\nfn suelo(float x, float y) -> float { return 0.0 }\nfn aparecer(string id, float x, float y) { }\nfn aparecer_ex(string id, float x, float y, string color, string forma, float alto) { }\nfn quitar_cosa(string id) { }\n\n\nfn curar(int n) { }\nfn dar_arma(string arma) { }\nfn batalla(string id) { }\nfn descansar() { }\n\n\nfn al_empezar(fn() f) { }\nfn al_matar(fn() f) { }\nfn al_entrar(string id, fn() f) { }\nfn al_salir(string id, fn() f) { }\nfn al_hablar(string id, fn() f) { }\nfn al_recoger(string id, fn() f) { }\nfn cada(float segundos, fn() f) { }\n", "fs": "\n\n\n\n\n\n\n\n\n\n@native(\"fs.read\") fn read(string ruta) -> string            // contenido completo\n@native(\"fs.write\") fn write(string ruta, string texto)      // crea o reemplaza\n@native(\"fs.append\") fn append(string ruta, string texto)    // añade al final (crea si no existe)\n@native(\"fs.exists\") fn exists(string ruta) -> bool\n@native(\"fs.is_dir\") fn is_dir(string ruta) -> bool\n@native(\"fs.size\") fn size(string ruta) -> int               // bytes\n@native(\"fs.remove\") fn remove(string ruta)                  // archivo o carpeta vacía\n@native(\"fs.mkdir\") fn mkdir(string ruta)                    // crea también las carpetas intermedias\n@native(\"fs.lines\") fn lines(string ruta) -> [string]        // sin saltos de línea\n@native(\"fs.list\") fn list(string ruta) -> [string]          // nombres ordenados\n\n\nfn path_join(string a, string b) -> string {\n    if len(a) == 0 { return b }\n    if ends_with(a, \"/\") || ends_with(a, \"\\\\\") { return a + b }\n    return a + \"/\" + b\n}\n\n\nfn write_lines(string ruta, [string] ls) {\n    var t = \"\"\n    for l in ls { t += l + \"\\n\" }\n    write(ruta, t)\n}\n", "os": "\n\n\n\n\n\n\n\n\n@native(\"os.args\") fn args() -> [string]           // argumentos del programa (sin el archivo)\n@native(\"os.env\") fn env(string nombre) -> string  // \"\" si no existe\n@native(\"os.has_env\") fn has_env(string nombre) -> bool\n@native(\"os.set_env\") fn set_env(string nombre, string valor)\n@native(\"os.platform\") fn platform() -> string\n@native(\"os.cwd\") fn cwd() -> string               // carpeta actual\n@native(\"os.chdir\") fn chdir(string ruta)\n@native(\"os.exit\") fn exit(int codigo)             // termina el programa\n@native(\"os.run\") fn run(string orden) -> int      // ejecuta una orden del sistema; devuelve su código de salida\n@native(\"os.output\") fn output(string orden) -> string   // ejecuta y devuelve lo que escribe\n\nfn is_windows() -> bool { return platform() == \"windows\" }\n", "time": "\n\n\n\n\n\n\n\n\n\n\n\n\n@native(\"time.now\") fn now() -> float              // segundos desde 1970\n@native(\"time.millis\") fn millis() -> int          // milisegundos desde 1970\n@native(\"time.clock\") fn clock() -> float          // cronómetro: segundos desde que empezó el programa\n@native(\"time.sleep\") fn sleep(float segundos)     // espera (acepta int o float)\n@native(\"time.local\") fn local(float t) -> [int]   // hora local desglosada\n@native(\"time.utc\") fn utc(float t) -> [int]       // UTC desglosada\n@native(\"time.format\") fn format(float t, string formato) -> string\n@native(\"time.format_utc\") fn format_utc(float t, string formato) -> string\n@native(\"time.make\") fn make(int anio, int mes, int dia, int hora, int minuto, int segundo) -> float       // desde hora local\n@native(\"time.make_utc\") fn make_utc(int anio, int mes, int dia, int hora, int minuto, int segundo) -> float\n\nfn elapsed(float desde) -> float { return clock() - desde }\n\n\nfn weekday_name(int d) -> string {\n    let [string] n = [\"lunes\", \"martes\", \"miércoles\", \"jueves\", \"viernes\", \"sábado\", \"domingo\"]\n    if d < 1 || d > 7 { return \"?\" }\n    return n[d - 1]\n}\n\n\nfn month_name(int m) -> string {\n    let [string] n = [\"enero\", \"febrero\", \"marzo\", \"abril\", \"mayo\", \"junio\", \"julio\", \"agosto\", \"septiembre\", \"octubre\", \"noviembre\", \"diciembre\"]\n    if m < 1 || m > 12 { return \"?\" }\n    return n[m - 1]\n}\n", "net": "\n\n\n\n\n\n\n\n\n\n@native(\"net.get\") fn get(string url) -> string                         // cuerpo de la respuesta\n@native(\"net.get_h\") fn get_h(string url, string cabecera) -> string    // GET con una cabecera: \"Authorization: Bearer x\"\n@native(\"net.post\") fn post(string url, string cuerpo, string tipo) -> string  // tipo \"\" = text/plain\n@native(\"net.status\") fn status(string url) -> int                      // código HTTP (200, 404...) sin error\n@native(\"net.download\") fn download(string url, string ruta) -> int     // guarda en un archivo; devuelve los bytes\n@native(\"net.encode\") fn encode(string texto) -> string                 // codifica para usar en una URL\n@native(\"net.timeout\") fn timeout(int segundos)                         // espera máxima (por defecto 30)\n\nfn post_json(string url, string json) -> string {\n    return post(url, json, \"application/json\")\n}\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n@native(\"net.connect\") fn connect(string host, int puerto) -> int\n@native(\"net.listen\") fn listen(int puerto) -> int                       // puerto 0 = elige uno libre (míralo con net.port)\n@native(\"net.accept\") fn accept(int servidor) -> int\n@native(\"net.port\") fn port(int manejador) -> int\n@native(\"net.peer\") fn peer(int conexion) -> string                      // \"ip:puerto\" del otro extremo\n@native(\"net.send\") fn send(int conexion, string texto)\n@native(\"net.send_bytes\") fn send_bytes(int conexion, [int] bytes)\n@native(\"net.recv\") fn recv(int conexion, int max) -> string             // hasta max bytes\n@native(\"net.recv_bytes\") fn recv_bytes(int conexion, int max) -> [int]\n@native(\"net.recv_line\") fn recv_line(int conexion) -> string            // una línea, sin el salto\n@native(\"net.eof\") fn eof(int conexion) -> bool\n@native(\"net.timeout_conn\") fn conn_timeout(int conexion, int ms)        // 0 = sin límite\n@native(\"net.close\") fn close(int manejador)\n\n@native(\"net.ready\") fn ready(int manejador, int ms) -> bool          // ¿hay datos que leer (o un cliente que aceptar) en ms milisegundos? 0 = no espera\n", "err": "\n\n\n\n\n\n\n\n\n\n\n\n\n@native(\"err.fail\") fn fail(string mensaje)\n", "text": "\n\n\n\n\n\n\n\n\n\n\n\n@native(\"text.pad_left\") fn pad_left(string s, int ancho, string relleno) -> string\n@native(\"text.pad_right\") fn pad_right(string s, int ancho, string relleno) -> string\n@native(\"text.center\") fn center(string s, int ancho, string relleno) -> string\n@native(\"text.fixed\") fn fixed(float x, int decimales) -> string      // 3.14159, 2 -> \"3.14\"\n@native(\"text.format\") fn format(string plantilla, [string] valores) -> string   // sustituye cada {} (y {{ }} son llaves)\n\n\n@native(\"text.count\") fn count(string s, string sub) -> int\n@native(\"text.index_of\") fn index_of(string s, string sub, int desde) -> int     // -1 si no está\n@native(\"text.last_index_of\") fn last_index_of(string s, string sub) -> int\n@native(\"text.left\") fn left(string s, int n) -> string\n@native(\"text.right\") fn right(string s, int n) -> string\n@native(\"text.strip_prefix\") fn strip_prefix(string s, string prefijo) -> string\n@native(\"text.strip_suffix\") fn strip_suffix(string s, string sufijo) -> string\n@native(\"text.replace_first\") fn replace_first(string s, string de, string a) -> string\n\n\n@native(\"text.trim_left\") fn trim_left(string s) -> string\n@native(\"text.trim_right\") fn trim_right(string s) -> string\n@native(\"text.reverse\") fn reverse(string s) -> string\n@native(\"text.capitalize\") fn capitalize(string s) -> string             // \"hOLA mundo\" -> \"Hola mundo\"\n@native(\"text.title\") fn title(string s) -> string                       // \"hola mundo\" -> \"Hola Mundo\"\n@native(\"text.lines\") fn lines(string s) -> [string]\n@native(\"text.words\") fn words(string s) -> [string]                     // separa por espacios en blanco\n\n\n@native(\"text.is_int\") fn is_int(string s) -> bool\n@native(\"text.is_float\") fn is_float(string s) -> bool\n@native(\"text.is_blank\") fn is_blank(string s) -> bool\n@native(\"text.is_alpha\") fn is_alpha(string s) -> bool\n@native(\"text.is_digit\") fn is_digit(string s) -> bool\n\n\n@native(\"text.hex\") fn hex(int n) -> string\n@native(\"text.bin\") fn bin(int n) -> string\n@native(\"text.from_hex\") fn from_hex(string s) -> int\n@native(\"text.from_bin\") fn from_bin(string s) -> int\n@native(\"text.base64\") fn base64(string s) -> string\n@native(\"text.from_base64\") fn from_base64(string s) -> string\n", "re": "\n\n\n\n\n\n\n\n\n\n\n\n@native(\"re.is_match\") fn is_match(string patron, string s) -> bool\n@native(\"re.pos\") fn pos(string patron, string s) -> int                  // posición del primer encuentro, o -1\n@native(\"re.find\") fn find(string patron, string s) -> string             // primer encuentro, o \"\"\n@native(\"re.groups\") fn groups(string patron, string s) -> [string]       // [todo, grupo1, grupo2...]; [] si no encaja\n@native(\"re.find_all\") fn find_all(string patron, string s) -> [string]\n@native(\"re.replace\") fn replace(string patron, string s, string por) -> string          // todos; $1 $2 en \"por\"\n@native(\"re.replace_first\") fn replace_first(string patron, string s, string por) -> string\n@native(\"re.split\") fn split(string patron, string s) -> [string]\n@native(\"re.escape\") fn escape(string s) -> string                         // para usar un texto literal dentro de un patrón\n", "xml": "\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\nimport json\n\n@native(\"xml.parse\") fn parse(string texto) -> json\n@native(\"xml.read\") fn read(string ruta) -> json\n@native(\"xml.encode\") fn encode(json elemento) -> string          // una línea\n@native(\"xml.pretty\") fn pretty(json elemento) -> string          // con sangría\n@native(\"xml.write\") fn write(string ruta, json elemento)\n\nfn name(json e) -> string { return json.to_str(e[\"name\"]) }\nfn children(json e) -> [json] { return json.items(e[\"children\"]) }\n\n\nfn attr(json e, string clave) -> string {\n    let a = e[\"attrs\"]\n    if json.has(a, clave) { return json.to_str(a[clave]) }\n    return \"\"\n}\n\nfn has_attr(json e, string clave) -> bool { return json.has(e[\"attrs\"], clave) }\n\n\nfn child(json e, string nombre) -> json {\n    for h in children(e) {\n        if name(h) == nombre { return h }\n    }\n    return json.parse(\"null\")\n}\n\n\nfn find_all(json e, string nombre) -> [json] {\n    var [json] r = []\n    for h in children(e) {\n        if name(h) == nombre { r = push(r, h) }\n    }\n    return r\n}\n\n\nfn text(json e) -> string {\n    var t = json.to_str(e[\"text\"])\n    for h in children(e) { t = t + text(h) }\n    return t\n}\n\n\nfn element(string nombre, string texto) -> json {\n    return json.parse(\"{\\\"name\\\": \" + json.encode(nombre) + \", \\\"attrs\\\": {}, \\\"text\\\": \" + json.encode(texto) + \", \\\"children\\\": []}\")\n}\n\nfn set_attr(json e, string clave, string valor) -> json {\n    return json.set(e, \"attrs\", json.set(e[\"attrs\"], clave, json.of(valor)))\n}\n\nfn add(json e, json hijo) -> json {\n    return json.set(e, \"children\", json.push(e[\"children\"], hijo))\n}\n", "serial": "\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n@native(\"serial.list\") fn list() -> [string]\n@native(\"serial.open\") fn open(string puerto, int baudios) -> int\n@native(\"serial.close\") fn close(int puerto)\n@native(\"serial.timeout\") fn timeout(int puerto, int ms)\n@native(\"serial.write\") fn write(int puerto, string texto)\n@native(\"serial.write_bytes\") fn write_bytes(int puerto, [int] bytes)\n@native(\"serial.read\") fn read(int puerto, int max) -> string\n@native(\"serial.read_bytes\") fn read_bytes(int puerto, int max) -> [int]\n@native(\"serial.read_line\") fn read_line(int puerto) -> string\n@native(\"serial.eof\") fn eof(int puerto) -> bool\n@native(\"serial.available\") fn available(int puerto) -> int              // bytes esperando\n@native(\"serial.set_dtr\") fn set_dtr(int puerto, bool activo)\n@native(\"serial.set_rts\") fn set_rts(int puerto, bool activo)\n\n@native(\"serial.ready\") fn ready(int puerto, int ms) -> bool          // ¿hay datos que leer en ms milisegundos?\n", "evt": "\n\n\n\n\n\n\n\n\n\n\n\n\n\nimport time\nimport net\n\nglobal var [int] ev_kind = []     // 0 = una vez, 1 = repetido, 2 = accept, 3 = legible\nglobal var [int] ev_due = []      // milisegundos (time.millis) del próximo disparo\nglobal var [int] ev_period = []\nglobal var [int] ev_handle = []\nglobal var [int] ev_alive = []\nglobal var [fn()] ev_cb0 = []\nglobal var [fn(int)] ev_cb1 = []\nglobal var ev_stop = false\n\nfn noop() { }\nfn noop1(int h) { }\n\nfn add(int kind, int due, int period, int handle, fn() c0, fn(int) c1) -> int {\n    ev_kind = push(ev_kind, kind)\n    ev_due = push(ev_due, due)\n    ev_period = push(ev_period, period)\n    ev_handle = push(ev_handle, handle)\n    ev_alive = push(ev_alive, 1)\n    ev_cb0 = push(ev_cb0, c0)\n    ev_cb1 = push(ev_cb1, c1)\n    return len(ev_kind) - 1\n}\n\nfn after(int ms, fn() cb) -> int { return add(0, time.millis() + ms, 0, 0, cb, noop1) }\nfn every(int ms, fn() cb) -> int { return add(1, time.millis() + ms, ms, 0, cb, noop1) }\nfn on_accept(int servidor, fn(int) cb) -> int { return add(2, 0, 0, servidor, noop, cb) }\nfn on_readable(int conexion, fn(int) cb) -> int { return add(3, 0, 0, conexion, noop, cb) }\n\nfn cancel(int id) {\n    if id >= 0 && id < len(ev_alive) { ev_alive[id] = 0 }\n}\n\nfn stop() { ev_stop = true }\n\nfn pending() -> int {\n    var n = 0\n    for i in 0..len(ev_alive) { if ev_alive[i] == 1 { n += 1 } }\n    return n\n}\n\nfn run() {\n    ev_stop = false\n    while !ev_stop {\n        let n = len(ev_alive)\n        if pending() == 0 { break }\n        let now = time.millis()\n        var fired = false\n        var watchers = false\n        var next = now + 1000\n        for i in 0..n {\n            if ev_alive[i] == 0 { continue }\n            let k = ev_kind[i]\n            if k <= 1 {\n                if ev_due[i] <= now {\n                    fired = true\n                    if k == 0 { ev_alive[i] = 0 } else { ev_due[i] = now + ev_period[i] }\n                    let f = ev_cb0[i]\n                    f()\n                } else if ev_due[i] < next {\n                    next = ev_due[i]\n                }\n            } else {\n                watchers = true\n                if net.ready(ev_handle[i], 0) {\n                    fired = true\n                    let f = ev_cb1[i]\n                    if k == 2 { f(net.accept(ev_handle[i])) } else { f(ev_handle[i]) }\n                }\n            }\n            if ev_stop { break }\n        }\n        if !fired && !ev_stop {\n            var w = next - time.millis()\n            if watchers && w > 2 { w = 2 }\n            if w > 0 { time.sleep(float(w) / 1000.0) }\n        }\n    }\n}\n", "wifi": "\n\n\n\n\n\n\n\n\nimport os\nimport fs\n\nstruct Red {\n    string ssid\n    int signal        // 0..100\n    string security   // \"WPA2-Personal\", \"Open\"... tal como lo da el sistema\n}\n\nfn tail_after_colon(string line) -> string {\n    let i = find(line, \":\")\n    if i < 0 { return \"\" }\n    return trim(substr(line, i + 1, len(line) - i - 1))\n}\n\nfn to_pct(string s) -> int {\n    var n = 0\n    for c in split(s, \"\") {\n        let d = ord(c) - 48\n        if d >= 0 && d <= 9 { n = n * 10 + d }\n    }\n    return n\n}\n\nfn sort_redes([Red] rs) -> [Red] {\n    var [Red] out = rs\n    var i = 1\n    while i < len(out) {\n        var j = i\n        while j > 0 && out[j - 1].signal < out[j].signal {\n            let t = out[j]\n            out[j] = out[j - 1]\n            out[j - 1] = t\n            j = j - 1\n        }\n        i = i + 1\n    }\n    return out\n}\n\n\n\nfn parse_netsh(string text) -> [Red] {\n    var [Red] rs = []\n    var ssid = \"\"\n    var sec = \"\"\n    var sig = 0\n    var pos = -1\n    var tiene = false\n    for raw in split(text, \"\\n\") {\n        let line = trim(raw)\n        if starts_with(line, \"SSID\") {\n            if tiene { rs = push(rs, Red { ssid: ssid, signal: sig, security: sec }) }\n            ssid = tail_after_colon(line)\n            sec = \"\"\n            sig = 0\n            pos = 0\n            tiene = true\n        } else if tiene && !starts_with(line, \"BSSID\") && pos >= 0 && pos < 3 && contains(line, \":\") {\n            if pos == 1 { sec = tail_after_colon(line) }\n            pos = pos + 1\n        } else if tiene && contains(line, \"%\") {\n            let p = to_pct(tail_after_colon(line))\n            if p > sig { sig = p }\n        }\n    }\n    if tiene { rs = push(rs, Red { ssid: ssid, signal: sig, security: sec }) }\n    return rs\n}\n\n\nfn parse_nmcli(string text) -> [Red] {\n    var [Red] rs = []\n    for raw in split(text, \"\\n\") {\n        let line = trim(raw)\n        if line == \"\" { continue }\n        let fixed = replace(line, \"\\\\:\", \"@@C@@\")\n        let parts = split(fixed, \":\")\n        if len(parts) < 3 { continue }\n        let n = len(parts)\n        var sec = parts[n - 1]\n        if sec == \"\" { sec = \"Open\" }\n        var name = \"\"\n        for k in 0..(n - 2) {\n            if k > 0 { name = name + \":\" }\n            name = name + parts[k]\n        }\n        rs = push(rs, Red { ssid: replace(name, \"@@C@@\", \":\"), signal: to_pct(parts[n - 2]), security: sec })\n    }\n    return rs\n}\n\nfn scan() -> [Red] {\n    if os.is_windows() {\n        return sort_redes(parse_netsh(os.output(\"netsh wlan show networks mode=bssid\")))\n    }\n    return sort_redes(parse_nmcli(os.output(\"nmcli -t -f SSID,SIGNAL,SECURITY dev wifi 2>/dev/null\")))\n}\n\n\nfn current() -> string {\n    if os.is_windows() {\n        for raw in split(os.output(\"netsh wlan show interfaces\"), \"\\n\") {\n            let line = trim(raw)\n            if starts_with(line, \"SSID\") { return tail_after_colon(line) }\n        }\n        return \"\"\n    }\n    for raw in split(os.output(\"nmcli -t -f ACTIVE,SSID dev wifi 2>/dev/null\"), \"\\n\") {\n        let line = trim(raw)\n        if starts_with(line, \"yes:\") { return substr(line, 4, len(line) - 4) }\n    }\n    return \"\"\n}\n\nfn xml_esc(string s) -> string {\n    return replace(replace(replace(replace(s, \"&\", \"&amp;\"), \"<\", \"&lt;\"), \">\", \"&gt;\"), \"\\\"\", \"&quot;\")\n}\n\n\nfn connect(string ssid, string clave) -> bool {\n    if os.is_windows() {\n        if clave != \"\" {\n            let ruta = fs.path_join(os.env(\"TEMP\"), \"spork_wifi_perfil.xml\")\n            let n = xml_esc(ssid)\n            fs.write(ruta, \"<?xml version=\\\"1.0\\\"?><WLANProfile xmlns=\\\"http://www.microsoft.com/networking/WLAN/profile/v1\\\"><name>\" + n + \"</name><SSIDConfig><SSID><name>\" + n + \"</name></SSID></SSIDConfig><connectionType>ESS</connectionType><connectionMode>auto</connectionMode><MSM><security><authEncryption><authentication>WPA2PSK</authentication><encryption>AES</encryption><useOneX>false</useOneX></authEncryption><sharedKey><keyType>passPhrase</keyType><protected>false</protected><keyMaterial>\" + xml_esc(clave) + \"</keyMaterial></sharedKey></security></MSM></WLANProfile>\")\n            let r = os.run(\"netsh wlan add profile filename=\\\"\" + ruta + \"\\\"\")\n            fs.remove(ruta)\n            if r != 0 { return false }\n        }\n        return os.run(\"netsh wlan connect name=\\\"\" + ssid + \"\\\"\") == 0\n    }\n    if clave != \"\" { return os.run(\"nmcli dev wifi connect \\\"\" + ssid + \"\\\" password \\\"\" + clave + \"\\\"\") == 0 }\n    return os.run(\"nmcli dev wifi connect \\\"\" + ssid + \"\\\"\") == 0\n}\n\nfn disconnect() -> bool {\n    if os.is_windows() { return os.run(\"netsh wlan disconnect\") == 0 }\n    return os.run(\"nmcli dev disconnect wlan0\") == 0\n}\n", "json": "\n\n\n\n\n\n\n\n\n\n\n\n@native(\"json.parse\") fn parse(string texto) -> json\n@native(\"json.read\") fn read(string ruta) -> json                // lee y analiza un archivo\n@native(\"json.write\") fn write(string ruta, x valor)             // guarda cualquier valor, con sangría\n\n@native(\"json.encode\") fn encode(x valor) -> string             // diccionarios, arrays, structs, números, textos, json...\n@native(\"json.pretty\") fn pretty(x valor) -> string             // igual, con saltos de línea y sangría\n@native(\"json.of\") fn of(x valor) -> json                       // convierte un valor del lenguaje a json\n\n@native(\"json.kind\") fn kind(json j) -> string                  // \"object\" \"array\" \"string\" \"number\" \"bool\" \"null\"\n@native(\"json.len\") fn len(json j) -> int\n@native(\"json.keys\") fn keys(json j) -> [string]                // claves de un object\n@native(\"json.items\") fn items(json j) -> [json]                // elementos de un array o valores de un object\n@native(\"json.has\") fn has(json j, string clave) -> bool\n@native(\"json.get\") fn get(json j, string clave) -> json        // como j[clave], pero devuelve null si falta\n\n@native(\"json.to_str\") fn to_str(json j) -> string              // un string; el resto, su texto JSON\n@native(\"json.to_int\") fn to_int(json j) -> int\n@native(\"json.to_float\") fn to_float(json j) -> float\n@native(\"json.to_bool\") fn to_bool(json j) -> bool\n\n@native(\"json.set\") fn set(json j, string clave, json valor) -> json   // copia con la clave cambiada o añadida\n@native(\"json.push\") fn push(json j, json valor) -> json               // copia con el elemento añadido\n\nfn is_null(json j) -> bool { return kind(j) == \"null\" }\n", "csv": "\n\n\n\n\n\n\n\n\n\n\n\n\n@native(\"fs.read\") fn fs_read(string ruta) -> string\n@native(\"fs.write\") fn fs_write(string ruta, string texto)\n\nfn parse_sep(string texto, string sep) -> [[string]] {\n    var filas: [[string]] = []\n    var fila: [string] = []\n    var campo = \"\"\n    var comillas = false\n    var hay = false\n    var i = 0\n    var n = len(texto)\n    while i < n {\n        var c = texto[i]\n        if comillas {\n            if c == \"\\\"\" {\n                if i + 1 < n && texto[i + 1] == \"\\\"\" {\n                    campo = campo + \"\\\"\"\n                    i = i + 1\n                } else {\n                    comillas = false\n                }\n            } else {\n                campo = campo + c\n            }\n        } else if c == \"\\\"\" {\n            comillas = true\n            hay = true\n        } else if c == sep {\n            fila = push(fila, campo)\n            campo = \"\"\n            hay = true\n        } else if c == \"\\n\" || c == \"\\r\" {\n            if c == \"\\r\" && i + 1 < n && texto[i + 1] == \"\\n\" { i = i + 1 }\n            if hay || len(campo) > 0 {\n                fila = push(fila, campo)\n                filas = push(filas, fila)\n            }\n            fila = []\n            campo = \"\"\n            hay = false\n        } else {\n            campo = campo + c\n            hay = true\n        }\n        i = i + 1\n    }\n    if hay || len(campo) > 0 {\n        fila = push(fila, campo)\n        filas = push(filas, fila)\n    }\n    return filas\n}\n\nfn parse(string texto) -> [[string]] { return parse_sep(texto, \",\") }\n\nfn read_sep(string ruta, string sep) -> [[string]] { return parse_sep(fs_read(ruta), sep) }\nfn read(string ruta) -> [[string]] { return parse_sep(fs_read(ruta), \",\") }\n\nfn quote(string v, string sep) -> string {\n    var raro = false\n    for c in v {\n        if c == sep || c == \"\\\"\" || c == \"\\n\" || c == \"\\r\" { raro = true }\n    }\n    if !raro { return v }\n    return \"\\\"\" + replace(v, \"\\\"\", \"\\\"\\\"\") + \"\\\"\"\n}\n\nfn encode_sep([[string]] filas, string sep) -> string {\n    var out = \"\"\n    for f in filas {\n        var linea = \"\"\n        var k = 0\n        for v in f {\n            if k > 0 { linea = linea + sep }\n            linea = linea + quote(v, sep)\n            k = k + 1\n        }\n        out = out + linea + \"\\n\"\n    }\n    return out\n}\n\nfn encode([[string]] filas) -> string { return encode_sep(filas, \",\") }\n\nfn write_sep(string ruta, [[string]] filas, string sep) { fs_write(ruta, encode_sep(filas, sep)) }\nfn write(string ruta, [[string]] filas) { fs_write(ruta, encode_sep(filas, \",\")) }\n\n\nfn records([[string]] filas) -> [{string: string}] {\n    var out: [{string: string}] = []\n    if len(filas) == 0 { return out }\n    var cab = filas[0]\n    var r = 1\n    while r < len(filas) {\n        var d: {string: string} = {}\n        var j = 0\n        while j < len(cab) {\n            if j < len(filas[r]) { d[cab[j]] = filas[r][j] } else { d[cab[j]] = \"\" }\n            j = j + 1\n        }\n        out = push(out, d)\n        r = r + 1\n    }\n    return out\n}\n", "math": "\n\n\n\n\n\n\n\n\n\nglobal let PI = 3.141592653589793\nglobal let TAU = 6.283185307179586\nglobal let E = 2.718281828459045\n\n@native(\"math.sqrt\") fn sqrt(float x) -> float\n@native(\"math.abs\") fn abs(float x) -> float\n@native(\"math.sin\") fn sin(float x) -> float\n@native(\"math.cos\") fn cos(float x) -> float\n@native(\"math.tan\") fn tan(float x) -> float\n@native(\"math.asin\") fn asin(float x) -> float\n@native(\"math.acos\") fn acos(float x) -> float\n@native(\"math.atan\") fn atan(float x) -> float\n@native(\"math.sinh\") fn sinh(float x) -> float\n@native(\"math.cosh\") fn cosh(float x) -> float\n@native(\"math.tanh\") fn tanh(float x) -> float\n@native(\"math.exp\") fn exp(float x) -> float\n@native(\"math.log\") fn log(float x) -> float        // logaritmo natural\n@native(\"math.log2\") fn log2(float x) -> float\n@native(\"math.log10\") fn log10(float x) -> float\n@native(\"math.floor\") fn floor(float x) -> float\n@native(\"math.ceil\") fn ceil(float x) -> float\n@native(\"math.round\") fn round(float x) -> float    // .5 se aleja de cero\n@native(\"math.trunc\") fn trunc(float x) -> float\n@native(\"math.cbrt\") fn cbrt(float x) -> float\n@native(\"math.pow\") fn pow(float x, float y) -> float\n@native(\"math.atan2\") fn atan2(float y, float x) -> float\n@native(\"math.min\") fn min(float a, float b) -> float\n@native(\"math.max\") fn max(float a, float b) -> float\n@native(\"math.hypot\") fn hypot(float a, float b) -> float\n\n\nfn imin(int a, int b) -> int { if a < b { return a } return b }\nfn imax(int a, int b) -> int { if a > b { return a } return b }\n\nfn ipow(int base, int exp) -> int {\n    var r = 1\n    var b = base\n    var e = exp\n    while e > 0 {\n        if e % 2 == 1 { r = r * b }\n        b = b * b\n        e = e / 2\n    }\n    return r\n}\n\nfn gcd(int a, int b) -> int {\n    var x = abs_i(a)\n    var y = abs_i(b)\n    while y != 0 {\n        var t = x % y\n        x = y\n        y = t\n    }\n    return x\n}\n\nfn abs_i(int a) -> int { if a < 0 { return 0 - a } return a }\n", "stats": "\n\n\n\n\n\n@native(\"err.fail\") fn fail(string msg)\n@native(\"math.sqrt\") fn raiz(float x) -> float\n\nfn sum([float] xs) -> float {\n    var s = 0.0\n    for x in xs { s = s + x }\n    return s\n}\n\nfn mean([float] xs) -> float {\n    if len(xs) == 0 { fail(\"stats.mean: array vacío\") }\n    return sum(xs) / float(len(xs))\n}\n\n\nfn variance([float] xs) -> float {\n    var m = mean(xs)\n    var s = 0.0\n    for x in xs { s = s + (x - m) * (x - m) }\n    return s / float(len(xs))\n}\n\nfn stddev([float] xs) -> float { return raiz(variance(xs)) }\n\nfn smallest([float] xs) -> float {\n    if len(xs) == 0 { fail(\"stats.smallest: array vacío\") }\n    var r = xs[0]\n    for x in xs { if x < r { r = x } }\n    return r\n}\n\nfn largest([float] xs) -> float {\n    if len(xs) == 0 { fail(\"stats.largest: array vacío\") }\n    var r = xs[0]\n    for x in xs { if x > r { r = x } }\n    return r\n}\n\n\nfn sorted([float] xs) -> [float] {\n    var a = xs\n    var n = len(a)\n    var gap = n / 2\n    while gap > 0 {\n        var i = gap\n        while i < n {\n            var t = a[i]\n            var j = i\n            while j >= gap && a[j - gap] > t {\n                a[j] = a[j - gap]\n                j = j - gap\n            }\n            a[j] = t\n            i = i + 1\n        }\n        gap = gap / 2\n    }\n    return a\n}\n\nfn median([float] xs) -> float {\n    var n = len(xs)\n    if n == 0 { fail(\"stats.median: array vacío\") }\n    var a = sorted(xs)\n    if n % 2 == 1 { return a[n / 2] }\n    return (a[n / 2 - 1] + a[n / 2]) / 2.0\n}\n\n\nfn corr([float] xs, [float] ys) -> float {\n    if len(xs) != len(ys) { fail(\"stats.corr: los arrays tienen distinto tamaño\") }\n    var mx = mean(xs)\n    var my = mean(ys)\n    var sxy = 0.0\n    var sxx = 0.0\n    var syy = 0.0\n    for i in 0..len(xs) {\n        var dx = xs[i] - mx\n        var dy = ys[i] - my\n        sxy = sxy + dx * dy\n        sxx = sxx + dx * dx\n        syy = syy + dy * dy\n    }\n    return sxy / raiz(sxx * syy)\n}\n", "mat": "\n\n\n\n\n\n\n\n\n\n\n\n\n@native(\"err.fail\") fn fail(string msg)\n\nfn rows([float] m) -> int { return int(m[0]) }\nfn cols([float] m) -> int { return int(m[1]) }\n\n\nfn at([float] m, int i, int j) -> int { return 2 + i * int(m[1]) + j }\n\nfn get([float] m, int i, int j) -> float {\n    if i < 0 || j < 0 || i >= int(m[0]) || j >= int(m[1]) { fail(\"mat.get: índice fuera de rango\") }\n    return m[2 + i * int(m[1]) + j]\n}\n\n\nfn set([float] m, int i, int j, float v) -> [float] {\n    if i < 0 || j < 0 || i >= int(m[0]) || j >= int(m[1]) { fail(\"mat.set: índice fuera de rango\") }\n    var r = m\n    r[2 + i * int(m[1]) + j] = v\n    return r\n}\n\nfn zeros(int f, int c) -> [float] {\n    if f < 0 || c < 0 { fail(\"mat.zeros: tamaño negativo\") }\n    var [float] r = []\n    r = push(r, float(f))\n    r = push(r, float(c))\n    for k in 0..f * c { r = push(r, 0.0) }\n    return r\n}\n\nfn identity(int n) -> [float] {\n    var r = zeros(n, n)\n    for i in 0..n { r[2 + i * n + i] = 1.0 }\n    return r\n}\n\n\nfn from_flat(int f, int c, [float] datos) -> [float] {\n    if len(datos) != f * c { fail(\"mat.from_flat: faltan o sobran datos\") }\n    var r = zeros(f, c)\n    for k in 0..f * c { r[2 + k] = datos[k] }\n    return r\n}\n\nfn add([float] a, [float] b) -> [float] {\n    if a[0] != b[0] || a[1] != b[1] { fail(\"mat.add: tamaños distintos\") }\n    var r = a\n    for k in 2..len(a) { r[k] = a[k] + b[k] }\n    return r\n}\n\nfn sub([float] a, [float] b) -> [float] {\n    if a[0] != b[0] || a[1] != b[1] { fail(\"mat.sub: tamaños distintos\") }\n    var r = a\n    for k in 2..len(a) { r[k] = a[k] - b[k] }\n    return r\n}\n\nfn scale([float] a, float k) -> [float] {\n    var r = a\n    for i in 2..len(a) { r[i] = a[i] * k }\n    return r\n}\n\nfn transpose([float] a) -> [float] {\n    var f = int(a[0])\n    var c = int(a[1])\n    var r = zeros(c, f)\n    for i in 0..f {\n        for j in 0..c { r[2 + j * f + i] = a[2 + i * c + j] }\n    }\n    return r\n}\n\n\nfn mul([float] a, [float] b) -> [float] {\n    if a[1] != b[0] { fail(\"mat.mul: las columnas de a no coinciden con las filas de b\") }\n    var n = int(a[0])\n    var m = int(a[1])\n    var p = int(b[1])\n    var r = zeros(n, p)\n    for i in 0..n {\n        for k in 0..m {\n            var x = a[2 + i * m + k]\n            for j in 0..p { r[2 + i * p + j] = r[2 + i * p + j] + x * b[2 + k * p + j] }\n        }\n    }\n    return r\n}\n\nfn abs_f(float x) -> float { if x < 0.0 { return 0.0 - x } return x }\n\n\nfn det([float] a) -> float {\n    if a[0] != a[1] { fail(\"mat.det: la matriz no es cuadrada\") }\n    var n = int(a[0])\n    var m = a\n    var d = 1.0\n    for c in 0..n {\n        var p = c\n        for i in c + 1..n { if abs_f(m[2 + i * n + c]) > abs_f(m[2 + p * n + c]) { p = i } }\n        if m[2 + p * n + c] == 0.0 { return 0.0 }\n        if p != c {\n            for j in 0..n {\n                var t = m[2 + c * n + j]\n                m[2 + c * n + j] = m[2 + p * n + j]\n                m[2 + p * n + j] = t\n            }\n            d = 0.0 - d\n        }\n        d = d * m[2 + c * n + c]\n        for i in c + 1..n {\n            var f = m[2 + i * n + c] / m[2 + c * n + c]\n            for j in c..n { m[2 + i * n + j] = m[2 + i * n + j] - f * m[2 + c * n + j] }\n        }\n    }\n    return d\n}\n\n\nfn inv([float] a) -> [float] {\n    if a[0] != a[1] { fail(\"mat.inv: la matriz no es cuadrada\") }\n    var n = int(a[0])\n    var m = a\n    var r = identity(n)\n    for c in 0..n {\n        var p = c\n        for i in c + 1..n { if abs_f(m[2 + i * n + c]) > abs_f(m[2 + p * n + c]) { p = i } }\n        if m[2 + p * n + c] == 0.0 { fail(\"mat.inv: la matriz es singular\") }\n        if p != c {\n            for j in 0..n {\n                var t = m[2 + c * n + j]\n                m[2 + c * n + j] = m[2 + p * n + j]\n                m[2 + p * n + j] = t\n                var u = r[2 + c * n + j]\n                r[2 + c * n + j] = r[2 + p * n + j]\n                r[2 + p * n + j] = u\n            }\n        }\n        var piv = m[2 + c * n + c]\n        for j in 0..n {\n            m[2 + c * n + j] = m[2 + c * n + j] / piv\n            r[2 + c * n + j] = r[2 + c * n + j] / piv\n        }\n        for i in 0..n {\n            if i != c {\n                var f = m[2 + i * n + c]\n                for j in 0..n {\n                    m[2 + i * n + j] = m[2 + i * n + j] - f * m[2 + c * n + j]\n                    r[2 + i * n + j] = r[2 + i * n + j] - f * r[2 + c * n + j]\n                }\n            }\n        }\n    }\n    return r\n}\n\n\nfn solve([float] a, [float] b) -> [float] {\n    var n = int(a[0])\n    if len(b) != n { fail(\"mat.solve: el vector no tiene una entrada por fila\") }\n    var ai = inv(a)\n    var [float] x = []\n    for i in 0..n {\n        var s = 0.0\n        for j in 0..n { s = s + ai[2 + i * n + j] * b[j] }\n        x = push(x, s)\n    }\n    return x\n}\n", "complex": "\n\n\n\n\n\n\n\n\nimport math\n\n@native(\"err.fail\") fn fail(string msg)\n\nstruct Complex {\n    float re\n    float im\n}\n\nfn make(float re, float im) -> Complex { return Complex { re: re, im: im } }\nfn from_polar(float r, float ang) -> Complex { return Complex { re: r * math.cos(ang), im: r * math.sin(ang) } }\n\nfn add(Complex a, Complex b) -> Complex { return Complex { re: a.re + b.re, im: a.im + b.im } }\nfn sub(Complex a, Complex b) -> Complex { return Complex { re: a.re - b.re, im: a.im - b.im } }\nfn mul(Complex a, Complex b) -> Complex { return Complex { re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re } }\nfn scale(Complex a, float k) -> Complex { return Complex { re: a.re * k, im: a.im * k } }\nfn conj(Complex a) -> Complex { return Complex { re: a.re, im: 0.0 - a.im } }\n\nfn div(Complex a, Complex b) -> Complex {\n    var d = b.re * b.re + b.im * b.im\n    if d == 0.0 { fail(\"complex.div: división por cero\") }\n    return Complex { re: (a.re * b.re + a.im * b.im) / d, im: (a.im * b.re - a.re * b.im) / d }\n}\n\n\nfn magnitude(Complex a) -> float { return math.hypot(a.re, a.im) }\nfn arg(Complex a) -> float { return math.atan2(a.im, a.re) }\n\nfn exp(Complex a) -> Complex {\n    var m = math.exp(a.re)\n    return Complex { re: m * math.cos(a.im), im: m * math.sin(a.im) }\n}\n\n\nfn root(Complex a) -> Complex {\n    var m = magnitude(a)\n    var re = math.sqrt((m + a.re) / 2.0)\n    var im = math.sqrt((m - a.re) / 2.0)\n    if a.im < 0.0 { im = 0.0 - im }\n    return Complex { re: re, im: im }\n}\n\n\nfn powi(Complex a, int n) -> Complex {\n    var r = Complex { re: 1.0, im: 0.0 }\n    var b = a\n    var e = n\n    if e < 0 { e = 0 - e }\n    while e > 0 {\n        if e % 2 == 1 { r = mul(r, b) }\n        b = mul(b, b)\n        e = e / 2\n    }\n    if n < 0 { return div(Complex { re: 1.0, im: 0.0 }, r) }\n    return r\n}\n\nfn show(Complex a) -> string {\n    if a.im < 0.0 { return str(a.re) + \" - \" + str(0.0 - a.im) + \"i\" }\n    return str(a.re) + \" + \" + str(a.im) + \"i\"\n}\n", "calc": "\n\n\n\n\n\n\n\n\n@native(\"err.fail\") fn fail(string msg)\n\n\nfn linspace(float a, float b, int n) -> [float] {\n    if n < 2 { fail(\"calc.linspace: hacen falta al menos 2 puntos\") }\n    var [float] r = []\n    var h = (b - a) / float(n - 1)\n    for i in 0..n { r = push(r, a + h * float(i)) }\n    return r\n}\n\nfn cumsum([float] xs) -> [float] {\n    var [float] r = []\n    var s = 0.0\n    for x in xs { s = s + x  r = push(r, s) }\n    return r\n}\n\n\nfn trapz([float] ys, float h) -> float {\n    var n = len(ys)\n    if n < 2 { fail(\"calc.trapz: hacen falta al menos 2 muestras\") }\n    var s = (ys[0] + ys[n - 1]) / 2.0\n    for i in 1..n - 1 { s = s + ys[i] }\n    return s * h\n}\n\n\nfn simpson([float] ys, float h) -> float {\n    var n = len(ys)\n    if n < 3 || n % 2 == 0 { fail(\"calc.simpson: hace falta un número impar de muestras (3 o más)\") }\n    var s = ys[0] + ys[n - 1]\n    for i in 1..n - 1 {\n        if i % 2 == 1 { s = s + 4.0 * ys[i] } else { s = s + 2.0 * ys[i] }\n    }\n    return s * h / 3.0\n}\n\n\nfn derivative([float] ys, float h) -> [float] {\n    var n = len(ys)\n    if n < 2 { fail(\"calc.derivative: hacen falta al menos 2 muestras\") }\n    var [float] r = []\n    r = push(r, (ys[1] - ys[0]) / h)\n    for i in 1..n - 1 { r = push(r, (ys[i + 1] - ys[i - 1]) / (2.0 * h)) }\n    r = push(r, (ys[n - 1] - ys[n - 2]) / h)\n    return r\n}\n\n\nfn interp([float] xs, [float] ys, float x) -> float {\n    var n = len(xs)\n    if n != len(ys) || n < 2 { fail(\"calc.interp: xs e ys deben tener el mismo tamaño (2 o más)\") }\n    if x <= xs[0] { return ys[0] }\n    if x >= xs[n - 1] { return ys[n - 1] }\n    var i = 1\n    while xs[i] < x { i = i + 1 }\n    var t = (x - xs[i - 1]) / (xs[i] - xs[i - 1])\n    return ys[i - 1] + t * (ys[i] - ys[i - 1])\n}\n\n\nfn poly_eval([float] c, float x) -> float {\n    var r = 0.0\n    var i = len(c) - 1\n    while i >= 0 {\n        r = r * x + c[i]\n        i = i - 1\n    }\n    return r\n}\n\nfn poly_deriv([float] c) -> [float] {\n    var [float] r = []\n    for i in 1..len(c) { r = push(r, c[i] * float(i)) }\n    if len(r) == 0 { r = push(r, 0.0) }\n    return r\n}\n\n\nfn poly_integ([float] c, float k) -> [float] {\n    var [float] r = []\n    r = push(r, k)\n    for i in 0..len(c) { r = push(r, c[i] / float(i + 1)) }\n    return r\n}\n\n\nfn newton_poly([float] c, float x0) -> float {\n    var d = poly_deriv(c)\n    var x = x0\n    for it in 0..100 {\n        var f = poly_eval(c, x)\n        var df = poly_eval(d, x)\n        if df == 0.0 { fail(\"calc.newton_poly: derivada cero, prueba otro punto de partida\") }\n        var nx = x - f / df\n        var diff = nx - x\n        if diff < 0.0 { diff = 0.0 - diff }\n        x = nx\n        if diff < 0.000000000001 { return x }\n    }\n    fail(\"calc.newton_poly: no converge\")\n    return x\n}\n\n\nfn bisect_poly([float] c, float a, float b) -> float {\n    var lo = a\n    var hi = b\n    var flo = poly_eval(c, lo)\n    var fhi = poly_eval(c, hi)\n    if flo * fhi > 0.0 { fail(\"calc.bisect_poly: f(a) y f(b) tienen el mismo signo\") }\n    for it in 0..200 {\n        var mid = (lo + hi) / 2.0\n        var fm = poly_eval(c, mid)\n        if fm == 0.0 { return mid }\n        if flo * fm < 0.0 { hi = mid } else { lo = mid  flo = fm }\n    }\n    return (lo + hi) / 2.0\n}\n\n\n\n\n\n\n\n\nfn sample(fn(float) -> float f, float a, float b, int n) -> [float] {\n    var xs = linspace(a, b, n)\n    var [float] r = []\n    for x in xs { r = push(r, f(x)) }\n    return r\n}\n\n\nfn integrate(fn(float) -> float f, float a, float b, int n) -> float {\n    if n < 2 || n % 2 == 1 { fail(\"calc.integrate: n debe ser par y al menos 2\") }\n    var h = (b - a) / float(n)\n    var s = f(a) + f(b)\n    for i in 1..n {\n        if i % 2 == 1 { s = s + 4.0 * f(a + h * float(i)) } else { s = s + 2.0 * f(a + h * float(i)) }\n    }\n    return s * h / 3.0\n}\n\n\nfn slope(fn(float) -> float f, float x) -> float {\n    var h = 0.00001\n    return (f(x + h) - f(x - h)) / (2.0 * h)\n}\n\n\nfn root_bisect(fn(float) -> float f, float a, float b) -> float {\n    var lo = a\n    var hi = b\n    var flo = f(lo)\n    if flo * f(hi) > 0.0 { fail(\"calc.root_bisect: f(a) y f(b) tienen el mismo signo\") }\n    for it in 0..200 {\n        var mid = (lo + hi) / 2.0\n        var fm = f(mid)\n        if fm == 0.0 { return mid }\n        if flo * fm < 0.0 { hi = mid } else { lo = mid  flo = fm }\n    }\n    return (lo + hi) / 2.0\n}\n\n\nfn root_newton(fn(float) -> float f, float x0) -> float {\n    var x = x0\n    for it in 0..100 {\n        var d = slope(f, x)\n        if d == 0.0 { fail(\"calc.root_newton: derivada cero, prueba otro punto de partida\") }\n        var nx = x - f(x) / d\n        var diff = nx - x\n        if diff < 0.0 { diff = 0.0 - diff }\n        x = nx\n        if diff < 0.0000000001 { return x }\n    }\n    fail(\"calc.root_newton: no converge\")\n    return x\n}\n\n\nfn minimize(fn(float) -> float f, float a, float b) -> float {\n    var g = 0.6180339887498949\n    var lo = a\n    var hi = b\n    var c = hi - g * (hi - lo)\n    var d = lo + g * (hi - lo)\n    for it in 0..200 {\n        if f(c) < f(d) { hi = d } else { lo = c }\n        c = hi - g * (hi - lo)\n        d = lo + g * (hi - lo)\n    }\n    return (lo + hi) / 2.0\n}\n"};
module.exports = { NATIVES, LIB };

};
defs["./emit"] = function (module, exports, require) {
'use strict';
// Port de src/emit_ts.rs: emisor de JavaScript / TypeScript / HTML
const A = require('./ast');
const { TInt, TFloat, TStr, TBool, TVoid, tArr, tStruct, tFunc } = A;
const { forExprs } = require('./hof');
const { NATIVES } = require('./data');
const { at } = require('./modules');
const { alwaysReturns } = require('./checker');
const { RUNTIME, UI_RUNTIME } = require('./runtime_data');

const GUI_BUILTINS = ['window', 'draw_clear', 'draw_text', 'draw_text_size', 'draw_circle', 'draw_rect', 'draw_line', 'draw_image', 'draw_image_size', 'draw_sprite', 'draw_sprite_ex', 'play_tone',
  'ui_button', 'ui_textbox', 'ui_textarea', 'ui_label', 'ui_checkbox', 'ui_select', 'ui_slider', 'ui_box', 'ui_end', 'ui_set_text',
  'ui_get_text', 'ui_set', 'ui_clicked', 'ui_checked', 'ui_value', 'ui_theme', 'key_down', 'mouse_x', 'mouse_y', 'play_sound', 'play_sound_loop',
  'play_sound_loop_volume', 'stop_sound',
  'draw_text_center', 'ui_font', 'draw_stack', 'draw_stack_text', 'draw_stack_image', 'draw_stack_space', 'draw_stack_ui', 'draw_stack_end'];

const UI_CSS = 'html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;font-family:system-ui,sans-serif}' +
  ':root{--bg:#121212;--fg:#eee;--sf:#1e1e1e;--pr:#6750A4}[data-theme=light]{--bg:#fafafa;--fg:#222;--sf:#fff;--pr:#6750A4}' +
  'body{background:var(--bg);color:var(--fg)}#spork-console{margin:0;padding:12px;font:14px/1.45 ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-word;height:100%;box-sizing:border-box;overflow:auto;background:#101418;color:#e6e6e6}' +
  '#spk-canvas{touch-action:none;position:absolute;left:0;top:0;z-index:1;display:block}#spk-ui-layer{position:absolute;left:0;top:0;width:100%;height:100%;z-index:10;pointer-events:none}' +
  '.spk-ctrl{position:absolute;pointer-events:auto;box-sizing:border-box}.spk-btn{background:var(--pr);color:#fff;border:0;border-radius:99px;font-weight:600;cursor:pointer;padding:6px 16px;font-size:14px}' +
  '.spk-input{background:var(--sf);color:var(--fg);border:1px solid #888;border-radius:8px;padding:6px 12px;font:inherit;font-size:14px;outline:none}.spk-label{color:var(--fg);font-weight:500;font-size:14px;display:flex;align-items:center;user-select:none}' +
  'select{background:var(--sf);color:var(--fg);border:1px solid #888;border-radius:8px;padding:6px}';

// como str::lines() de Rust (sin vacío final)
const lines = s => { const a = s.split('\n'); if (a.length && a[a.length - 1] === '') a.pop(); return a.map(l => l.endsWith('\r') ? l.slice(0, -1) : l); };

function minjs(src) {
  let out = '', inTpl = false;
  for (const l of lines(src)) {
    const was = inTpl;
    let n = 0, esc = false;
    for (const c of l) { if (esc) { esc = false; continue; } if (c === '\\') esc = true; else if (c === '`') n++; }
    if (n % 2 === 1) inTpl = !inTpl;
    if (was) { out += l + '\n'; continue; }
    const t = l.trim();
    if (t === '' || t.startsWith('//')) continue;
    out += t + '\n';
  }
  return out;
}

function webAssets(page) {
  const min = page.includes('const sb_p0=');
  const f = t => min ? minjs(t) : t;
  const v = [['js/sb_runtime.js', f(RUNTIME)], ['css/sb_ui.css', UI_CSS]];
  if (page.includes('assets/js/sb_ui.js')) v.push(['js/sb_ui.js', f(UI_RUNTIME)]);
  return v;
}

// solo en `html` y asíncronas: el programa las espera
const HTML_ASYNC = ['time.sleep', 'net.get', 'net.download'];

const TS_NATIVES = new Set(['err.fail',
  'json.parse', 'json.encode', 'json.pretty', 'json.of', 'json.kind', 'json.len', 'json.keys', 'json.items', 'json.has',
  'json.get', 'json.to_str', 'json.to_int', 'json.to_float', 'json.to_bool', 'json.set', 'json.push', 'xml.parse',
  'math.sqrt', 'math.abs', 'math.sin', 'math.cos', 'math.tan', 'math.asin', 'math.acos', 'math.atan', 'math.sinh', 'math.cosh',
  'math.tanh', 'math.exp', 'math.log', 'math.log2', 'math.log10', 'math.floor', 'math.ceil', 'math.round', 'math.trunc',
  'math.cbrt', 'math.pow', 'math.atan2', 'math.min', 'math.max', 'math.hypot',
  'text.pad_left', 'text.pad_right', 'text.center', 'text.trim_left', 'text.trim_right', 'text.reverse', 'text.count',
  'text.index_of', 'text.last_index_of', 'text.lines', 'text.words', 'text.capitalize', 'text.title', 'text.is_int',
  'text.is_float', 'text.is_blank', 'text.is_alpha', 'text.is_digit', 'text.left', 'text.right', 'text.strip_prefix',
  'text.strip_suffix', 'text.replace_first', 'text.fixed', 'text.hex', 'text.bin', 'text.from_hex', 'text.from_bin', 'text.format',
  'text.base64', 'text.from_base64', 'net.encode',
  'os.platform', 'os.cwd', 'os.env', 'os.has_env', 'os.set_env', 'os.exit', 'os.args', 'os.chdir', 'os.run', 'os.output',
  'time.millis', 'time.now', 'time.clock', 'time.sleep', 'time.local', 'time.utc', 'time.format', 'time.format_utc', 'time.make', 'time.make_utc',
  're.is_match', 're.pos', 're.find', 're.groups', 're.find_all', 're.replace', 're.replace_first', 're.split', 're.escape',
  'fs.read', 'fs.write', 'fs.append', 'fs.exists', 'fs.is_dir', 'fs.size', 'fs.remove', 'fs.mkdir', 'fs.lines', 'fs.list']);

const RESERVED = new Set(['arguments', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else',
  'enum', 'eval', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'implements', 'import', 'in', 'instanceof',
  'interface', 'let', 'new', 'null', 'package', 'private', 'protected', 'public', 'return', 'static', 'super', 'switch', 'this',
  'throw', 'true', 'try', 'typeof', 'undefined', 'var', 'void', 'while', 'with', 'yield', 'constructor', 'Map', 'Array', 'String',
  'Number', 'Object', 'Math', 'Date', 'Error', 'Symbol', 'BigInt', 'Boolean', 'Buffer', 'process', 'require', 'window', 'document']);

const ALNUM = /^[\p{Alphabetic}\p{N}]$/u;
function id(n) {
  if (n === 'main') return 'sb_main';
  let s = '';
  for (const c of n) {
    if (c === '.') s += '__';
    else if (c === '$') s += '_';
    else if (ALNUM.test(c) || c === '_') s += c;
    else s += '_';
  }
  return RESERVED.has(s) ? s + '_' : s;
}

function litStr(s) {
  let o = '"';
  for (const c of s) {
    const cp = c.codePointAt(0);
    if (c === '\\') o += '\\\\'; else if (c === '"') o += '\\"';
    else if (c === '\n') o += '\\n'; else if (c === '\r') o += '\\r'; else if (c === '\t') o += '\\t';
    else if (cp === 0x2028) o += '\\u2028'; else if (cp === 0x2029) o += '\\u2029';
    else if (cp < 0x20) o += '\\u' + cp.toString(16).padStart(4, '0');
    else o += c;
  }
  return o + '"';
}

// como `{:?}` de f64 en Rust
function fdebug(f) {
  if (Number.isNaN(f)) return 'NaN';
  const a = Math.abs(f);
  if (f === 0 || (a >= 1e-4 && a < 1e16)) { const s = String(f); return s.includes('.') ? s : s + '.0'; }
  return f.toExponential().replace('e+', 'e');
}

const isPlace = e => e.k === 'Var' || e.k === 'Field' || e.k === 'Index';
const scalar = t => !!t && ['Int', 'Float', 'Bool', 'Str', 'Void', 'Func'].includes(t.k);

function hasCall(e) {
  switch (e.k) {
    case 'Call': case 'Bind': return true;
    case 'Un': case 'Field': return hasCall(e.e);
    case 'Bin': return hasCall(e.l) || hasCall(e.r);
    case 'Index': return hasCall(e.e) || hasCall(e.i);
    case 'Arr': return e.a.some(hasCall);
    case 'Lit': return e.fields.some(([, x]) => hasCall(x));
    case 'Dict': return e.pairs.some(([k, v]) => hasCall(k) || hasCall(v));
  }
  return false;
}

const idents = t => t.split(/[^A-Za-z0-9_$]/).filter(w => w !== '');

function shake(rt, roots) {
  const items = [];
  for (const l of lines(rt)) {
    if (items.length && (l.startsWith(' ') || l.startsWith('}') || l.startsWith(')') || l.startsWith(']') || l === '')) items[items.length - 1] += '\n' + l;
    else items.push(l);
  }
  const defs = [];
  for (const it of items) {
    const first = it.split('\n')[0];
    const d = [];
    for (const kw of ['function ', 'const ', 'let ', 'class ']) {
      if (first.startsWith(kw)) { const w = idents(first.slice(kw.length)); if (w.length) d.push(w[0]); }
    }
    if (first.startsWith('const ') || first.startsWith('let ')) {
      let from = 0;
      for (;;) {
        const i = it.indexOf(', ', from);
        if (i < 0) break;
        from = i + 1;
        const rest = it.slice(i + 2);
        const m = /^[A-Za-z0-9_$]*/.exec(rest)[0];
        const after = rest.slice(m.length).trimStart();
        if (m && after.startsWith('=') && !after.startsWith('=>')) d.push(m);
      }
    }
    defs.push(d);
  }
  const keep = items.map(() => false);
  const want = new Set(), work = [];
  const add = w => { if (!want.has(w)) { want.add(w); work.push(w); } };
  for (const r of roots) for (const w of idents(r)) add(w);
  defs.forEach((d, i) => {
    if (d.length === 0 && !items[i].startsWith('//') && items[i].trim() !== '') { keep[i] = true; for (const w of idents(items[i])) add(w); }
  });
  while (work.length) {
    const w = work.pop();
    defs.forEach((d, i) => {
      if (!keep[i] && d.includes(w)) { keep[i] = true; for (const t of idents(items[i])) add(t); }
    });
  }
  let out = '';
  items.forEach((it, i) => { if (keep[i]) out += it.trimEnd() + '\n'; });
  return out;
}

class Em {
  constructor(p, kind, min) {
    this.structs = new Map(p.structs.map(s => [s.name, s]));
    this.funcs = new Map(p.funcs.map(f => [f.name, f]));
    this.globals = new Map();
    this.out = ''; this.ind = 0; this.errs = []; this.scopes = []; this.params = new Set(); this.uid = 0;
    this.linenames = new Map(); this.skipLine = 0; this.noline = false;
    this.types = kind === 'Ts'; this.topAsync = false;
    this.html = kind === 'Html' || kind === 'HtmlAssets' || kind === 'Spk3d';
    this.asyncFns = new Set(); this.asyncVals = false;
  }
  usesUi(p) {
    let found = false;
    const f = e => { if (e.k === 'Call' && (GUI_BUILTINS.includes(e.n) || e.n === 'wait')) found = true; };
    forExprs(p.stmts, f);
    for (const fd of p.funcs) forExprs(fd.body, f);
    return found && this.html;
  }
  isAsyncCall(n) {
    return (this.html && (n === 'wait' || HTML_ASYNC.includes(n))) || this.asyncFns.has(n) || ['spk3d.decir', 'spk3d.decir_a', 'spk3d.elegir', 'spk3d.esperar', 'spk3d.batalla'].includes(n);
  }
  analyzeAsync(p) {
    if (!this.html) return;
    for (;;) {
      let changed = false;
      let vals = false;
      const f = e => { if ((e.k === 'Var' || e.k === 'Bind') && this.asyncFns.has(e.n)) vals = true; };
      forExprs(p.stmts, f);
      for (const fd of p.funcs) forExprs(fd.body, f);
      this.asyncVals = vals;
      for (const fd of p.funcs) {
        if (this.asyncFns.has(fd.name)) continue;
        if (this.bodyAsync(fd.body)) { this.asyncFns.add(fd.name); changed = true; }
      }
      if (!changed) break;
    }
    this.topAsync = this.bodyAsync(p.stmts);
  }
  bodyAsync(body) {
    let found = false;
    const PLAIN = ['print', 'len', 'int', 'float', 'str', 'sqrt', 'abs', 'random', 'input', 'substr', 'upper', 'lower', 'trim', 'find', 'contains', 'starts_with', 'ends_with', 'replace', 'split', 'join', 'repeat', 'chr', 'ord', 'has', 'keys', 'values', 'remove', 'get', 'push'];
    forExprs(body, e => {
      if (e.k !== 'Call') return;
      const n = e.n;
      const indirect = !this.funcs.has(n) && !Object.prototype.hasOwnProperty.call(NATIVES, n) && !GUI_BUILTINS.includes(n) && n !== 'wait' && !PLAIN.includes(n);
      if (this.isAsyncCall(n) || (indirect && this.asyncVals)) found = true;
    });
    return found;
  }
  line(s) { this.out += '  '.repeat(this.ind) + s + '\n'; }
  ty(t) {
    switch (t.k) {
      case 'Int': return 'bigint'; case 'Float': return 'number'; case 'Str': return 'string'; case 'Bool': return 'boolean';
      case 'Void': return 'void'; case 'Any': case 'Err': case 'Json': return 'any';
      case 'Arr': return `Array<${this.ty(t.t)}>`;
      case 'Dict': return `Map<${this.ty(t.key)}, ${this.ty(t.val)}>`;
      case 'Struct': return id(t.name);
      case 'Func': return `(${t.ps.map((x, i) => `p${i}: ${this.ty(x)}`).join(', ')}) => ${this.ty(t.ret)}`;
    }
  }
  ann(t) { return this.types ? `: ${this.ty(t)}` : ''; }
  defaultOf(t) {
    switch (t.k) {
      case 'Int': return '0n'; case 'Float': return '0'; case 'Str': return '""'; case 'Bool': return 'false';
      case 'Arr': return '[]'; case 'Dict': return 'new Map()';
      default: return this.types ? 'undefined as any' : 'undefined';
    }
  }
  strukt(s) {
    const n = id(s.name);
    this.line(`class ${n} {`);
    this.ind++;
    if (this.types) for (const [f, t] of s.fields) this.line(`${id(f)}: ${this.ty(t)};`);
    this.line(`constructor(${s.fields.map(([f, t]) => `${id(f)}${this.ann(t)}`).join(', ')}) {`);
    for (const [f] of s.fields) this.line(`  this.${id(f)} = ${id(f)};`);
    this.line('}');
    const show = s.fields.map(([f]) => `"${f}: " + sb_show(this.${id(f)})`);
    const body = show.length === 0 ? '""' : show.join(' + ", " + ');
    this.line(`sbShow() { return "${s.name} { " + ${body} + " }"; }`);
    this.line(`sbFields() { return [${s.fields.map(([f]) => `["${f}", this.${id(f)}]`).join(', ')}]; }`);
    this.line(`sbCopy() { return new ${n}(${s.fields.map(([f]) => `sb_cp(this.${id(f)})`).join(', ')}); }`);
    this.ind--;
    this.line('}');
  }
  func(f) {
    const ps = f.params.map(([n, t]) => `${id(n)}${this.ann(t)}`);
    const ret = (f.ret.k === 'Void' || !this.types) ? '' : `: ${this.ty(f.ret)}`;
    const name = id(f.name);
    const implName = f.memo ? `${name}__impl` : name;
    if (f.memo) {
      const args = f.params.map(([n]) => id(n));
      this.line(`const ${name}__memo = new Map();`);
      const asy = this.asyncFns.has(f.name) ? 'async ' : '';
      this.line(`${asy}function ${name}(${ps.join(', ')})${ret} {`);
      this.line(`  const sb_k = [${args.join(', ')}].join(','); if (${name}__memo.has(sb_k)) return ${name}__memo.get(sb_k);`);
      this.line(`  const r = ${asy ? 'await ' : ''}${implName}(${args.join(', ')}); ${name}__memo.set(sb_k, r); return r;`);
      this.line('}');
    }
    const asy = this.asyncFns.has(f.name) ? 'async ' : '';
    this.line(`${asy}function ${implName}(${ps.join(', ')})${ret} {`);
    this.ind++;
    const sc = new Map();
    this.params.clear();
    for (const [n, t] of f.params) { sc.set(n, t); this.params.add(n); }
    this.scopes.push(sc);
    this.stmts(f.body);
    this.scopes.pop();
    if (f.ret.k !== 'Void' && !alwaysReturns(f.body)) this.line('throw new SbError("la función no devuelve ningún valor");');
    this.params.clear();
    this.ind--;
    this.line('}');
  }
  lookup(n) { for (let i = this.scopes.length - 1; i >= 0; i--) if (this.scopes[i].has(n)) return this.scopes[i].get(n); return undefined; }
  declare(n, t) { const s = this.scopes[this.scopes.length - 1]; if (s) s.set(n, t); }
  // tipo aproximado: null = desconocido
  infer(e) {
    switch (e.k) {
      case 'Int': return TInt; case 'Float': return TFloat; case 'Str': return TStr; case 'Bool': return TBool;
      case 'Var': {
        const t = this.lookup(e.n);
        if (t !== undefined) return t;
        if (this.globals.has(e.n)) return this.globals.get(e.n);
        const f = this.funcs.get(e.n);
        return f ? tFunc(f.params.map(p => p[1]), f.ret) : null;
      }
      case 'Arr': { if (!e.a.length) return null; const t = this.infer(e.a[0]); return t ? tArr(t) : null; }
      case 'Un': return e.op === '!' ? TBool : this.infer(e.e);
      case 'Bin': return ['<', '>', '<=', '>=', '==', '!=', '&&', '||'].includes(e.op) ? TBool : this.infer(e.l);
      case 'Call': {
        const f = this.funcs.get(e.n);
        if (f) return f.ret;
        switch (e.n) {
          case 'len': case 'int': case 'find': case 'ord': case 'random': return TInt;
          case 'str': case 'substr': case 'upper': case 'lower': case 'trim': case 'replace': case 'join': case 'repeat': case 'chr': return TStr;
          case 'float': case 'sqrt': return TFloat;
          case 'contains': case 'starts_with': case 'ends_with': case 'has': return TBool;
        }
        return null;
      }
      case 'Field': {
        const t = this.infer(e.e);
        if (t && t.k === 'Struct') { const d = this.structs.get(t.name); const x = d && d.fields.find(y => y[0] === e.f); return x ? x[1] : null; }
        return null;
      }
      case 'Index': {
        const t = this.infer(e.e);
        if (t) { if (t.k === 'Arr') return t.t; if (t.k === 'Dict') return t.val; if (t.k === 'Str') return TStr; }
        return null;
      }
    }
    return null;
  }
  owned(e) {
    const s = this.ex(e);
    return (isPlace(e) && !scalar(this.infer(e))) ? `sb_cp(${s})` : s;
  }
  ex(e) {
    switch (e.k) {
      case 'Int': return e.v < 0n ? `(${e.v}n)` : `${e.v}n`;
      case 'Float': {
        const f = e.v;
        if (Number.isNaN(f)) return 'NaN';
        if (!Number.isFinite(f)) return f > 0 ? 'Infinity' : '(-Infinity)';
        if (f < 0 || Object.is(f, -0)) return `(${fdebug(f)})`;
        return fdebug(f);
      }
      case 'Str': return litStr(e.v);
      case 'Bool': return String(e.v);
      case 'Var': return id(e.n);
      case 'Un': { const a = this.ex(e.e); return e.op === '-' ? `sb_neg(${a})` : `(!${a})`; }
      case 'Bin': {
        const x = this.ex(e.l), y = this.ex(e.r);
        const fn = { '+': 'sb_add', '-': 'sb_sub', '*': 'sb_mul', '/': 'sb_div', '%': 'sb_rem', '==': 'sb_eq', '!=': 'sb_ne' }[e.op];
        return fn ? `${fn}(${x}, ${y})` : `(${x} ${e.op} ${y})`;
      }
      case 'Call': return this.call(e.n, e.a);
      case 'Field': return `${this.ex(e.e)}.${id(e.f)}`;
      case 'Index': return `sb_idx(${this.ex(e.e)}, ${this.ex(e.i)})`;
      case 'Arr': return `[${e.a.map(x => this.owned(x)).join(', ')}]`;
      case 'Dict': return `sb_dict(${e.pairs.map(([k, x]) => { const a = this.owned(k), b = this.owned(x); return `[${a}, ${b}]`; }).join(', ')})`;
      case 'Lit': {
        const d = this.structs.get(e.n);
        const order = d ? d.fields.map(x => x[0]) : e.fields.map(x => x[0]);
        const v = [];
        for (const f of order) { const x = e.fields.find(y => y[0] === f); v.push(x ? this.owned(x[1]) : 'undefined'); }
        return `new ${id(e.n)}(${v.join(', ')})`;
      }
      case 'Bind': {
        const f = this.funcs.get(e.n);
        if (!f) { this.errs.push(`línea ${e.line}: lambda '${e.n}' no encontrada`); return 'null'; }
        const u = ++this.uid;
        const cn = [], cv = [];
        e.a.forEach((c, i) => { cn.push(`c${u}_${i}`); cv.push(this.owned(c)); });
        const rest = f.params.slice(e.a.length);
        const decl = rest.map(([p, t]) => `${id(p)}${this.ann(t)}`);
        const call = [...cn, ...rest.map(([p]) => id(p))];
        const rt = (f.ret.k === 'Void' || !this.types) ? '' : `: ${this.ty(f.ret)}`;
        return `((${cn.join(', ')}) => (${decl.join(', ')})${rt} => ${id(e.n)}(${call.join(', ')}))(${cv.join(', ')})`;
      }
    }
    return 'null';
  }
  args(a) { return a.map(x => this.ex(x)); }
  spk3dCall(n, a) {
    const v = this.args(a).map(x => `sb_js(${x})`);
    const base = n.slice('spk3d.'.length);
    if (base === 'guardar' || base === 'guardar_txt') return `(v[${v[0]}] = ${v[1]})`;
    if (base === 'leer') return `BigInt(v[${v[0]}] || 0)`;
    if (base === 'leer_txt') return `String(v[${v[0]}] ?? "")`;
    const js = { decir_a: 'decir', dar_n: 'dar', quitar_n: 'quitar', aparecer_ex: 'aparecer' }[base] || base;
    let name = '', up = false;
    for (const c of js) { if (c === '_') up = true; else if (up) { name += c.toUpperCase(); up = false; } else name += c; }
    const c = `${name}(${v.join(', ')})`;
    switch (base) {
      case 'decir': case 'decir_a': case 'esperar': case 'batalla': return `(await ${c})`;
      case 'elegir': return `BigInt(await ${c})`;
      case 'cuenta': case 'azar': return `BigInt(${c})`;
      default: return c;
    }
  }
  call(n, a) {
    if (n.startsWith('spk3d.')) return this.spk3dCall(n, a);
    if (this.funcs.has(n)) { const v = this.args(a); const c = `${id(n)}(${v.join(', ')})`; return this.asyncFns.has(n) ? `(await ${c})` : c; }
    if (this.lookup(n) !== undefined || this.globals.has(n)) { const v = this.args(a); const c = `${id(n)}(${v.join(', ')})`; return this.asyncVals ? `(await ${c})` : c; }
    const v = this.args(a);
    if (GUI_BUILTINS.includes(n) || n === 'wait') {
      const c = (this.html || n === 'wait') ? `ui_${n}(${v.join(', ')})` : `sb_unsupported(${litStr(n)})`;
      return (n === 'wait' && this.html) ? `(await ${c})` : c;
    }
    switch (n) {
      case 'print': return `sb_print(${v.join(', ')})`;
      case 'len': case 'int': case 'float': case 'str': case 'sqrt': case 'abs': case 'random': case 'input': case 'substr': case 'upper': case 'lower': case 'trim': case 'find':
      case 'contains': case 'starts_with': case 'ends_with': case 'replace': case 'split': case 'join': case 'repeat': case 'chr': case 'ord':
      case 'has': case 'keys': case 'values': case 'remove': case 'get': return `sb_${n}(${v.join(', ')})`;
      case 'push': { const x = this.owned(a[1]); return `sb_push(${v[0]}, ${x})`; }
    }
    if (Object.prototype.hasOwnProperty.call(NATIVES, n)) {
      if (TS_NATIVES.has(n) || (this.html && HTML_ASYNC.includes(n))) {
        const params = NATIVES[n][0];
        const conv = v.map((x, i) => { const c = params[i]; return (c === 'n' || c === 'f') ? `sb_n(${x})` : x; });
        const c = `nat_${n.replace(/\./g, '_')}(${conv.join(', ')})`;
        return (this.html && HTML_ASYNC.includes(n)) ? `(await ${c})` : c;
      }
      return `sb_unsupported(${litStr(n)})`;
    }
    return `sb_unsupported(${litStr(n)})`;
  }
  assign(target, val) {
    if (target.k === 'Index') { const b = this.ex(target.e), i = this.ex(target.i); this.line(`sb_set(${b}, ${i}, ${val});`); }
    else { const t = this.ex(target); this.line(`${t} = ${val};`); }
  }
  block(b) { this.ind++; this.scopes.push(new Map()); this.stmts(b); this.scopes.pop(); this.ind--; }
  stmts(b) { for (const s of b) this.stmt(s); }
  stmt(s) {
    let ln = null;
    switch (s.k) {
      case 'Let': case 'Assign': ln = s.line; break;
      case 'Expr': ln = s.e.line; break;
      case 'If': case 'While': ln = s.cond.line; break;
      case 'Return': if (s.e) ln = s.line; break;
    }
    const skip = this.skipLine; this.skipLine = 0;
    if (ln !== null && ln > 0 && ln !== skip && !this.noline) {
      if (ln >= 1000000) this.linenames.set(ln, at(ln));
      this.line(`sb_line = ${ln};`);
    }
    switch (s.k) {
      case 'Let': {
        const v = this.owned(s.init);
        if (s.global) { this.line(`${id(s.name)} = ${v};`); return; }
        const t = s.ty ? s.ty : this.infer(s.init);
        const ann = s.ty ? this.ann(s.ty) : '';
        this.line(`${s.mutable ? 'let' : 'const'} ${id(s.name)}${ann} = ${v};`);
        this.declare(s.name, t);
        return;
      }
      case 'Assign': {
        if (s.op === '=') {
          const tg = s.target, val = s.value;
          if (tg.k === 'Var' && val.k === 'Call' && val.a.length && val.a[0].k === 'Var' && val.a[0].n === tg.n && this.lookup(val.n) === undefined && !this.funcs.has(val.n)) {
            if (val.n === 'push' && val.a.length === 2) { const x = this.owned(val.a[1]); this.line(`${id(tg.n)}.push(${x});`); return; }
            if (val.n === 'remove' && val.a.length === 2) { const k = this.ex(val.a[1]); this.line(`${id(tg.n)}.delete(${k});`); return; }
          }
          const v = this.owned(val);
          this.assign(tg, v);
        } else {
          const f = { '+=': 'sb_add', '-=': 'sb_sub', '*=': 'sb_mul', '/=': 'sb_div' }[s.op] || 'sb_rem';
          const cur = this.ex(s.target), v = this.ex(s.value);
          this.assign(s.target, `${f}(${cur}, ${v})`);
        }
        return;
      }
      case 'Expr': {
        const e = s.e;
        if (e.k === 'Call' && e.n === '__native') {
          const a = e.a;
          if (a.length === 2 && a[0].k === 'Str' && a[1].k === 'Str') {
            const t = a[0].v, code = a[1].v;
            if (t === 'js') for (const l of lines(code)) this.line(l);
            else if (t === 'ts' && this.types) for (const l of lines(code)) this.line(l);
            else if (t === 'html' && this.html) this.line(`document.body.insertAdjacentHTML('beforeend', ${litStr(code)});`);
          }
          return;
        }
        this.line(`${this.ex(e)};`);
        return;
      }
      case 'If': {
        const c = this.ex(s.cond);
        this.line(`if (${c}) {`);
        const same = hasCall(s.cond) ? 0 : s.cond.line;
        this.skipLine = same;
        this.block(s.then);
        this.skipLine = 0;
        if (s.els.length === 0) this.line('}');
        else { this.line('} else {'); this.skipLine = same; this.block(s.els); this.skipLine = 0; this.line('}'); }
        return;
      }
      case 'While': { const c = this.ex(s.cond); this.line(`while (${c}) {`); this.block(s.body); this.line('}'); return; }
      case 'Range': {
        const a = this.ex(s.from), b = this.ex(s.to);
        const t = this.types ? ': bigint' : '';
        const end = `sb_e${++this.uid}`;
        this.line(`for (let ${id(s.var)}${t} = ${a}, ${end}${t} = ${b}; ${id(s.var)} < ${end}; ${id(s.var)}++) {`);
        this.ind++;
        this.scopes.push(new Map([[s.var, TInt]]));
        this.stmts(s.body);
        this.scopes.pop();
        this.ind--;
        this.line('}');
        return;
      }
      case 'Each': {
        const it = this.ex(s.iter);
        const t = this.infer(s.iter);
        let et = null;
        if (t) { if (t.k === 'Arr') et = t.t; else if (t.k === 'Dict') et = t.key; else if (t.k === 'Str') et = TStr; }
        this.line(`for (let ${id(s.var)} of sb_iter(${it})) {`);
        this.ind++;
        this.scopes.push(new Map([[s.var, et]]));
        this.stmts(s.body);
        this.scopes.pop();
        this.ind--;
        this.line('}');
        return;
      }
      case 'Try': {
        this.line('try {');
        this.block(s.body);
        this.line('} catch (sb_e) {');
        this.ind++;
        this.line('if (!(sb_e instanceof SbError)) throw sb_e;');
        const sc = new Map();
        if (s.var != null) { this.line(`const ${id(s.var)} = sb_e.message;`); sc.set(s.var, TStr); }
        this.scopes.push(sc);
        this.stmts(s.handler);
        this.scopes.pop();
        this.ind--;
        this.line('}');
        return;
      }
      case 'Return': {
        const e = s.e;
        if (!e) { this.line('return;'); return; }
        let copy = false;
        if (e.k === 'Var') copy = (this.params.has(e.n) || (this.lookup(e.n) === undefined && this.globals.has(e.n))) && !scalar(this.infer(e));
        else if (e.k === 'Field' || e.k === 'Index') copy = !scalar(this.infer(e));
        const v = this.ex(e);
        this.line(copy ? `return sb_cp(${v});` : `return ${v};`);
        return;
      }
      case 'Break': this.line('break;'); return;
      case 'Continue': this.line('continue;'); return;
    }
  }
}

// Quita las líneas `sb_line = N;` del JS y las pasa a un mapa «línea del JS generado -> línea del .sb» (pares [desde, línea]).
// El runtime lo usa solo al fallar: `sb_p0` guarda la posición de la primera línea del programa en la pila.
function lineMap(prog, min) {
  const out = []; const pairs = []; let cur = 0, last = -1;
  for (const l of prog.split('\n')) {
    const m = /^\s*sb_line = (\d+);$/.exec(l);
    if (m) { cur = +m[1]; continue; }
    if (cur !== last && l.trim() !== '') { pairs.push(out.length + 2, cur); last = cur; }
    out.push(l);
  }
  const head = min ? 'const sb_p0=new Error().stack;\nconst sb_map=[' + pairs.join(',') + '];\n' : 'const sb_p0 = new Error().stack;\nconst sb_map = [' + pairs.join(', ') + '];\n';
  return head + out.join('\n');
}

// kind: 'Ts' | 'Js' | 'Html' | 'HtmlAssets' | 'Spk3d'. Devuelve el texto o lanza Error con los errores.
function emit(p, kind, title = '', min = false) {
  const em = new Em(p, kind, min);
  em.analyzeAsync(p);
  const usesUi = em.usesUi(p);
  for (const s of p.stmts) if (s.k === 'Let' && s.global && s.ty) em.globals.set(s.name, s.ty);
  for (const s of p.structs) em.strukt(s);
  for (const s of p.stmts) {
    if (s.k === 'Let' && s.global) {
      if (s.ty) em.line(`let ${id(s.name)}${em.ann(s.ty)} = ${em.defaultOf(s.ty)};`);
      else em.errs.push(`línea ${s.line}: no se puede deducir el tipo de la global '${s.name}'`);
    }
  }
  for (const f of p.funcs) if (!f.name.startsWith('spk3d.')) em.func(f);
  em.line(em.topAsync ? 'async function sb_top() {' : 'function sb_top() {');
  em.ind++;
  em.scopes.push(new Map());
  em.stmts(p.stmts);
  em.scopes.pop();
  em.ind--;
  em.line('}');
  for (const k of [...em.linenames.keys()].sort((a, b) => a - b)) em.line(`sb_lineNames.set(${k}, ${litStr(em.linenames.get(k))});`);
  const aw = b => b ? 'await ' : '';
  const hasMain = em.funcs.has('main');
  const mainAsync = hasMain && em.asyncFns.has('main');
  let run;
  if (em.topAsync || mainAsync) run = `sb_run(async () => { ${aw(em.topAsync)}sb_top();${hasMain ? ` ${aw(mainAsync)}sb_main();` : ''} });`;
  else if (hasMain) run = 'sb_run(() => { sb_top(); sb_main(); });';
  else run = 'sb_run(() => { sb_top(); });';
  if (kind === 'Spk3d') {
    em.line('sb_args = [];');
    em.line(`sb_run(async () => { ${aw(em.topAsync)}sb_top();${hasMain ? ` ${aw(mainAsync)}sb_main();` : ''} });`);
  } else {
    em.line((kind === 'Html' || kind === 'HtmlAssets') ? 'sb_args = [];' : 'sb_args = process.argv.slice(2);');
    em.line(run);
  }
  if (em.errs.length) throw new Error(em.errs.join('\n'));
  let prog = em.out;
  const uiText = (kind === 'Html' && usesUi) ? UI_RUNTIME : '';
  let rt = shake(RUNTIME, [prog, uiText]);
  if (min && kind !== 'Ts') { rt = minjs(rt); prog = minjs(prog); }
  prog = lineMap(prog, min);
  const uiMin = min ? minjs(UI_RUNTIME) : UI_RUNTIME;
  const esc = x => x.replace(/<\/script/g, '<\\/script');
  const esct = t => t.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  switch (kind) {
    case 'Ts': return `// Generado por \`spk ts\`. No lo edites a mano. Ejecutar: bun archivo.ts\n// @ts-nocheck\n${rt}\n// ---- programa ----\n${prog}`;
    case 'Spk3d': return `// Generado por spk (#@spk3d). Script de Spk3d: no lo edites a mano.\n${rt}\n${prog.replace('sb_args = process.argv.slice(2);\n', '')}`;
    case 'Js': return `// Generado por \`spk js\`. No lo edites a mano. Ejecutar: node archivo.js\n${rt}\n// ---- programa ----\n${prog}`;
    case 'HtmlAssets': {
      const [body, ui, css] = usesUi
        ? ['<canvas id="spk-canvas" width="800" height="500"></canvas><div id="spk-ui-layer"></div>', '<script src="assets/js/sb_ui.js"></script>\n', '<link rel="stylesheet" href="assets/css/sb_ui.css">']
        : ['<pre id="spork-console"></pre>', '', '<link rel="stylesheet" href="assets/css/sb_ui.css">'];
      return `<!doctype html>\n<html data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esct(title)}</title>\n${css}</head>\n<body>${body}\n<script src="assets/js/sb_runtime.js"></script>\n${ui}<script>\n${prog.replace(/<\/script/g, '<\\/script')}</script></body></html>\n`;
    }
    case 'Html': {
      const [body, ui] = usesUi
        ? ['<canvas id="spk-canvas" width="800" height="500"></canvas><div id="spk-ui-layer"></div>', uiMin]
        : ['<pre id="spork-console"></pre>', ''];
      return `<!doctype html>\n<html data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esct(title)}</title>\n<style>${UI_CSS}</style></head>\n<body>${body}\n<script>\n${esc(rt)}\n${esc(ui)}\n// ---- programa ----\n${esc(prog)}</script></body></html>\n`;
    }
  }
  throw new Error('kind no válido');
}
module.exports = { emit, webAssets, minjs, UI_CSS, GUI_BUILTINS };

};
defs["./forms"] = function (module, exports, require) {
'use strict';
// Port de src/forms.rs: modo formulario (VB6 / Delphi). Mantener los dos iguales.
const { lex, SbError } = require('./lexer');
const { forExprs } = require('./hof');

const TICK = 10; // ms por vuelta del bucle de eventos
const KINDS = { label: 'label', button: 'button', textbox: 'textbox', edit: 'textbox', textarea: 'textarea', memo: 'textarea', checkbox: 'checkbox', check: 'checkbox', combo: 'combo', select: 'combo', slider: 'slider', timer: 'timer' };
const SIZES = { label: [160, 24], button: [112, 36], textbox: [200, 30], textarea: [300, 90], checkbox: [160, 24], combo: [160, 30], slider: [200, 24] };
const kindOf = w => Object.prototype.hasOwnProperty.call(KINDS, w) ? KINDS[w] : null;
const control = (kind, name, line) => ({ kind, name, text: '', pos: null, size: null, range: [0, 100, 0], interval: 1000, enabled: true, line });

// `assets/<programa>.ui.json` del diseñador de Spork Studio
function fromJson(text) {
  let j;
  try { j = JSON.parse(text); } catch (e) { throw new SbError(`el .ui.json no es JSON válido: ${e.message}`); }
  const entries = j && j.entries;
  if (!Array.isArray(entries)) throw new SbError("el .ui.json no tiene la lista 'entries'");
  const int = (v, d) => { const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN; return Number.isFinite(n) ? Math.round(n) : d; };
  const txt = v => v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v);
  const fe = entries.find(e => e.k === 'form');
  if (!fe) throw new SbError("el .ui.json no tiene el formulario ('k': 'form')");
  const f = fe.v || {}, free = typeof f.layout !== 'string' || f.layout === 'free';
  const form = { title: txt(f.title), size: [int(f.w, 390), int(f.h, 350)], dark: int(f.dark, 0) !== 0 || f.dark === true, center: int(f.center, 0) !== 0 || f.center === true, svg: int(f.svg, 0) !== 0 || f.svg === true, controls: [] };
  const MAP = { button: 'button', label: 'label', h1: 'label', h2: 'label', h3: 'label', p: 'label', link: 'label', badge: 'label', chip: 'label', alert: 'label', frame: 'label', input: 'textbox', number: 'textbox', date: 'textbox', color: 'textbox', textarea: 'textarea', check: 'checkbox', switch: 'checkbox', radio: 'checkbox', select: 'combo', list: 'combo', range: 'slider', timer: 'timer' };
  for (const e of entries.filter(e => e.k === 'ctl')) {
    const v = e.v || {}, p = v.p || {};
    const kind = Object.prototype.hasOwnProperty.call(MAP, v.t) ? MAP[v.t] : null;
    if (!kind) { console.warn(`Aviso: el control '${v.t}' del .ui.json aún no tiene equivalente en spk y se omite`); continue; }
    let name = txt(typeof p.name === 'string' && v.t !== 'radio' ? p.name : v.id).replace(/[^\p{L}\p{N}_]/gu, '_');
    if (!name || /^[0-9]/.test(name)) name = '_' + name;
    while (form.controls.some(c => c.name === name)) name += '_';
    const c = control(kind, name, 0);
    c.text = txt(p.text);
    if (kind === 'combo') c.text = Array.isArray(p.options) ? p.options.map(txt).join('|') : txt(p.options).split(',').map(s => s.trim()).filter(s => s).join('|');
    if (kind === 'checkbox' && ['1', 'true'].includes(txt(p.checked))) c.range = [0, 100, 1];   // marcada de entrada
    if (kind === 'slider') c.range = [int(p.min, 0), int(p.max, 100), int(p.value, 0)];
    if (kind === 'timer') { c.interval = int(p.interval, 1000); c.enabled = !(p.enabled === false || p.enabled === 'false' || p.enabled === '0'); }
    c.size = [int(v.w, 120), int(v.h, 32)];
    if (free) c.pos = [int(v.x, 0), int(v.y, 0)];
    form.controls.push(c);
  }
  return form;
}

const quote = s => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t').replace(/\r/g, '').replace(/#/g, '\\#') + '"';
const handler = (p, name, events) => events.flatMap(e => [`${name}_${e}`, `${name}${e}`]).find(n => p.funcs.some(f => f.name === n && !f.native)) || null;

/** Posición y tamaño [x, y, ancho, alto] de cada control y tamaño de la ventana (igual que `layout` en forms.rs). */
function layout(form) {
  let nextY = 16, bottom = 0;
  const at = form.controls.map(c => {
    if (c.kind === 'timer') return [0, 0, 0, 0];
    const [w, h] = c.size || SIZES[c.kind];
    const [x, y] = c.pos || [16, nextY];
    nextY = y + h + 8;
    bottom = Math.max(bottom, y + h);
    return [x, y, w, h];
  });
  const [ww, wh] = form.size || [400, Math.max(bottom + 16, 300)];
  if (!form.center) return { at, ww, wh };
  const seen = at.map((_, i) => i).filter(i => form.controls[i].kind !== 'timer');
  // cuánto mover un bloque para centrarlo en `room` (si no cabe, no se mueve)
  const shift = (list, axis, room) => {
    if (!list.length) return 0;
    const a = Math.min(...list.map(i => at[i][axis])), b = Math.max(...list.map(i => at[i][axis] + at[i][axis + 2]));
    return b - a <= room ? Math.floor((room - (b - a)) / 2) - a : 0;
  };
  const dy = shift(seen, 1, wh), dx = shift(seen.filter(i => form.controls[i].pos), 0, ww);
  for (const i of seen) {
    const c = form.controls[i];
    if (c.pos) at[i][0] += dx;
    else {
      if (c.kind === 'label' && !c.size) at[i][2] = Math.max(at[i][2], ww - 32);
      at[i][0] = Math.floor(Math.max(ww - at[i][2], 0) / 2);
    }
    at[i][1] += dy;
  }
  return { at, ww, wh };
}

function generate(p, form) {
  const seen = new Set();
  for (const c of form.controls) {
    if (seen.has(c.name)) throw new SbError(`línea ${c.line}: el control '${c.name}' está repetido`);
    seen.add(c.name);
  }
  const EVENTS = { Click: ['button', 'checkbox'], Change: ['textbox', 'textarea', 'checkbox', 'combo', 'slider'], Timer: ['timer'] };
  for (const f of p.funcs) {
    const i = f.name.lastIndexOf('_');
    if (i < 0) continue;
    const ctl = f.name.slice(0, i), ev = f.name.slice(i + 1);
    if (!Object.prototype.hasOwnProperty.call(EVENTS, ev)) continue;
    const c = form.controls.find(c => c.name === ctl);
    if (!c) throw new SbError(`línea ${f.line}: '${f.name}' es un evento, pero no hay ningún control '${ctl}'`);
    if (!EVENTS[ev].includes(c.kind)) throw new SbError(`línea ${f.line}: el control '${ctl}' no tiene el evento ${ev}`);
  }
  let globals = '', build = '', events = '';
  const { at, ww, wh } = layout(form);
  for (const [i, c] of form.controls.entries()) {
    const n = c.name;
    if (c.kind === 'timer') {
      globals += `global var int ${n}__ms = ${c.interval}\nglobal var bool ${n}__on = ${c.enabled}\nglobal var int ${n}__t = 0\n`;
      const h = handler(p, n, ['Timer']);
      if (h) events += `        if ${n}__on && ${n}__ms > 0 {\n            ${n}__t += ${TICK}\n            if ${n}__t >= ${n}__ms { ${n}__t = 0  ${h}() }\n        } else { ${n}__t = 0 }\n`;
      continue;
    }
    const [x, y, w, h] = at[i];
    const g = `${x}, ${y}, ${w}, ${h}`, t = quote(c.text);
    const call = c.kind === 'label' ? `ui_label(${g}, ${t})` : c.kind === 'button' ? `ui_button(${g}, ${t})` : c.kind === 'textbox' ? `ui_textbox(${g})`
      : c.kind === 'textarea' ? `ui_textarea(${g})` : c.kind === 'checkbox' ? `ui_checkbox(${g}, ${t})` : c.kind === 'combo' ? `ui_select(${g}, ${t})`
      : `ui_slider(${g}, ${c.range[0]}, ${c.range[1]}, ${c.range[2]})`;
    globals += `global var int ${n} = 0\n`;
    build += `    ${n} = ${call}\n`;
    if (['label', 'button', 'textbox', 'textarea'].includes(c.kind) && c.text) build += `    ui_set_text(${n}, ${t})\n`;
    if (c.kind === 'checkbox' && c.range[2] === 1) build += `    ui_set(${n}, "checked", "true")\n`;
    // centrado: el texto de etiquetas y casillas sin posición también va al centro
    if (form.center && !c.pos && (c.kind === 'label' || c.kind === 'checkbox')) build += `    ui_set(${n}, "align", "center")\n`;
    if (c.kind === 'button') { const hd = handler(p, n, ['Click']); if (hd) events += `        if ui_clicked(${n}) { ${hd}() }\n`; continue; }
    const spec = c.kind === 'textbox' || c.kind === 'textarea' || c.kind === 'combo' ? ['ui_get_text', 'string', '""', ['Change']]
      : c.kind === 'slider' ? ['ui_value', 'int', '0', ['Change']] : c.kind === 'checkbox' ? ['ui_checked', 'bool', 'false', ['Click', 'Change']] : null;
    if (!spec) continue;
    const [read, ty, init, evs] = spec, hd = handler(p, n, evs);
    if (hd) {
      globals += `global var ${ty} ${n}__prev = ${init}\n`;
      build += `    ${n}__prev = ${read}(${n})\n`;
      events += `        let ${n}__now = ${read}(${n})\n        if ${n}__now != ${n}__prev { ${n}__prev = ${n}__now  ${hd}() }\n`;
    }
  }
  const load = ['Form_Load', 'FormCreate', 'Form_Create'].find(n => p.funcs.some(f => f.name === n));
  return `${globals}\nfunc main() {\n    window(${quote(form.title)}, ${ww}, ${wh})\n    ui_theme(${form.dark ? '"dark"' : '"light"'})\n${form.svg ? '    ui_theme("svg")\n' : ''}${build}${load ? `    ${load}()\n` : ''}    while true {\n${events}        wait(${TICK})\n    }\n}\n`;
}

function fixStmts(stmts, timers) {
  const FIELD = { Enabled: '__on', Interval: '__ms' };
  stmts.forEach((s, i) => {
    if (s.k === 'Expr' && s.e.k === 'Call' && s.e.n === 'ui_set' && s.e.a.length === 3) {
      const [t, prop, v] = s.e.a;
      if (t.k === 'Var' && timers.includes(t.n) && prop.k === 'Str' && prop.v === 'enabled' && v.k === 'Call' && v.n === 'str' && v.a.length === 1)
        s = stmts[i] = { k: 'Assign', target: { k: 'Var', line: s.e.line, n: t.n + '__on' }, op: '=', value: v.a[0], line: s.e.line };
    }
    if (s.k === 'If') { fixStmts(s.then, timers); fixStmts(s.els, timers); }
    else if (s.k === 'While' || s.k === 'Range' || s.k === 'Each') fixStmts(s.body, timers);
    else if (s.k === 'Try') { fixStmts(s.body, timers); fixStmts(s.handler, timers); }
  });
  forExprs(stmts, e => {
    if (e.k === 'Field' && e.e.k === 'Var' && timers.includes(e.e.n) && Object.prototype.hasOwnProperty.call(FIELD, e.f)) {
      const n = e.e.n + FIELD[e.f];
      e.k = 'Var'; e.n = n; delete e.e; delete e.f;
    }
  });
}

// Dentro de un formulario el nombre de un control es su valor: `caja = "hola"`, `if casilla { }`.
function controlValues(kinds) {   // kinds: Map nombre → tipo
  const call = (n, a, line) => ({ k: 'Call', line, n, a });
  const read = (kind, ctl) => call(kind === 'slider' ? 'ui_value' : kind === 'checkbox' ? 'ui_checked' : 'ui_get_text', [ctl], ctl.line);
  const find = e => {
    if (e.k === 'Var' && kinds.has(e.n)) return { kind: kinds.get(e.n), ctl: { ...e }, prop: null };
    if (e.k === 'Field' && e.e.k === 'Var' && kinds.has(e.e.n)) return { kind: kinds.get(e.e.n), ctl: e.e, prop: e.f.toLowerCase() };
    return null;
  };
  const become = (e, n) => { delete e.e; delete e.f; Object.assign(e, n); };
  const ex = e => {
    const c = find(e);
    if (c) {
      const GET = { text: 'ui_get_text', caption: 'ui_get_text', value: 'ui_value', checked: 'ui_checked' };
      if (c.prop === null) become(e, read(c.kind, c.ctl));
      else if (Object.prototype.hasOwnProperty.call(GET, c.prop)) become(e, call(c.prop === 'value' && c.kind === 'combo' ? 'ui_get_text' : GET[c.prop], [c.ctl], e.line));
      return;
    }
    switch (e.k) {
      case 'Un': case 'Field': ex(e.e); break;
      case 'Bin': ex(e.l); ex(e.r); break;
      case 'Index': ex(e.e); ex(e.i); break;
      case 'Call': {
        // el primer argumento de ui_*() es el propio control, no su valor
        const ui = e.n.startsWith('ui_') || e.n.startsWith('ui.');
        e.a.forEach((x, i) => { if (!(ui && i === 0 && x.k === 'Var' && kinds.has(x.n))) ex(x); });
        break;
      }
      case 'Arr': case 'Bind': e.a.forEach(ex); break;
      case 'Lit': for (const [, x] of e.fields) ex(x); break;
      case 'Dict': for (const [k, v] of e.pairs) { ex(k); ex(v); } break;
    }
  };
  const SET = ['enabled', 'visible', 'left', 'top', 'width', 'height', 'backcolor', 'forecolor', 'fontsize', 'align'];
  const assign = s => {
    const c = find(s.target);
    if (!c) return null;
    const { kind, ctl, prop } = c, { op, value, line } = s, name = ctl.n;
    if (op === '=' && SET.includes(prop)) return { k: 'Expr', e: call('ui_set', [ctl, { k: 'Str', line, v: prop }, call('str', [value], line)], line) };
    const set = (p, v) => ({ k: 'Expr', e: call('ui_set', [ctl, { k: 'Str', line, v: p }, call('str', [v], line)], line) });
    if ((kind === 'slider' && (prop === null || prop === 'value')) || (kind === 'checkbox' && (prop === null || prop === 'value' || prop === 'checked'))) {
      if (kind === 'checkbox' && op !== '=') throw new SbError(`línea ${line}: a '${name}' solo se le puede poner true o false`);
      const v = op === '=' ? value : { k: 'Bin', line, op: op[0], l: call('ui_value', [{ ...ctl }], line), r: value };
      return set(kind === 'slider' ? 'value' : 'checked', v);
    }
    if (kind === 'combo' && op === '=' && (prop === null || prop === 'text' || prop === 'caption' || prop === 'value')) return set('value', value);
    if ((prop === null || prop === 'text' || prop === 'caption') && !['slider', 'checkbox', 'combo'].includes(kind)) {
      const v = op === '=' ? call('str', [value], line) : { k: 'Bin', line, op: op[0], l: call('ui_get_text', [{ ...ctl }], line), r: value };
      return { k: 'Expr', e: call('ui_set_text', [ctl, v], line) };
    }
    throw new SbError(`línea ${line}: no se puede asignar a esa propiedad de '${name}'`);
  };
  const stmts = ss => ss.forEach((s, i) => {
    switch (s.k) {
      case 'Let': ex(s.init); break;
      case 'Assign': { ex(s.value); const n = assign(s); if (n) ss[i] = n; else ex(s.target); break; }
      case 'Expr': ex(s.e); break;
      case 'If': ex(s.cond); stmts(s.then); stmts(s.els); break;
      case 'While': ex(s.cond); stmts(s.body); break;
      case 'Range': ex(s.from); ex(s.to); stmts(s.body); break;
      case 'Each': ex(s.iter); stmts(s.body); break;
      case 'Try': stmts(s.body); stmts(s.handler); break;
      case 'Return': if (s.e) ex(s.e); break;
    }
  });
  return stmts;
}

// Nombres declarados dentro de un bloque: tapan al control que se llame igual.
function declared(ss, out) {
  for (const s of ss) {
    if (s.k === 'Let') out.push(s.name);
    else if (s.k === 'If') { declared(s.then, out); declared(s.els, out); }
    else if (s.k === 'While') declared(s.body, out);
    else if (s.k === 'Range' || s.k === 'Each') { out.push(s.var); declared(s.body, out); }
    else if (s.k === 'Try') { if (s.var) out.push(s.var); declared(s.body, out); declared(s.handler, out); }
  }
}

// Añade al programa el código del formulario. `Parser` se pasa para evitar la importación circular.
function expand(p, form, Parser) {
  const main = p.funcs.find(f => f.name === 'main');
  if (main) throw new SbError(`línea ${main.line}: con 'form' no se escribe 'main': usa Form_Load y los eventos`);
  const timers = form.controls.filter(c => c.kind === 'timer').map(c => c.name);
  if (timers.length) { for (const f of p.funcs) fixStmts(f.body, timers); fixStmts(p.stmts, timers); }
  // el nombre de un control vale por su texto o valor
  const kinds = new Map(form.controls.filter(c => c.kind !== 'timer').map(c => [c.name, c.kind]));
  for (const f of p.funcs) {
    const local = f.params.map(([n]) => n);
    declared(f.body, local);
    controlValues(new Map([...kinds].filter(([n]) => !local.includes(n))))(f.body);
  }
  controlValues(kinds)(p.stmts);
  const gen = new Parser(lex(generate(p, form)).toks).program();
  // código suelto, como en SmallBasic: las variables son de todo el programa y lo demás (dibujar, poner textos)
  // se ejecuta con la ventana ya creada, antes de Form_Load
  const init = [], vars = [];
  for (const s of p.stmts) if (s.k === 'Let') { s.global = true; vars.push(s); } else init.push(s);
  const gmain = gen.funcs.find(f => f.name === 'main');
  const load = p.funcs.some(f => ['Form_Load', 'FormCreate', 'Form_Create'].includes(f.name));
  gmain.body.splice(gmain.body.length - 1 - (load ? 1 : 0), 0, ...init);
  p.stmts = [...gen.stmts, ...vars];
  p.funcs.push(...gen.funcs);
}

module.exports = { kindOf, control, fromJson, expand };

};
defs["./generics"] = function (module, exports, require) {
'use strict';
// Port de src/generics.rs: map/filter/reduce/each/tap/sort/sort_by/uniq/join monomorfizados
const A = require('./ast');
const { tyStr } = A;
const { forExprs } = require('./hof');
const { lex, SbError } = require('./lexer');
const { Parser } = require('./parser');

const GENERIC = ['map', 'filter', 'reduce', 'each', 'tap', 'sort', 'sort_by', 'uniq', 'join'];
const fnpos = base => ({ map: 1, filter: 1, each: 1, tap: 1, sort_by: 1, reduce: 2 })[base] ?? null;

// 'map#7' -> ['map', 7]
function split(name) {
  const i = name.indexOf('#');
  if (i < 0) return null;
  const b = name.slice(0, i), s = name.slice(i + 1);
  if (!/^\d+$/.test(s)) return null;
  return [b, Number(s)];
}

function plainVars(e, out) {
  switch (e.k) {
    case 'Var': out.push(e.n); break;
    case 'Un': case 'Field': plainVars(e.e, out); break;
    case 'Bin': plainVars(e.l, out); plainVars(e.r, out); break;
    case 'Index': plainVars(e.e, out); plainVars(e.i, out); break;
    case 'Call': case 'Arr': case 'Bind': e.a.forEach(x => plainVars(x, out)); break;
    case 'Lit': e.fields.forEach(([, x]) => plainVars(x, out)); break;
    case 'Dict': e.pairs.forEach(([k, v]) => { plainVars(k, out); plainVars(v, out); }); break;
  }
}
function hasPlaceholder(e, reduce) {
  const v = []; plainVars(e, v);
  return v.some(n => n === '_' || (reduce && n === 'acc'));
}

function varsIn(e, lams, out) {
  switch (e.k) {
    case 'Var': out.push(e.n); break;
    case 'Un': case 'Field': varsIn(e.e, lams, out); break;
    case 'Bin': varsIn(e.l, lams, out); varsIn(e.r, lams, out); break;
    case 'Index': varsIn(e.e, lams, out); varsIn(e.i, lams, out); break;
    case 'Call': {
      out.push(e.n);
      const sp = split(e.n);
      if (sp) {
        const [base, id] = sp;
        const l = lams.get(id);
        if (l) {
          const inner = []; varsIn(l, lams, inner);
          out.push(...inner.filter(v => v !== '_' && !(base === 'reduce' && v === 'acc')));
        }
      }
      e.a.forEach(x => varsIn(x, lams, out));
      break;
    }
    case 'Arr': case 'Bind': e.a.forEach(x => varsIn(x, lams, out)); break;
    case 'Lit': e.fields.forEach(([, x]) => varsIn(x, lams, out)); break;
    case 'Dict': e.pairs.forEach(([k, v]) => { varsIn(k, lams, out); varsIn(v, lams, out); }); break;
  }
}

function prepare(p) {
  const user = new Set(p.funcs.map(f => f.name));
  const lams = new Map();
  let next = 0;
  const f = e => {
    if (e.k === 'Call' && GENERIC.includes(e.n) && !user.has(e.n)) {
      next++;
      const i = fnpos(e.n);
      if (i !== null && i < e.a.length && hasPlaceholder(e.a[i], e.n === 'reduce')) { const lam = e.a.splice(i, 1)[0]; lams.set(next, lam); }
      e.n = `${e.n}#${next}`;
    }
  };
  forExprs(p.stmts, f);
  for (const fd of p.funcs) forExprs(fd.body, f);
  return lams;
}

function setLines(ss, line) {
  for (const s of ss) {
    switch (s.k) {
      case 'Let': case 'Assign': case 'Return': case 'Break': case 'Continue': s.line = line; break;
      case 'If': setLines(s.then, line); setLines(s.els, line); break;
      case 'While': case 'Range': case 'Each': setLines(s.body, line); break;
      case 'Try': setLines(s.body, line); setLines(s.handler, line); break;
    }
  }
  forExprs(ss, e => { e.line = line; });
}

function template(id, s) {
  const t = tyStr(s.elem);
  const callee = s.mode.t === 'Short' ? `__lam_${id}` : s.mode.t === 'Named' ? s.mode.n : 'f_';
  let ex = '', ca = '';
  if (s.mode.t === 'Short') s.caps.forEach(([, ty], i) => { ex += `, ${tyStr(ty)} g${i}`; ca += `, g${i}`; });
  else if (s.mode.t === 'Value' && s.fty) ex += `, ${tyStr(s.fty)} f_`;
  const acc = s.base === 'reduce' ? 'acc, ' : '';
  const call = arg => `${callee}(${acc}${arg}${ca})`;
  const n = `__g_${id}`;
  switch (s.base) {
    case 'map': { const u = tyStr(s.lamRet); return `func ${n}([${t}] xs${ex}) -> [${u}] {\n var [${u}] r = []\n for x in xs { r = push(r, ${call('x')}) }\n return r\n}\n`; }
    case 'filter': return `func ${n}([${t}] xs${ex}) -> [${t}] {\n var [${t}] r = []\n for x in xs {\n if ${call('x')} { r = push(r, x) }\n }\n return r\n}\n`;
    case 'each': return `func ${n}([${t}] xs${ex}) {\n for x in xs { ${call('x')} }\n}\n`;
    case 'tap': return `func ${n}([${t}] xs${ex}) -> [${t}] {\n for x in xs { ${call('x')} }\n return xs\n}\n`;
    case 'reduce': { const a = tyStr(s.aux); return `func ${n}([${t}] xs, ${a} init${ex}) -> ${a} {\n var ${a} acc = init\n for x in xs { acc = ${callee}(acc, x${ca}) }\n return acc\n}\n`; }
    case 'uniq': return `func ${n}([${t}] xs) -> [${t}] {\n var [${t}] r = []\n for x in xs {\n var seen = false\n for y in r { if y == x { seen = true } }\n if !seen { r = push(r, x) }\n }\n return r\n}\n`;
    case 'join': return `func ${n}([${t}] xs, string sep) -> string {\n var s = ""\n var i = 0\n for x in xs {\n if i > 0 { s = s + sep }\n s = s + str(x)\n i = i + 1\n }\n return s\n}\n`;
    case 'sort': case 'sort_by': {
      const isSort = s.base === 'sort';
      const cmp = isSort ? 'r[j] > v' : `${call('r[j]')} > kv`;
      const kvdef = isSort ? '' : ` let kv = ${call('v')}\n`;
      const ex2 = isSort ? '' : ex;
      return `func ${n}([${t}] xs${ex2}) -> [${t}] {\n var r = xs\n var i = 1\n while i < len(r) {\n let v = r[i]\n${kvdef} var j = i - 1\n var go = true\n while go {\n if j < 0 { go = false } else {\n if ${cmp} {\n r[j + 1] = r[j]\n j = j - 1\n } else { go = false }\n }\n }\n r[j + 1] = v\n i = i + 1\n }\n return r\n}\n`;
    }
  }
  return '';
}

function resolve(p, sites) {
  const ids = [...sites.keys()].sort((a, b) => a - b);
  const newFuncs = [];
  for (const id of ids) {
    const s = sites.get(id);
    if (s.base === 'join' && s.elem.k === 'Str') continue;
    const src = template(id, s);
    let prog;
    try { prog = new Parser(lex(src).toks).program(); }
    catch (e) { if (e instanceof SbError) throw new SbError(`genérico ${s.base}: ${e.message}\n${src}`); throw e; }
    for (const f of prog.funcs) { f.line = s.line; setLines(f.body, s.line); newFuncs.push(f); }
    if (s.mode.t === 'Short' && s.lam) {
      const params = [];
      if (s.base === 'reduce') params.push(['acc', s.aux]);
      params.push(['it_', s.elem]);
      params.push(...s.caps);
      const tmp = [{ k: 'Expr', e: structuredClone(s.lam) }];
      forExprs(tmp, e => { if (e.k === 'Var' && e.n === '_') e.n = 'it_'; });
      const lam = tmp[0].e;
      const body = s.lamRet.k === 'Void' ? [{ k: 'Expr', e: lam }] : [{ k: 'Return', e: lam, line: s.line }];
      newFuncs.push({ name: `__lam_${id}`, params, ret: s.lamRet, body, memo: false, native: null, line: s.line });
    }
  }
  p.funcs.push(...newFuncs);
  const f = e => {
    if (e.k !== 'Call') return;
    const sp = split(e.n);
    if (!sp) return;
    const s = sites.get(sp[1]);
    if (!s) return;
    if (s.base === 'join' && s.elem.k === 'Str') { e.n = 'join'; return; }
    e.n = `__g_${sp[1]}`;
    const i = fnpos(s.base);
    switch (s.mode.t) {
      case 'Named': if (i !== null && i < e.a.length) e.a.splice(i, 1); break;
      case 'Value': if (i !== null && i < e.a.length) { const a = e.a.splice(i, 1)[0]; e.a.push(a); } break;
      case 'Short': for (const [c] of s.caps) e.a.push({ k: 'Var', n: c, line: e.line }); break;
    }
  };
  forExprs(p.stmts, f);
  for (const fd of p.funcs) forExprs(fd.body, f);
}
module.exports = { GENERIC, fnpos, split, varsIn, prepare, resolve };

};
defs["./hof"] = function (module, exports, require) {
'use strict';
// Port de src/hof.rs: funciones como valores (especialización), envoltorios de nativas y poda de funciones sin uso
const A = require('./ast');
const { tyEq, tyStr } = A;

const V = (n, line) => ({ k: 'Var', n, line });

// recorre todas las expresiones (hijos primero) y llama a f(e)
function forExprs(ss, f) {
  const ex = e => {
    switch (e.k) {
      case 'Un': case 'Field': ex(e.e); break;
      case 'Bin': ex(e.l); ex(e.r); break;
      case 'Index': ex(e.e); ex(e.i); break;
      case 'Call': case 'Bind': for (const x of e.a) ex(x); break;
      case 'Arr': for (const x of e.a) ex(x); break;
      case 'Lit': for (const [, x] of e.fields) ex(x); break;
      case 'Dict': for (const [k, v] of e.pairs) { ex(k); ex(v); } break;
    }
    f(e);
  };
  for (const s of ss) {
    switch (s.k) {
      case 'Let': ex(s.init); break;
      case 'Assign': ex(s.target); ex(s.value); break;
      case 'Expr': ex(s.e); break;
      case 'If': ex(s.cond); forExprs(s.then, f); forExprs(s.els, f); break;
      case 'While': ex(s.cond); forExprs(s.body, f); break;
      case 'Range': ex(s.from); ex(s.to); forExprs(s.body, f); break;
      case 'Each': ex(s.iter); forExprs(s.body, f); break;
      case 'Try': forExprs(s.body, f); forExprs(s.handler, f); break;
      case 'Return': if (s.e) ex(s.e); break;
    }
  }
}

const clone = x => structuredCloneAst(x);
// copia profunda del AST (BigInt incluido; structuredClone lo admite)
function structuredCloneAst(x) { return structuredClone(x); }

class Sp {
  constructor(hofs, sigs) { this.hofs = hofs; this.sigs = sigs; this.made = new Set(); this.queue = []; this.err = null; }
  fail(line, msg, at) { if (this.err === null) this.err = `Error de funciones: ${at(line)}: ${msg}`; }

  expr(e, bind, at) {
    const line = e.line;
    switch (e.k) {
      case 'Var': {
        const t = bind.get(e.n);
        if (t) {
          if (t.caps.length === 0) e.n = t.name;
          else { const n = t.name, a = t.caps.map(c => V(c, line)); e.k = 'Bind'; e.n = n; e.a = a; }
        }
        return;
      }
      case 'Un': case 'Field': this.expr(e.e, bind, at); return;
      case 'Bin': this.expr(e.l, bind, at); this.expr(e.r, bind, at); return;
      case 'Index': this.expr(e.e, bind, at); this.expr(e.i, bind, at); return;
      case 'Arr': case 'Bind': for (const x of e.a) this.expr(x, bind, at); return;
      case 'Lit': for (const [, x] of e.fields) this.expr(x, bind, at); return;
      case 'Dict': for (const [k, v] of e.pairs) { this.expr(k, bind, at); this.expr(v, bind, at); } return;
      case 'Call': break;
      default: return;
    }
    // Call
    for (const a of e.a) this.expr(a, bind, at);
    const bt = bind.get(e.n);
    if (bt) {
      e.n = bt.name;
      e.a = [...bt.caps.map(c => V(c, line)), ...e.a];
      return;
    }
    const hd = this.hofs.get(e.n);
    if (!hd) return;
    const params = hd.params;
    const callee = e.n;
    if (e.a.length !== params.length) { this.fail(line, `'${callee}' espera ${params.length} argumento(s), recibió ${e.a.length}`, at); return; }
    const keys = [], pb = new Map(), extraParams = [], extraArgs = [];
    for (let k = 0; k < e.a.length; k++) {
      const a = e.a[k], [pn, pt] = params[k];
      if (pt.k !== 'Func') continue;
      let g, caps;
      if (a.k === 'Var') { g = a.n; caps = []; }
      else if (a.k === 'Bind') { g = a.n; caps = a.a.slice(); }
      else return;
      const sg = this.sigs.get(g);
      if (!sg) return;
      let [gp, gr] = sg;
      if (gp.length < caps.length) return;
      gp = gp.slice(caps.length);
      if (!(gp.length === pt.ps.length && gp.every((p, i) => tyEq(p, pt.ps[i]))) || !tyEq(gr, pt.ret)) {
        const have = A.tFunc(gp, gr);
        this.fail(a.line, `el argumento ${k + 1} de '${callee}': '${g}' es ${tyStr(have)} y se esperaba ${tyStr(pt)}`, at);
        return;
      }
      const names = [];
      caps.forEach((c, i) => { const cn = `${pn}$${i}`; extraParams.push([cn, A.TAny]); extraArgs.push(c); names.push(cn); });
      pb.set(pn, { name: g, caps: names });
      keys.push(g);
    }
    const key = `${callee}$${keys.join(',')}`;
    if (!this.made.has(key)) {
      this.made.add(key);
      const d = clone(this.hofs.get(callee));
      d.name = key;
      d.params = d.params.filter(([, t]) => t.k !== 'Func');
      d.params.push(...extraParams);
      this.queue.push([d, pb]);
    }
    e.n = key;
    e.a = e.a.filter((_, i) => params[i][1].k !== 'Func');
    e.a.push(...extraArgs);
  }

  stmts(b, bind, at) {
    for (const s of b) {
      switch (s.k) {
        case 'Let': this.expr(s.init, bind, at); break;
        case 'Assign': this.expr(s.target, bind, at); this.expr(s.value, bind, at); break;
        case 'Expr': this.expr(s.e, bind, at); break;
        case 'If': this.expr(s.cond, bind, at); this.stmts(s.then, bind, at); this.stmts(s.els, bind, at); break;
        case 'While': this.expr(s.cond, bind, at); this.stmts(s.body, bind, at); break;
        case 'Range': this.expr(s.from, bind, at); this.expr(s.to, bind, at); this.stmts(s.body, bind, at); break;
        case 'Each': this.expr(s.iter, bind, at); this.stmts(s.body, bind, at); break;
        case 'Try': this.stmts(s.body, bind, at); this.stmts(s.handler, bind, at); break;
        case 'Return': if (s.e) this.expr(s.e, bind, at); break;
      }
    }
  }
}

// natives: Map nombre completo -> [params, ret]
function specialize(p, natives, at) {
  const hofs = new Map();
  for (const f of p.funcs) if (!f.name.startsWith('spk3d.') && f.params.some(([, t]) => t.k === 'Func')) hofs.set(f.name, f);
  const sigs = new Map(natives);
  for (const f of p.funcs) if (!hofs.has(f.name)) sigs.set(f.name, [f.params.map(([, t]) => t), f.ret]);
  const sp = new Sp(hofs, sigs);
  const none = new Map();
  for (const f of p.funcs) sp.stmts(f.body, none, at);
  sp.stmts(p.stmts, none, at);
  while (sp.queue.length) {
    const [d, bind] = sp.queue.shift();
    sp.stmts(d.body, bind, at);
    p.funcs.push(d);
  }
  if (sp.err) throw new (require('./lexer').SbError)(sp.err);
  // una función incorporada usada como valor (`let g = math.sin`) se envuelve en una función normal
  const wrappers = [], seen = new Set();
  const wrap = e => {
    if (e.k === 'Var') {
      const sg = natives.get(e.n);
      if (sg) {
        const [ps, r] = sg;
        const name = `wrap$${e.n}`;
        if (!seen.has(name)) {
          seen.add(name);
          const params = ps.map((t, i) => [`a${i}`, t]);
          const call = { k: 'Call', n: e.n, a: params.map(([n]) => V(n, 0)), line: 0 };
          const body = r.k === 'Void' ? [{ k: 'Expr', e: call }] : [{ k: 'Return', e: call, line: 0 }];
          wrappers.push({ name, params, ret: r, body, memo: false, native: null, line: 0 });
        }
        e.n = name;
      }
    }
  };
  for (const f of p.funcs) forExprs(f.body, wrap);
  forExprs(p.stmts, wrap);
  p.funcs.push(...wrappers);
}

function names(ss, out) {
  forExprs(ss, e => { if (e.k === 'Var' || e.k === 'Call' || e.k === 'Bind') out.add(e.n); });
}

// quita las funciones a las que no se llega desde el programa principal
function prune(p) {
  const keep = new Set(), seen = new Set();
  names(p.stmts, seen);
  seen.add('main');
  const work = [...seen];
  const idx = new Map(p.funcs.map((f, i) => [f.name, i]));
  while (work.length) {
    const n = work.pop();
    if (keep.has(n)) continue;
    keep.add(n);
    if (idx.has(n)) {
      const s = new Set();
      names(p.funcs[idx.get(n)].body, s);
      work.push(...s);
    }
  }
  p.funcs = p.funcs.filter(f => keep.has(f.name));
}

module.exports = { forExprs, specialize, prune };

};
defs["./index"] = function (module, exports, require) {
'use strict';
// API pública de sb2js: compila código sb a JS / TS / HTML en cualquier entorno (navegador, WebView de Android, node)
const { compile } = require('./compile');
const { emit, webAssets } = require('./emit');
const { SbError } = require('./lexer');
const { LIB } = require('./data');

// opts.ui: contenido de assets/<programa>.ui.json (modo formulario)
// opts: { kind: 'Html' | 'HtmlAssets' | 'Js' | 'Ts', min: bool, title: string, sources: { módulo: código }, loadSource: nombre => código|null }
// Devuelve { code, assets } o lanza SbError (error del programa) con .phase y .message ya formateado
function build(src, opts = {}) {
  const prog = compile(src, { sources: opts.sources, loadSource: opts.loadSource, ui: opts.ui });
  const kind = opts.kind || 'Html';
  const code = emit(prog, kind, opts.title || 'main', !!opts.min);
  return { code, assets: kind === 'HtmlAssets' ? webAssets(code) : [] };
}
// compila y comprueba tipos sin generar nada
function check(src, opts = {}) { const p = compile(src, { sources: opts.sources, loadSource: opts.loadSource, ui: opts.ui }); return { structs: p.structs.length, funcs: p.funcs.length }; }
module.exports = { build, check, compile, emit, SbError, modules: Object.keys(LIB) };

};
defs["./lexer"] = function (module, exports, require) {
'use strict';
// Port de src/lexer.rs. Los errores se lanzan como SbError con el mismo texto que el compilador de Rust.
class SbError extends Error {}
const KEYWORDS = new Set(['let', 'var', 'global', 'func', 'struct', 'if', 'else', 'while', 'for', 'in', 'return', 'break', 'continue', 'true', 'false', 'try', 'catch']);
const isAlpha = c => /\p{Alphabetic}/u.test(c);
const isAlnum = c => /[\p{Alphabetic}\p{N}]/u.test(c);
const isWs = c => /\s/u.test(c);
const isDigit = c => c >= '0' && c <= '9';
const TWO = new Set(['==', '!=', '<=', '>=', '&&', '||', '->', '=>', '|>', '..', '+=', '-=', '*=', '/=', '%=', '++', '--']);
const SYMS = '+-*/%<>=!(){}[],.:@|';
const trimNl = s => s.replace(/^[\r\n]+|[\r\n]+$/g, '');
const tok = (kind, text, line) => ({ kind, text, line });

// devuelve { toks, crates, rsBlocks } (crates/rsBlocks solo los usa el destino Rust)
function lex(src) {
  const c = Array.from(src);
  let i = 0, line = 1;
  const out = [], crates = [], rsBlocks = [];
  while (i < c.length) {
    const ch = c[i];
    if (ch === '\n') { line++; i++; continue; }
    if (isWs(ch) || ch === ';') { i++; continue; }
    if (ch === "'" || ch === '#' || (ch === '/' && c[i + 1] === '/')) {
      const st = i;
      while (i < c.length && c[i] !== '\n') i++;
      if (ch === '#') { const l = c.slice(st, i).join(''); if (l.startsWith('#@crate ')) crates.push(l.slice(8).trim()); }
      continue;
    }
    // `cs { ... }`, `kt { ... }`, `ts { ... }`, `js { ... }`, `html { ... }`, `rs { ... }`: código nativo del destino
    if (isAlpha(ch)) {
      let j = i; while (j < c.length && (isAlnum(c[j]) || c[j] === '_')) j++;
      const word = c.slice(i, j).join('');
      if (['cs', 'kt', 'ts', 'js', 'html', 'rs'].includes(word)) {
        let k = j; while (k < c.length && (c[k] === ' ' || c[k] === '\t')) k++;
        const last = out[out.length - 1];
        const prevOk = !last ? true : !(last.kind === 'Kw' && ['if', 'while', 'in', 'for', 'return'].includes(last.text)) && last.text !== '.';
        if (k < c.length && c[k] === '{' && prevOk) {
          const startLine = line;
          let depth = 0, m = k, code = '';
          for (;;) {
            if (m >= c.length) throw new SbError(`línea ${startLine}: bloque '${word} {' sin cerrar`);
            const x = c[m];
            if (x === '\n') line++;
            if (x === '"' || x === "'" || x === '`') {
              code += x; m++;
              while (m < c.length && c[m] !== x) {
                if (c[m] === '\\' && m + 1 < c.length) { code += c[m]; m++; }
                if (c[m] === '\n') line++;
                code += c[m]; m++;
              }
              if (m < c.length) { code += c[m]; m++; }
              continue;
            }
            if (x === '/' && c[m + 1] === '/') { while (m < c.length && c[m] !== '\n') { code += c[m]; m++; } continue; }
            if (x === '/' && c[m + 1] === '*') {
              while (m + 1 < c.length && !(c[m] === '*' && c[m + 1] === '/')) { if (c[m] === '\n') line++; code += c[m]; m++; }
              code += '*/'; m = Math.min(m + 2, c.length); continue;
            }
            if (x === '{') { depth++; if (depth === 1) { m++; continue; } }
            if (x === '}') { depth--; if (depth === 0) { m++; break; } }
            code += x; m++;
          }
          if (word === 'rs') rsBlocks.push(trimNl(code));
          out.push(tok('Ident', '__native', startLine), tok('Sym', '(', startLine), tok('Str', word, startLine), tok('Sym', ',', startLine), tok('Str', trimNl(code), startLine), tok('Sym', ')', startLine));
          i = m;
          continue;
        }
      }
    }
    if (ch === '"') {
      i++;
      let s = '', interp = false;
      for (;;) {
        if (i >= c.length) throw new SbError(`línea ${line}: cadena sin cerrar`);
        if (c[i] === '\n') line++;
        const d = c[i];
        if (d === '"') { i++; break; }
        if (d === '#' && c[i + 1] === '{') {
          i += 2;
          let depth = 1, e = '';
          for (;;) {
            if (i >= c.length || c[i] === '\n') throw new SbError(`línea ${line}: '#{' sin cerrar`);
            const x = c[i];
            if (x === '"') {
              e += x; i++;
              for (;;) {
                if (i >= c.length || c[i] === '\n') throw new SbError(`línea ${line}: cadena sin cerrar dentro de '#{'`);
                const y = c[i]; e += y; i++;
                if (y === '\\') { if (i < c.length) { e += c[i]; i++; } continue; }
                if (y === '"') break;
              }
              continue;
            }
            if (x === '{') depth++;
            if (x === '}') { depth--; if (depth === 0) { i++; break; } }
            e += x; i++;
          }
          if (e.trim() === '') throw new SbError(`línea ${line}: interpolación vacía '#{}'`);
          s += '\u0001' + e + '\u0002';
          interp = true;
          continue;
        }
        if (d === '\\') {
          i++;
          switch (c[i]) {
            case 'n': s += '\n'; break; case 't': s += '\t'; break; case 'r': s += '\r'; break;
            case '"': s += '"'; break; case '\\': s += '\\'; break; case '#': s += '#'; break;
            default: throw new SbError(`línea ${line}: escape no válido en cadena`);
          }
          i++;
          continue;
        }
        s += d; i++;
      }
      out.push(tok(interp ? 'IStr' : 'Str', s, line));
      continue;
    }
    if (isDigit(ch)) {
      const st = i;
      while (i < c.length && isDigit(c[i])) i++;
      let isFloat = false;
      if (c[i] === '.' && c[i + 1] !== undefined && isDigit(c[i + 1])) {
        isFloat = true; i++;
        while (i < c.length && isDigit(c[i])) i++;
      }
      out.push(tok(isFloat ? 'Float' : 'Int', c.slice(st, i).join(''), line));
      continue;
    }
    if (isAlpha(ch) || ch === '_') {
      const st = i;
      while (i < c.length && (isAlnum(c[i]) || c[i] === '_')) i++;
      let text = c.slice(st, i).join('');
      if (text === 'fn') text = 'func';
      out.push(tok(KEYWORDS.has(text) ? 'Kw' : 'Ident', text, line));
      continue;
    }
    if (i + 1 < c.length) {
      const two = ch + c[i + 1];
      if (TWO.has(two)) { out.push(tok('Sym', two, line)); i += 2; continue; }
    }
    if (SYMS.includes(ch)) { out.push(tok('Sym', ch, line)); i++; continue; }
    throw new SbError(`línea ${line}: carácter no válido '${ch}'`);
  }
  out.push(tok('Eof', '', line));
  return { toks: out, crates, rsBlocks };
}
module.exports = { lex, SbError, KEYWORDS };

};
defs["./lists"] = function (module, exports, require) {
'use strict';
const STR_FUNCS = ['substr', 'upper', 'lower', 'trim', 'find', 'contains', 'starts_with', 'ends_with', 'replace', 'split', 'join', 'repeat', 'chr', 'ord'];
const DICT_FUNCS = ['has', 'keys', 'values', 'remove', 'get'];
const BUILTINS = ['print', 'len', 'int', 'float', 'str', 'sqrt', 'abs', 'push', 'input', 'random',
  'window', 'draw_clear', 'draw_text', 'draw_circle', 'draw_rect', 'draw_line',
  'key_down', 'mouse_x', 'mouse_y', 'wait',
  'ui_button', 'ui_textbox', 'ui_textarea', 'ui_label',
  'ui_set_text', 'ui_get_text', 'ui_set', 'ui_clicked', 'ui_checkbox', 'ui_select', 'ui_slider', 'ui_checked', 'ui_value', 'ui_theme',
  'draw_image', 'draw_image_size', 'draw_sprite', 'draw_sprite_ex', 'play_tone', 'play_sound', 'play_sound_loop', 'play_sound_loop_volume', 'stop_sound', 'draw_text_size',
  'ui_box', 'ui_end', 'ui_web', 'ui_js', 'ui_web_next', '__native',
  'draw_text_center', 'ui_font', 'draw_stack', 'draw_stack_text', 'draw_stack_image', 'draw_stack_space', 'draw_stack_ui', 'draw_stack_end'];
module.exports = { STR_FUNCS, DICT_FUNCS, BUILTINS };

};
defs["./modules"] = function (module, exports, require) {
'use strict';
// Port de src/modules.rs (sin rs{}): enlaza módulos en un único programa
const A = require('./ast');
const { lex, SbError } = require('./lexer');
const { Parser } = require('./parser');
const capture = require('./capture');
const hof = require('./hof');
const { LIB, NATIVES } = require('./data');
const lists = require('./lists');
const { BUILTINS, STR_FUNCS } = lists;

let MODS = [];
const at = line => {
  if (line >= 1000000) {
    const n = MODS[Math.floor(line / 1000000) - 1];
    if (n !== undefined) return `línea ${line % 1000000} de ${n}`;
  }
  return `línea ${line}`;
};

const R = (kind, n) => ({ kind, n });
class Module {
  constructor(name) { this.name = name; this.funcs = new Set(); this.structs = new Set(); this.globals = new Set(); this.natives = new Map(); }
  member(m) {
    const q = n => `${this.name}.${n}`;
    if (this.natives.has(m)) return R('Native', this.natives.get(m));
    if (this.funcs.has(m)) return R('Func', q(m));
    if (this.structs.has(m)) return R('Struct', q(m));
    if (this.globals.has(m)) return R('Global', q(m));
    return null;
  }
}

class Rw {
  constructor(sc, locals) { this.sc = sc; this.locals = locals; this.err = null; }
  fail(line, msg) { if (this.err === null) this.err = `${this.sc.ctx}línea ${line}: ${msg}`; }
  moduleMember(a, f, line) {
    const canon = this.sc.mods.get(a);
    if (canon === undefined) { this.fail(line, `el módulo '${a}' no está importado (escribe \`import ${a}\`)`); return null; }
    const m = this.sc.all.get(canon);
    const r = m ? m.member(f) : null;
    if (!r) { this.fail(line, `el módulo '${canon}' no tiene '${f}'`); return null; }
    return r;
  }
  // devuelve el nuevo nombre
  structName(n, line) {
    const i = n.indexOf('.');
    if (i >= 0) {
      const a = n.slice(0, i), f = n.slice(i + 1);
      const r = this.moduleMember(a, f, line);
      if (r) { if (r.kind === 'Struct') return r.n; this.fail(line, `'${n}' no es un tipo`); }
      return n;
    }
    const own = this.sc.own;
    if (own && own.structs.has(n)) return `${own.name}.${n}`;
    const r = this.sc.from.get(n);
    if (r && r.kind === 'Struct') return r.n;
    return n;
  }
  ty(t, line) {
    switch (t.k) {
      case 'Struct': t.name = this.structName(t.name, line); break;
      case 'Arr': this.ty(t.t, line); break;
      case 'Dict': this.ty(t.key, line); this.ty(t.val, line); break;
      case 'Func': t.ps.forEach(p => this.ty(p, line)); this.ty(t.ret, line); break;
    }
  }
  expr(e) {
    const line = e.line;
    if (e.k === 'Field' && e.e.k === 'Var') {
      const a = e.e.n;
      if (this.sc.mods.has(a) && !this.locals.has(a)) {
        const f = e.f;
        const r = this.moduleMember(a, f, line);
        if (r) {
          if (r.kind === 'Global' || r.kind === 'Func' || r.kind === 'Native') { for (const k of Object.keys(e)) if (k !== 'line') delete e[k]; e.k = 'Var'; e.n = r.n; }
          else this.fail(line, `'${a}.${f}' no es una constante (¿falta llamarla con paréntesis?)`);
        }
        return;
      }
    }
    switch (e.k) {
      case 'Int': case 'Float': case 'Str': case 'Bool': return;
      case 'Var': {
        const n = e.n;
        if (!this.locals.has(n)) {
          const own = this.sc.own;
          if (own) {
            if (own.globals.has(n)) { e.n = `${own.name}.${n}`; return; }
            if (own.natives.has(n)) { e.n = own.natives.get(n); return; }
            if (own.funcs.has(n)) { e.n = `${own.name}.${n}`; return; }
          }
          const r = this.sc.from.get(n);
          if (r && (r.kind === 'Global' || r.kind === 'Func' || r.kind === 'Native')) e.n = r.n;
        }
        return;
      }
      case 'Un': this.expr(e.e); return;
      case 'Bin': this.expr(e.l); this.expr(e.r); return;
      case 'Index': this.expr(e.e); this.expr(e.i); return;
      case 'Field': this.expr(e.e); return;
      case 'Arr': e.a.forEach(x => this.expr(x)); return;
      case 'Dict': for (const [k, v] of e.pairs) { this.expr(k); this.expr(v); } return;
      case 'Bind': {
        e.a.forEach(x => this.expr(x));
        const own = this.sc.own;
        if (own && own.funcs.has(e.n)) e.n = `${own.name}.${e.n}`;
        return;
      }
      case 'Lit': e.n = this.structName(e.n, line); for (const [, v] of e.fields) this.expr(v); return;
      case 'Call': {
        e.a.forEach(x => this.expr(x));
        const name = e.n;
        const i = name.indexOf('.');
        if (i >= 0) {
          const a = name.slice(0, i), f = name.slice(i + 1);
          if (this.locals.has(a)) { this.fail(line, 'solo se pueden llamar funciones por nombre'); return; }
          const r = this.moduleMember(a, f, line);
          if (r) { if (r.kind === 'Func' || r.kind === 'Native') e.n = r.n; else this.fail(line, `'${name}' no es una función`); }
          return;
        }
        if (this.locals.has(name)) return;
        const own = this.sc.own;
        if (own) {
          if (own.natives.has(name)) { e.n = own.natives.get(name); return; }
          if (own.funcs.has(name)) { e.n = `${own.name}.${name}`; return; }
        }
        const r = this.sc.from.get(name);
        if (r && (r.kind === 'Func' || r.kind === 'Native')) e.n = r.n;
        return;
      }
    }
  }
  stmts(b) { b.forEach(s => this.stmt(s)); }
  stmt(s) {
    switch (s.k) {
      case 'Let': if (s.ty) this.ty(s.ty, s.line); this.expr(s.init); break;
      case 'Assign': this.expr(s.target); this.expr(s.value); break;
      case 'Expr': this.expr(s.e); break;
      case 'If': this.expr(s.cond); this.stmts(s.then); this.stmts(s.els); break;
      case 'While': this.expr(s.cond); this.stmts(s.body); break;
      case 'Range': this.expr(s.from); this.expr(s.to); this.stmts(s.body); break;
      case 'Each': this.expr(s.iter); this.stmts(s.body); break;
      case 'Try': this.stmts(s.body); this.stmts(s.handler); break;
      case 'Return': if (s.e) this.expr(s.e); break;
    }
  }
}

function collectLocals(b, out) {
  for (const s of b) {
    switch (s.k) {
      case 'Let': if (!s.global) out.add(s.name); break;
      case 'If': collectLocals(s.then, out); collectLocals(s.els, out); break;
      case 'While': collectLocals(s.body, out); break;
      case 'Range': case 'Each': out.add(s.var); collectLocals(s.body, out); break;
      case 'Try': if (s.var != null) out.add(s.var); collectLocals(s.body, out); collectLocals(s.handler, out); break;
    }
  }
}

function rewrite(p, sc) {
  let err = null;
  const keep = e => { if (err === null) err = e; };
  for (const s of p.structs) {
    const rw = new Rw(sc, new Set());
    for (const [, t] of s.fields) rw.ty(t, s.line);
    keep(rw.err);
  }
  for (const f of p.funcs) {
    const locals = new Set(f.params.map(([n]) => n));
    collectLocals(f.body, locals);
    const rw = new Rw(sc, locals);
    for (const [, t] of f.params) rw.ty(t, f.line);
    rw.ty(f.ret, f.line);
    rw.stmts(f.body);
    keep(rw.err);
  }
  const locals = new Set();
  collectLocals(p.stmts, locals);
  const rw = new Rw(sc, locals);
  rw.stmts(p.stmts);
  keep(rw.err);
  if (err !== null) throw new SbError(err);
}

function shiftExpr(e, b) {
  e.line += b;
  switch (e.k) {
    case 'Un': case 'Field': shiftExpr(e.e, b); break;
    case 'Bin': shiftExpr(e.l, b); shiftExpr(e.r, b); break;
    case 'Index': shiftExpr(e.e, b); shiftExpr(e.i, b); break;
    case 'Call': case 'Arr': case 'Bind': e.a.forEach(x => shiftExpr(x, b)); break;
    case 'Lit': for (const [, x] of e.fields) shiftExpr(x, b); break;
    case 'Dict': for (const [k, v] of e.pairs) { shiftExpr(k, b); shiftExpr(v, b); } break;
  }
}
function shiftStmts(ss, b) {
  for (const s of ss) {
    switch (s.k) {
      case 'Let': s.line += b; shiftExpr(s.init, b); break;
      case 'Assign': s.line += b; shiftExpr(s.target, b); shiftExpr(s.value, b); break;
      case 'Expr': shiftExpr(s.e, b); break;
      case 'If': shiftExpr(s.cond, b); shiftStmts(s.then, b); shiftStmts(s.els, b); break;
      case 'While': shiftExpr(s.cond, b); shiftStmts(s.body, b); break;
      case 'Range': shiftExpr(s.from, b); shiftExpr(s.to, b); shiftStmts(s.body, b); break;
      case 'Each': shiftExpr(s.iter, b); shiftStmts(s.body, b); break;
      case 'Try': shiftStmts(s.body, b); shiftStmts(s.handler, b); break;
      case 'Return': s.line += b; if (s.e) shiftExpr(s.e, b); break;
      case 'Break': case 'Continue': s.line += b; break;
    }
  }
}
function shiftProgram(p, b) {
  for (const s of p.structs) s.line += b;
  for (const f of p.funcs) { f.line += b; shiftStmts(f.body, b); }
  shiftStmts(p.stmts, b);
}

const tyOf = c => ({ i: A.TInt, f: A.TFloat, b: A.TBool, s: A.TStr }[c] || A.TVoid);
const typesOfNative = b => { const [ps, r] = NATIVES[b]; return [[...ps].map(tyOf), tyOf(r)]; };

class Linker {
  constructor(sources, loader) { this.sources = sources || {}; this.loader = loader || null; this.mods = new Map(); this.structs = []; this.funcs = []; this.stmts = []; this.loading = []; this.sigs = new Map(); }
  source(name) {
    if (Object.prototype.hasOwnProperty.call(this.sources, name)) return this.sources[name];
    if (this.loader) { const t = this.loader(name); if (typeof t === 'string') return t; }
    return LIB[name] !== undefined ? LIB[name] : null;
  }
  reserved(n) { return BUILTINS.includes(n) || STR_FUNCS.includes(n); }
  scopeFor(imports, ctx) {
    const mods = new Map(), from = new Map();
    for (const im of imports) {
      this.load(im.module, im.line, ctx);
      const m = this.mods.get(im.module);
      if (!im.names || im.names.length === 0) {
        const a = im.alias != null ? im.alias : im.module;
        const prev = mods.get(a);
        if (prev !== undefined && prev !== im.module) throw new SbError(`${ctx}línea ${im.line}: el nombre '${a}' ya se usa para el módulo '${prev}'`);
        mods.set(a, im.module);
      } else {
        for (const [n, alias] of im.names) {
          const r = m.member(n);
          if (!r) throw new SbError(`${ctx}línea ${im.line}: el módulo '${im.module}' no tiene '${n}'`);
          const local = alias != null ? alias : n;
          if (from.has(local)) throw new SbError(`${ctx}línea ${im.line}: el nombre '${local}' está importado dos veces`);
          from.set(local, r);
        }
      }
    }
    return [mods, from];
  }
  load(name, line, ctx) {
    if (this.mods.has(name)) return;
    if (this.loading.includes(name)) throw new SbError(`${ctx}línea ${line}: importación circular: ${[...this.loading, name].join(' -> ')}`);
    const src = this.source(name);
    if (src === null) throw new SbError(`${ctx}línea ${line}: no encuentro el módulo '${name}'`);
    const mctx = `módulo '${name}': `;
    let prog;
    try { const l = lex(src); prog = new Parser(l.toks).program(); } catch (e) { if (e instanceof SbError) throw new SbError(mctx + e.message); throw e; }
    capture.lift(prog);
    for (const s of prog.stmts) if (!(s.k === 'Let' && s.global)) throw new SbError(`${mctx}un módulo solo puede declarar funciones, structs y \`global let\`/\`global var\``);
    this.loading.push(name);
    let parts;
    try { parts = this.scopeFor(prog.imports, mctx); } finally { this.loading.pop(); }
    const [mods, from] = parts;
    const me = new Module(name);
    for (const st of prog.structs) me.structs.add(st.name);
    for (const f of prog.funcs) {
      if (f.native == null && this.reserved(f.name)) throw new SbError(`${mctx}línea ${f.line}: '${f.name}' es un nombre reservado del lenguaje`);
      if (f.native != null) {
        const b = f.native;
        const known = b.includes('.') ? Object.prototype.hasOwnProperty.call(NATIVES, b) : this.reserved(b);
        if (!known) throw new SbError(`${mctx}línea ${f.line}: @native("${b}") no es una función incorporada`);
        me.natives.set(f.name, b);
        this.sigs.set(b, [f.params.map(([, t]) => t), f.ret]);
      } else me.funcs.add(f.name);
    }
    for (const s of prog.stmts) if (s.k === 'Let') me.globals.add(s.name);
    for (const f of prog.funcs) if (f.native != null && f.body.length) throw new SbError(`${mctx}línea ${f.line}: una función @native no lleva cuerpo`);
    rewrite(prog, { mods, from, own: me, all: this.mods, ctx: mctx });
    MODS.push(`${name}.sb`);
    const base = MODS.length * 1000000;
    shiftProgram(prog, base);
    for (const st of prog.structs) { st.name = `${name}.${st.name}`; this.structs.push(st); }
    for (const f of prog.funcs) { if (f.native != null) continue; f.name = `${name}.${f.name}`; this.funcs.push(f); }
    for (const s of prog.stmts) { if (s.k === 'Let') s.name = `${name}.${s.name}`; this.stmts.push(s); }
    this.mods.set(name, me);
  }
}

const GAME_NAMES = ['frame', 'secs', 'pressed', 'hit_point_rect', 'hit_rect', 'hit_circle', 'hit_circle_rect', 'clamp', 'sign', 'sprite_frame', 'anim_frame', 'sprite_cell', 'beep', 'boom', 'coin', 'tilemap_draw', 'tile_at'];
const SPK3D_N = ['decir', 'decir_a', 'elegir', 'aviso', 'sonido', 'esperar', 'azar', 'guardar', 'leer', 'guardar_txt', 'leer_txt', 'dar', 'dar_n', 'quitar', 'quitar_n', 'tiene', 'cuenta', 'abrir', 'cerrar', 'ir', 'poner', 'suelo', 'aparecer', 'aparecer_ex', 'quitar_cosa', 'curar', 'dar_arma', 'batalla', 'descansar', 'al_empezar', 'al_matar'];
const SPK3D_M = ['al_entrar', 'al_salir', 'al_hablar', 'al_recoger'];

// opts: { sources: {mod: código} (módulos del usuario), loadSource: nombre => código|null (alternativa perezosa), spk3dScript: bool }
function link(main, opts = {}) {
  MODS = [];
  const lk = new Linker(opts.sources, opts.loadSource);
  const imports = main.imports.slice();
  main.imports = [];
  const boundName = (name) => imports.some(i => i.alias === name || i.module === name || i.names.some(([a, b]) => (b != null ? b : a) === name));
  const boundNm = (name) => imports.some(i => i.alias === name || i.names.some(([a, b]) => (b != null ? b : a) === name));
  const ownDef = (name, globals) => main.funcs.some(f => f.name === name) || (globals && main.stmts.some(s => s.k === 'Let' && s.global && s.name === name));
  for (const [module, name] of [['net', 'download'], ['err', 'fail']]) {
    if (!boundName(name) && !ownDef(name, true)) imports.push({ module, alias: null, names: [[name, null]], line: 0 });
  }
  {
    const used = new Set();
    const note = e => { if (e.k === 'Call') used.add(e.n); };
    hof.forExprs(main.stmts, note);
    for (const f of main.funcs) hof.forExprs(f.body, note);
    for (const name of GAME_NAMES) {
      if (!used.has(name)) continue;
      if (!boundNm(name) && !ownDef(name, true)) imports.push({ module: 'game', alias: null, names: [[name, null]], line: 0 });
    }
  }
  if (opts.spk3dScript) {
    for (const name of [...SPK3D_N, ...SPK3D_M, 'cada']) {
      if (!boundNm(name) && !ownDef(name, false)) imports.push({ module: 'spk3d', alias: null, names: [[name, null]], line: 0 });
    }
  }
  const [mods, from] = lk.scopeFor(imports, '');
  const defined = new Set();
  main.funcs.forEach(f => defined.add(f.name));
  main.structs.forEach(s => defined.add(s.name));
  main.stmts.forEach(s => { if (s.k === 'Let' && s.global) defined.add(s.name); });
  for (const n of [...mods.keys(), ...from.keys()]) {
    if (defined.has(n)) {
      const im = imports.find(i => i.alias === n || i.module === n || i.names.some(([a, b]) => (b != null ? b : a) === n));
      throw new SbError(`línea ${im ? im.line : 0}: el nombre '${n}' importado choca con una definición del programa`);
    }
  }
  rewrite(main, { mods, from, own: null, all: lk.mods, ctx: '' });
  const out = { imports: [], structs: [...lk.structs, ...main.structs], funcs: [...lk.funcs, ...main.funcs], stmts: [...lk.stmts, ...main.stmts] };
  hof.specialize(out, lk.sigs, at);
  return out;
}
module.exports = { link, at, typesOfNative };

};
defs["./parser"] = function (module, exports, require) {
'use strict';
// Port de src/parser.rs
const { lex, SbError } = require('./lexer');
const A = require('./ast');
const forms = require('./forms');

const PREC = { '||': 1, '&&': 2, '==': 3, '!=': 3, '<': 4, '>': 4, '<=': 4, '>=': 4, '+': 5, '-': 5, '*': 6, '/': 6, '%': 6 };
const E = (k, line, props) => Object.assign({ k, line }, props);
const isUpper = c => c !== undefined && c !== '' && c.toLowerCase() !== c.toUpperCase() && c === c.toUpperCase();

class Parser {
  constructor(t) { this.t = t; this.p = 0; this.noStruct = false; this.lifted = []; this.nlam = 0; }
  peek() { return this.t[Math.min(this.p, this.t.length - 1)]; }
  at(n) { return this.t[Math.min(this.p + n, this.t.length - 1)]; }
  next() { const t = this.peek(); if (this.p < this.t.length - 1) this.p++; return t; }
  isSym(s) { const t = this.peek(); return t.kind === 'Sym' && t.text === s; }
  isKw(s) { const t = this.peek(); return t.kind === 'Kw' && t.text === s; }
  eatSym(s) { if (this.isSym(s)) { this.next(); return true; } return false; }
  err(m) {
    const t = this.peek();
    const found = t.kind === 'Eof' ? 'fin de archivo' : t.text;
    return new SbError(`línea ${t.line}: ${m} (encontrado '${found}')`);
  }
  expectSym(s) { if (this.isSym(s)) return this.next(); throw this.err(`se esperaba '${s}'`); }
  ident() { if (this.peek().kind === 'Ident') return this.next().text; throw this.err('se esperaba un nombre'); }

  program() {
    const prog = { imports: [], structs: [], funcs: [], stmts: [], form: null };
    while (this.peek().kind !== 'Eof') {
      if (this.isKw('struct')) prog.structs.push(this.structDef());
      else if (this.isImport()) this.importStmt(prog.imports);
      else if (this.isFormLine(!!prog.form)) this.formLine(prog);
      else if (this.isSym('@')) {
        this.next();
        const name = this.ident();
        if (name === 'native') {
          this.expectSym('(');
          if (this.peek().kind !== 'Str') throw this.err('se esperaba el nombre de la función incorporada entre comillas');
          const target = this.next().text;
          this.expectSym(')');
          if (!this.isKw('func')) throw this.err("se esperaba 'func' después de @native(...)");
          const f = this.funcDef(); f.native = target; prog.funcs.push(f);
          continue;
        }
        if (name !== 'memo') throw this.err('decorador no soportado (solo @memo y @native)');
        if (!this.isKw('func')) throw this.err("se esperaba 'func' después de @memo");
        const f = this.funcDef(); f.memo = true; prog.funcs.push(f);
      }
      else if (this.isKw('func') && this.at(1).kind === 'Ident') prog.funcs.push(this.funcDef());
      else if (this.isKw('global')) {
        const gline = this.next().line;
        if (!(this.isKw('let') || this.isKw('var'))) throw this.err("se esperaba 'let' o 'var' después de 'global'");
        const mutable = this.next().text === 'var';
        let ty = this.typedDecl() ? this.ty() : null;
        const name = this.ident();
        if (ty === null && this.eatSym(':')) ty = this.ty();
        this.expectSym('=');
        const init = this.expr(0);
        prog.stmts.push({ k: 'Let', name, ty, mutable, global: true, init, line: gline });
      }
      else { const s = this.stmt(), c = this.windowOptions(s); prog.stmts.push(s, ...c); }
    }
    prog.funcs.push(...this.lifted); this.lifted = [];
    return prog;
  }

  typedDecl() {
    return this.isSym('[') || this.isSym('{') || (this.isKw('func') && this.at(1).kind === 'Sym' && this.at(1).text === '(')
      || (this.peek().kind === 'Ident' && (this.at(1).kind === 'Ident'
        || (this.at(1).kind === 'Sym' && this.at(1).text === '.' && this.at(2).kind === 'Ident' && this.at(3).kind === 'Ident')));
  }

  // `form "Título" 390 350` y las líneas de controles (contextuales)
  isFormLine(inForm) {
    const t = this.peek(), n = this.at(1);
    if (t.kind !== 'Ident') return false;
    if ((t.text === 'window' || t.text === 'form') && n.line === t.line && n.kind === 'Str') return true;
    // dentro de un formulario: `button ok "Ok"`, `button "Ok"`, `textbox 16 40` o solo `textbox`
    return inForm && forms.kindOf(t.text) !== null && (n.line !== t.line || ['Eof', 'Ident', 'Str', 'Int'].includes(n.kind));
  }

  lineInts(line) {
    const v = [];
    while (this.peek().line === line && this.peek().kind === 'Int') {
      v.push(Number(this.next().text));
      if (this.isSym(',') && this.peek().line === line) this.next();
    }
    return v;
  }

  formLine(prog) {
    const t = this.next(), line = t.line;
    if (t.text === 'form' || t.text === 'window') {
      if (prog.form) throw new SbError(`línea ${line}: solo puede haber un 'window' o 'form'`);
      const title = this.next().text;
      if (this.isSym(',') && this.peek().line === line) this.next();
      const n = this.lineInts(line);
      if (n.length !== 0 && n.length !== 2) throw new SbError(`línea ${line}: se esperaba: window "Título" ancho alto`);
      let dark = false, center = false, svg = false;
      while (this.peek().line === line && this.peek().kind === 'Ident' && ['dark', 'center', 'svg'].includes(this.peek().text)) {
        const o = this.next().text;
        if (o === 'dark') dark = true; else if (o === 'svg') svg = true; else center = true;
      }
      prog.form = { title, size: n.length ? n : null, dark, center, svg, controls: [] };
    } else {
      const kind = forms.kindOf(t.text);
      // sin nombre, el control se llama como su tipo: button, button2, button3…
      let name;
      if (this.peek().line === line && this.peek().kind === 'Ident' && !(kind === 'timer' && this.peek().text === 'off')) name = this.next().text;
      else {
        name = t.text;
        for (let i = 2; prog.form.controls.some(c => c.name === name); i++) name = t.text + i;
      }
      const c = forms.control(kind, name, line);
      if (kind === 'label' || kind === 'button' || kind === 'checkbox') c.text = name;
      if (this.peek().line === line && this.peek().kind === 'Str') c.text = this.next().text;
      if (kind === 'slider' && this.peek().line === line && this.at(1).text === '..') {
        const lo = Number(this.next().text) || 0;
        this.next();
        if (this.peek().kind !== 'Int') throw this.err('se esperaba el máximo del slider (0..100)');
        const hi = Number(this.next().text);
        let val = lo;
        if (this.peek().line === line && this.eatSym('=')) val = Number(this.next().text) || lo;
        c.range = [lo, hi, val];
      }
      const n = this.lineInts(line);
      if (kind === 'timer') {
        if (n.length > 1) throw new SbError(`línea ${line}: se esperaba: timer Nombre milisegundos [off]`);
        if (n.length) c.interval = n[0];
        if (this.peek().line === line && this.peek().kind === 'Ident' && this.peek().text === 'off') { this.next(); c.enabled = false; }
      } else if (n.length === 2) c.pos = n;
      else if (n.length === 4) { c.pos = n.slice(0, 2); c.size = n.slice(2); }
      else if (n.length) throw new SbError(`línea ${line}: se esperaba: x y   o   x y ancho alto`);
      prog.form.controls.push(c);
    }
    if (this.peek().kind !== 'Eof' && this.peek().line === line) throw this.err('sobra texto en la línea del formulario');
  }

  isImport() {
    const t = this.peek();
    return t.kind === 'Ident'
      && ((t.text === 'import' && this.at(1).kind === 'Ident' && this.at(1).line === t.line)
        || (t.text === 'from' && this.at(1).kind === 'Ident' && this.at(2).kind === 'Ident' && this.at(2).text === 'import'));
  }

  importStmt(out) {
    const line = this.peek().line;
    const from = this.next().text === 'from';
    if (from) {
      const module = this.ident();
      this.next();
      const names = [];
      while (this.peek().kind === 'Ident' && this.peek().line === line) {
        const n = this.ident();
        let alias = null;
        if (this.peek().kind === 'Ident' && this.peek().text === 'as' && this.at(1).kind === 'Ident') { this.next(); alias = this.ident(); }
        names.push([n, alias]);
        this.eatSym(',');
      }
      if (names.length === 0) throw this.err("se esperaba al menos un nombre después de 'import'");
      out.push({ module, alias: null, names, line });
      return;
    }
    let first = true;
    while (this.peek().kind === 'Ident' && this.peek().line === line) {
      const module = this.ident();
      let alias = null;
      if (this.peek().kind === 'Ident' && this.peek().text === 'as' && this.at(1).kind === 'Ident' && this.at(1).line === line) {
        if (!first) throw this.err("con 'as' solo se puede importar un módulo por línea");
        this.next();
        alias = this.ident();
      }
      if (alias !== null && !first) throw this.err("con 'as' solo se puede importar un módulo por línea");
      if (alias !== null && this.peek().kind === 'Ident' && this.peek().line === line) throw this.err("con 'as' solo se puede importar un módulo por línea");
      out.push({ module, alias, names: [], line });
      first = false;
    }
  }

  ty() {
    if (this.isKw('func') && this.at(1).kind === 'Sym' && this.at(1).text === '(') {
      this.next(); this.next();
      const ps = [];
      while (!this.isSym(')')) {
        if (this.peek().kind === 'Eof') throw this.err('tipo fn sin cerrar');
        ps.push(this.ty());
        this.eatSym(',');
      }
      this.next();
      const r = this.eatSym('->') ? this.ty() : A.TVoid;
      return A.tFunc(ps, r);
    }
    if (this.eatSym('[')) { const t = this.ty(); this.expectSym(']'); return A.tArr(t); }
    if (this.eatSym('{')) {
      const k = this.ty();
      if (k.k !== 'Str' && k.k !== 'Int') throw this.err('la clave de un diccionario debe ser string o int');
      this.expectSym(':');
      const v = this.ty();
      this.expectSym('}');
      return A.tDict(k, v);
    }
    let n = this.ident();
    if (this.isSym('.') && this.at(1).kind === 'Ident') { this.next(); n = `${n}.${this.ident()}`; }
    switch (n) {
      case 'int': return A.TInt; case 'float': return A.TFloat; case 'string': case 'str': return A.TStr;
      case 'bool': return A.TBool; case 'json': return A.TJson;
      default: return A.tStruct(n);
    }
  }

  structDef() {
    const line = this.next().line;
    const name = this.ident();
    this.expectSym('{');
    const fields = [];
    while (!this.isSym('}')) {
      if (this.peek().kind === 'Eof') throw this.err('struct sin cerrar');
      const t = this.ty();
      const n = this.ident();
      this.eatSym(',');
      fields.push([n, t]);
    }
    this.next();
    return { name, fields, line };
  }

  funcDef() {
    const line = this.next().line;
    let name = this.ident();
    // evento de un control: `fn boton.click { }` es lo mismo que `func boton_Click() { }`
    const event = this.eatSym('.');
    if (event) {
      const ev = this.ident();
      const kind = { click: 'Click', change: 'Change', tick: 'Timer', timer: 'Timer', load: 'Load' }[ev.toLowerCase()];
      if (typeof kind !== 'string') throw new SbError(`línea ${line}: evento desconocido '.${ev}' (hay click, change, tick y load)`);
      name = kind === 'Load' && ['window', 'form'].includes(name.toLowerCase()) ? 'Form_Load' : `${name}_${kind}`;
    }
    // en un evento los paréntesis vacíos son opcionales
    if (event && this.isSym('{')) return { name, params: [], ret: A.TVoid, body: this.block(), memo: false, native: null, line };
    this.expectSym('(');
    const params = [];
    while (!this.isSym(')')) {
      if (this.peek().kind === 'Eof') throw this.err('parámetros sin cerrar');
      const t = this.ty();
      const n = this.ident();
      this.eatSym(',');
      params.push([n, t]);
    }
    this.next();
    const ret = this.eatSym('->') ? this.ty() : A.TVoid;
    const body = this.isSym('{') ? this.block() : [];
    return { name, params, ret, body, memo: false, native: null, line };
  }

  block() {
    this.expectSym('{');
    const saved = this.noStruct; this.noStruct = false;
    const v = [];
    while (!this.isSym('}')) {
      if (this.peek().kind === 'Eof') throw this.err("falta '}'");
      const s = this.stmt(), c = this.windowOptions(s);
      v.push(s, ...c);
    }
    this.next();
    this.noStruct = saved;
    return v;
  }

  // `window("Título", 420, 440, center, svg)` (o `ui.window(...)`, o con las opciones detrás del paréntesis):
  // quita las opciones y añade un `ui_theme("…")` por cada una (parser.rs window_options)
  windowOptions(s) {
    const e = s.k === 'Expr' ? s.e : null;
    if (!e || e.k !== 'Call' || (e.n !== 'window' && !e.n.endsWith('.window'))) return [];
    const known = w => w === 'center' || w === 'svg';
    const word = a => a.k === 'Var' ? (a.name ?? a.v ?? a.n) : a.k === 'Str' ? a.v : null;
    const opts = [];
    while (e.a.length > 3 && known(word(e.a[e.a.length - 1]))) { const a = e.a.pop(); opts.unshift([word(a), a.line]); }
    while (this.peek().kind === 'Ident' && known(this.peek().text) && this.p > 0 && this.peek().line === this.t[this.p - 1].line) {
      const t = this.next();
      opts.push([t.text, t.line]);
      if (this.isSym(',') && this.peek().line === t.line) this.next();
    }
    return opts.map(([v, line]) => ({ k: 'Expr', e: E('Call', line, { n: 'ui_theme', a: [E('Str', line, { v })] }) }));
  }

  cond() {
    const saved = this.noStruct; this.noStruct = true;
    try { return this.expr(0); } finally { this.noStruct = saved; }
  }

  stmt() {
    const line = this.peek().line;
    if (this.isKw('let') || this.isKw('var')) {
      const mutable = this.next().text === 'var';
      let ty = this.typedDecl() ? this.ty() : null;
      const name = this.ident();
      if (ty === null && this.eatSym(':')) ty = this.ty();
      this.expectSym('=');
      const init = this.expr(0);
      return { k: 'Let', name, ty, mutable, global: false, init, line };
    }
    if (this.isKw('if')) {
      this.next();
      const cond = this.cond();
      const then = this.block();
      let els = [];
      if (this.isKw('else')) {
        this.next();
        els = this.isKw('if') ? [this.stmt()] : this.block();
      }
      return { k: 'If', cond, then, els };
    }
    if (this.peek().kind === 'Ident' && this.peek().text === 'loop' && (() => { const n = this.t[Math.min(this.p + 1, this.t.length - 1)]; return n.kind === 'Sym' && n.text === '{'; })()) {
      const l = this.peek().line;
      this.next();
      const body = this.block();
      return { k: 'While', cond: E('Bool', l, { v: true }), body };
    }
    if (this.isKw('while')) {
      this.next();
      const cond = this.cond();
      const body = this.block();
      return { k: 'While', cond, body };
    }
    if (this.isKw('for')) {
      this.next();
      const v = this.ident();
      const var2 = this.eatSym(',') ? this.ident() : null;
      if (!this.isKw('in')) throw this.err("se esperaba 'in'");
      this.next();
      const a = this.cond();
      if (var2 !== null) {
        const tmp = `it$${this.nlam}`;
        this.nlam++;
        const tv = l => E('Var', l, { n: tmp });
        const body = this.block();
        const get = E('Index', line, { e: tv(line), i: E('Var', line, { n: v }) });
        body.unshift({ k: 'Let', name: var2, ty: null, mutable: false, global: false, init: get, line });
        const each = { k: 'Each', var: v, iter: tv(line), body };
        const bind = { k: 'Let', name: tmp, ty: null, mutable: false, global: false, init: a, line };
        return { k: 'If', cond: E('Bool', line, { v: true }), then: [bind, each], els: [] };
      }
      if (this.eatSym('..')) {
        const b = this.cond();
        const body = this.block();
        return { k: 'Range', var: v, from: a, to: b, body };
      }
      const body = this.block();
      return { k: 'Each', var: v, iter: a, body };
    }
    if (this.isKw('try')) {
      this.next();
      const body = this.block();
      if (!this.isKw('catch')) throw this.err("se esperaba 'catch' después de 'try { ... }'");
      this.next();
      const v = this.isSym('{') ? null : this.ident();
      const handler = this.block();
      return { k: 'Try', body, var: v, handler };
    }
    if (this.isKw('return')) {
      this.next();
      if (this.peek().line !== line || this.isSym('}') || this.peek().kind === 'Eof') return { k: 'Return', e: null, line };
      const e = this.expr(0);
      return { k: 'Return', e, line };
    }
    if (this.isKw('break')) { this.next(); return { k: 'Break', line }; }
    if (this.isKw('continue')) { this.next(); return { k: 'Continue', line }; }
    // `++x` / `--x` como sentencia
    const prefix = this.isSym('++') ? '+=' : this.isSym('--') ? '-=' : null;
    if (prefix) this.next();
    const e = this.expr(0);
    // `x++` / `x--` (en la misma línea): lo mismo que `x += 1` / `x -= 1`
    let step = prefix;
    if (!step && this.peek().line === line) {
      step = this.isSym('++') ? '+=' : this.isSym('--') ? '-=' : null;
      if (step) this.next();
    }
    // `push(lista, x)` suelto modifica la lista: es `lista = push(lista, x)`
    if (!step && e.k === 'Call' && e.n === 'push' && e.a.length === 2 && ['Var', 'Field', 'Index'].includes(e.a[0].k))
      return { k: 'Assign', target: structuredClone(e.a[0]), op: '=', value: e, line };
    for (const op of ['=', '+=', '-=', '*=', '/=', '%=']) {
      if (step === op || (!step && this.isSym(op))) {
        let value;
        if (step) value = E('Int', line, { v: 1n });
        else { this.next(); value = this.expr(0); }
        if (op === '=' && e.k === 'Field' && e.e.k === 'Var' && ['Enabled', 'Visible', 'Left', 'Top', 'Width', 'Height', 'BackColor', 'ForeColor', 'FontSize'].includes(e.f))   // Button1.Enabled = false → ui_set(Button1, "enabled", str(false))
          return { k: 'Expr', e: E('Call', line, { n: 'ui_set', a: [e.e, E('Str', line, { v: e.f.toLowerCase() }), E('Call', line, { n: 'str', a: [value] })] }) };
        // Slider1.Value = 5 / Check1.Checked = true → ui_set(x, "value" | "checked", str(v))
        const set = e.k === 'Call' && e.a.length === 1 ? { ui_value: 'value', ui_checked: 'checked' }[e.n] : undefined;
        if (set) {
          const v = op === '=' ? value : E('Bin', line, { op: op[0], l: e, r: value });
          return { k: 'Expr', e: E('Call', line, { n: 'ui_set', a: [e.a[0], E('Str', line, { v: set }), E('Call', line, { n: 'str', a: [v] })] }) };
        }
        if (e.k === 'Call' && e.n === 'ui_get_text' && e.a.length === 1) return { k: 'Expr', e: E('Call', line, { n: 'ui_set_text', a: [e.a[0], op === '=' ? value : E('Bin', line, { op: op[0], l: e, r: value })] }) };   // Label1.Caption = "x" / += "x"
        return { k: 'Assign', target: e, op, value, line };
      }
    }
    return { k: 'Expr', e };
  }

  expr(min) {
    let l = this.unary();
    for (;;) {
      const t = this.peek();
      if (t.kind !== 'Sym') break;
      const p = PREC[t.text];
      if (p === undefined) break;
      if (p < min) break;
      const op = t.text, line = t.line;
      this.next();
      const r = this.expr(p + 1);
      l = E('Bin', line, { op, l, r });
    }
    if (min === 0) {
      while (this.isSym('|') || this.isSym('|>')) {
        const line = this.next().line;
        const r = this.postfix();
        if (r.k === 'Var') {
          if (this.isSym('->') && this.at(1).kind === 'Sym' && this.at(1).text === '{') {
            this.next(); this.next();
            const saved = this.noStruct; this.noStruct = false;
            const body = this.expr(0);
            this.noStruct = saved;
            this.expectSym('}');
            l = E('Call', line, { n: r.n, a: [l, body] });
            continue;
          }
        }
        if (r.k === 'Call') { r.a.unshift(l); l = E('Call', line, { n: r.n, a: r.a }); }
        else if (r.k === 'Var') l = E('Call', line, { n: r.n, a: [l] });
        else if (r.k === 'Field' && r.e.k === 'Var') l = E('Call', line, { n: `${r.e.n}.${r.f}`, a: [l] });
        else throw new SbError(`línea ${line}: a la derecha de \`|\` debe ir una función (\`x | f\`, \`x | f(a)\`)`);
      }
    }
    return l;
  }

  unary() {
    if (this.isSym('-') || this.isSym('!')) {
      const t = this.next();
      const e = this.unary();
      return E('Un', t.line, { op: t.text, e });
    }
    return this.postfix();
  }

  args(close) {
    const saved = this.noStruct; this.noStruct = false;
    const v = [];
    while (!this.isSym(close)) {
      if (this.peek().kind === 'Eof') throw this.err(`falta '${close}'`);
      v.push(this.expr(0));
      if (!this.eatSym(',') && !this.isSym(close)) throw this.err(`se esperaba ',' o '${close}'`);
    }
    this.next();
    this.noStruct = saved;
    return v;
  }

  postfix() {
    let e = this.primary();
    for (;;) {
      const same = this.peek().line === this.t[Math.max(this.p - 1, 0)].line;
      const line = e.line;
      if (this.isSym('(') && same) {
        let name;
        if (e.k === 'Var') name = e.n;
        else if (e.k === 'Field' && e.e.k === 'Var') name = `${e.e.n}.${e.f}`;
        else throw this.err('solo se pueden llamar funciones por nombre');
        this.next();
        const a = this.args(')');
        e = E('Call', line, { n: name, a });
      } else if (this.isSym('.')) {
        this.next();
        const f = this.ident();
        const uiGet = e.k === 'Var' ? { Caption: 'ui_get_text', Text: 'ui_get_text', Checked: 'ui_checked', Value: 'ui_value' }[f] : null;   // Label1.Caption → ui_get_text(Label1)
        e = uiGet ? E('Call', line, { n: uiGet, a: [e] }) : E('Field', line, { e, f });
      } else if (this.isSym('[') && same) {
        this.next();
        const saved = this.noStruct; this.noStruct = false;
        const i = this.expr(0);
        this.noStruct = saved;
        this.expectSym(']');
        e = E('Index', line, { e, i });
      } else break;
    }
    return e;
  }

  static interp(text, line) {
    const parts = [];
    let lit = '';
    const it = Array.from(text);
    for (let q = 0; q < it.length;) {
      const ch = it[q++];
      if (ch !== '\u0001') { lit += ch; continue; }
      if (lit !== '') { parts.push(E('Str', line, { v: lit })); lit = ''; }
      let src = '';
      while (q < it.length) { const x = it[q++]; if (x === '\u0002') break; src += x; }
      const bad = m => { const i = m.indexOf(': '); return new SbError(`línea ${line}: interpolación no válida: ${i >= 0 ? m.slice(i + 2) : m}`); };
      let toks;
      try { toks = lex(src).toks; } catch (e) { if (e instanceof SbError) throw bad(e.message); throw e; }
      for (const t of toks) t.line = line;
      const sub = new Parser(toks);
      let e;
      try { e = sub.expr(0); } catch (er) { if (er instanceof SbError) throw bad(er.message); throw er; }
      if (sub.peek().kind !== 'Eof') throw new SbError(`línea ${line}: interpolación no válida: sobra '${sub.peek().text}' en #{${src.trim()}}`);
      parts.push(E('Call', line, { n: 'str', a: [e] }));
    }
    if (lit !== '') parts.push(E('Str', line, { v: lit }));
    let acc = parts.length ? parts[0] : E('Str', line, { v: '' });
    for (let j = 1; j < parts.length; j++) acc = E('Bin', line, { op: '+', l: acc, r: parts[j] });
    return acc;
  }

  primary() {
    const t = this.peek();
    const line = t.line;
    switch (t.kind) {
      case 'Int': {
        this.next();
        const v = BigInt(t.text);
        if (v > 9223372036854775807n) throw new SbError(`línea ${line}: entero demasiado grande`);
        return E('Int', line, { v });
      }
      case 'Float': this.next(); return E('Float', line, { v: parseFloat(t.text) || 0 });
      case 'Str': this.next(); return E('Str', line, { v: t.text });
      case 'IStr': this.next(); return Parser.interp(t.text, line);
      case 'Kw':
        if (t.text === 'true' || t.text === 'false') { this.next(); return E('Bool', line, { v: t.text === 'true' }); }
        if (t.text === 'func' && this.at(1).kind === 'Sym' && this.at(1).text === '(') {
          this.next(); this.next();
          const params = [];
          while (!this.isSym(')')) {
            if (this.peek().kind === 'Eof') throw this.err('parámetros sin cerrar');
            const ty = this.ty();
            const n = this.ident();
            this.eatSym(',');
            params.push([n, ty]);
          }
          this.next();
          const ret = this.eatSym('->') ? this.ty() : A.TVoid;
          let body;
          if (this.eatSym('=>')) {
            const l = this.peek().line;
            const e = this.expr(0);
            body = ret.k === 'Void' ? [{ k: 'Expr', e }] : [{ k: 'Return', e, line: l }];
          } else body = this.block();
          this.nlam++;
          const name = `lambda$${this.nlam}`;
          this.lifted.push({ name, params, ret, body, memo: false, native: null, line });
          return E('Var', line, { n: name });
        }
        break;
      case 'Ident': {
        this.next();
        let tname = t.text;
        if (this.isSym('.') && this.at(1).kind === 'Ident' && this.at(2).kind === 'Sym' && this.at(2).text === '{'
          && isUpper(Array.from(this.at(1).text)[0]) && !this.noStruct) {
          this.next();
          tname = `${tname}.${this.ident()}`;
        }
        const last = tname.split('.').pop();
        const upper = isUpper(Array.from(last)[0]);
        if (upper && this.isSym('{') && !this.noStruct) {
          this.next();
          const saved = this.noStruct; this.noStruct = false;
          const fields = [];
          while (!this.isSym('}')) {
            if (this.peek().kind === 'Eof') throw this.err("falta '}'");
            const n = this.ident();
            this.expectSym(':');
            const v = this.expr(0);
            this.eatSym(',');
            fields.push([n, v]);
          }
          this.next();
          this.noStruct = saved;
          return E('Lit', line, { n: tname, fields });
        }
        return E('Var', line, { n: t.text });
      }
      case 'Sym':
        if (t.text === '(') {
          this.next();
          const saved = this.noStruct; this.noStruct = false;
          const e = this.expr(0);
          this.noStruct = saved;
          this.expectSym(')');
          return e;
        }
        if (t.text === '[') { this.next(); return E('Arr', line, { a: this.args(']') }); }
        if (t.text === '{') {
          this.next();
          const saved = this.noStruct; this.noStruct = false;
          const v = [];
          while (!this.isSym('}')) {
            if (this.peek().kind === 'Eof') throw this.err("falta '}' en el diccionario");
            const k = this.expr(0);
            this.expectSym(':');
            const x = this.expr(0);
            v.push([k, x]);
            if (!this.eatSym(',') && !this.isSym('}')) throw this.err("se esperaba ',' o '}'");
          }
          this.next();
          this.noStruct = saved;
          return E('Dict', line, { pairs: v });
        }
        break;
    }
    throw this.err('expresión no válida');
  }
}

function parse(src) {
  const { toks, crates, rsBlocks } = lex(src);
  const prog = new Parser(toks).program();
  prog.crates = crates; prog.rsBlocks = rsBlocks;
  return prog;
}
module.exports = { Parser, parse };

};
defs["./runtime_data"] = function (module, exports, require) {
'use strict';
// GENERADO por tools/gen_runtime.js
module.exports = {"RUNTIME":"// ---- runtime de spk para JavaScript/TypeScript (lo añade `spk ts|js|html`; no lo edites en el archivo generado) ----\n// int = bigint (64 bits con comprobación de desbordamiento), float = number, string, boolean, array = Array, dict = Map, struct = clase.\nconst SB_WEB = typeof document !== 'undefined';\nconst SB_FS = (!SB_WEB && typeof require !== 'undefined') ? require('fs') : null;\nconst SB_MIN = -(2n ** 63n), SB_MAX = 2n ** 63n - 1n;\nclass SbError extends Error { constructor(msg, noLine) { super(msg); this.noLine = !!noLine; } }\nclass SbExit { constructor(code) { this.code = code; } }\nconst sb_lineNames = new Map();\nconst sb_at = l => sb_lineNames.get(l) ?? ('línea ' + l);\nlet sb_buf = [], sb_buflen = 0;\nfunction sb_write(s) {\n  if (SB_WEB) { const e = document.getElementById('spork-console'); if (e) { e.append(document.createTextNode(s)); e.scrollTop = e.scrollHeight; } console.log(s.replace(/\\n$/, '')); return; }\n  sb_buf.push(s); sb_buflen += s.length; if (sb_buflen > 65536) sb_flush();\n}\nfunction sb_flush() { if (SB_FS && sb_buf.length) { const t = sb_buf.join(''); sb_buf = []; sb_buflen = 0; let b = Buffer.from(t, 'utf8'), o = 0; while (o < b.length) { try { o += SB_FS.writeSync(1, b, o); } catch (e) { if (e.code !== 'EAGAIN') throw e; } } } }\nfunction sb_errln(t) { if (SB_WEB) { const e = document.getElementById('spork-console'); if (e) e.append(document.createTextNode(t + '\\n')); console.error(t); } else { sb_flush(); try { SB_FS.writeSync(2, t + '\\n'); } catch (e) {} } }\nfunction sb_unsupported(what) { throw new SbError(\"'\" + what + \"' no está disponible en el destino JavaScript\"); }\n\nfunction sb_fmt(f) {\n  if (Number.isNaN(f)) return 'NaN';\n  if (!Number.isFinite(f)) return f > 0 ? 'inf' : '-inf';\n  const r = Number(f.toPrecision(15));\n  if (Number.isInteger(r) && Math.abs(r) < 1e15) return (Object.is(r, -0) ? '-0' : String(r)) + '.0';\n  let s = String(r);\n  if (/e/i.test(s)) s = r.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 20 });\n  return s;\n}\nfunction sb_show(v, top) {\n  switch (typeof v) {\n    case 'bigint': return v.toString();\n    case 'number': return sb_fmt(v);\n    case 'boolean': return String(v);\n    case 'string': return top ? v : '\"' + v + '\"';\n    case 'function': return '<fn>';\n    case 'undefined': return '';\n  }\n  if (v === null) return '';\n  if (Array.isArray(v)) return '[' + v.map(x => sb_show(x)).join(', ') + ']';\n  if (v instanceof Map) return '{' + [...v].map(([k, x]) => sb_show(k) + ': ' + sb_show(x)).join(', ') + '}';\n  if (v.sbShow) return v.sbShow();\n  return String(v);\n}\nconst sb_str = v => sb_show(v, true);\nfunction sb_js(x) { return typeof x === 'bigint' ? Number(x) : x; }\nfunction sb_print(...a) { sb_write(a.map(x => sb_show(x, true)).join(' ') + '\\n'); }\nfunction sb_cp(x) {\n  if (x === null || typeof x !== 'object') return x;\n  if (Array.isArray(x)) return x.map(sb_cp);\n  if (x instanceof Map) { const n = new Map(); for (const [k, v] of x) n.set(k, sb_cp(v)); return n; }\n  if (x.sbCopy) return x.sbCopy();\n  return x;\n}\nfunction sb_eq(a, b) {\n  const ta = typeof a, tb = typeof b;\n  if (ta !== 'object' || tb !== 'object' || a === null || b === null) { if (ta !== tb && (ta === 'bigint' || ta === 'number') && (tb === 'bigint' || tb === 'number')) return Number(a) === Number(b); return a === b; }\n  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => sb_eq(x, b[i]));\n  if (a instanceof Map) { if (!(b instanceof Map) || a.size !== b.size) return false; for (const [k, v] of a) { if (!b.has(k) || !sb_eq(v, b.get(k))) return false; } return true; }\n  if (a.sbFields) { if (a.constructor !== b.constructor) return false; const fa = a.sbFields(), fb = b.sbFields(); return fa.every((p, i) => sb_eq(p[1], fb[i][1])); }\n  return a === b;\n}\nconst sb_ne = (a, b) => !sb_eq(a, b);\n// comparaciones: bigint con bigint, number con number; si se mezclan, JS ya compara bien\nfunction sb_ck(r) { if (r > SB_MAX || r < SB_MIN) throw new SbError('desbordamiento de int'); return r; }\nfunction sb_add(a, b) { return typeof a === 'bigint' && typeof b === 'bigint' ? sb_ck(a + b) : typeof a === 'string' ? a + b : Number(a) + Number(b); }\nfunction sb_sub(a, b) { return typeof a === 'bigint' && typeof b === 'bigint' ? sb_ck(a - b) : Number(a) - Number(b); }\nfunction sb_mul(a, b) { return typeof a === 'bigint' && typeof b === 'bigint' ? sb_ck(a * b) : Number(a) * Number(b); }\nfunction sb_div(a, b) { if (typeof a === 'bigint' && typeof b === 'bigint') { if (b === 0n) throw new SbError('división por cero'); return sb_ck(a / b); } return Number(a) / Number(b); }\nfunction sb_rem(a, b) { if (typeof a === 'bigint' && typeof b === 'bigint') { if (b === 0n) throw new SbError('división por cero'); if (b === -1n && a === SB_MIN) throw new SbError('desbordamiento de int'); return a % b; } return Number(a) % Number(b); }\nfunction sb_neg(a) { if (typeof a === 'bigint') { if (a === SB_MIN) throw new SbError('desbordamiento de int', true); return -a; } return -a; }\n\nconst sb_cps = s => Array.from(s);\nconst sb_len = x => typeof x === 'string' ? BigInt(sb_cps(x).length) : x instanceof Map ? BigInt(x.size) : BigInt(x.length);\nfunction sb_idx(b, i) {\n  if (Array.isArray(b)) { if (i < 0n || i >= BigInt(b.length)) throw new SbError('índice ' + i + ' fuera de rango (len ' + b.length + ')'); return b[Number(i)]; }\n  if (typeof b === 'string') { const c = sb_cps(b); if (i < 0n || i >= BigInt(c.length)) throw new SbError('índice ' + i + ' fuera de rango (len ' + c.length + ')'); return c[Number(i)]; }\n  if (b instanceof Map) { if (!b.has(i)) throw new SbError('la clave ' + sb_show(i) + ' no existe en el diccionario'); return b.get(i); }\n  throw new SbError('no se puede indexar');\n}\nfunction sb_set(b, i, v) {\n  if (Array.isArray(b)) { if (i < 0n || i >= BigInt(b.length)) throw new SbError('índice ' + i + ' fuera de rango (len ' + b.length + ')'); b[Number(i)] = v; }\n  else b.set(i, v);\n}\nconst sb_iter = x => typeof x === 'string' ? sb_cps(x) : x instanceof Map ? [...x.keys()] : x.slice();\nconst sb_push = (a, x) => { const n = a.slice(); n.push(x); return n; };\nconst sb_has = (m, k) => m.has(k);\nconst sb_keys = m => [...m.keys()];\nconst sb_values = m => [...m.values()];\nconst sb_remove = (m, k) => { const n = new Map(m); n.delete(k); return n; };\nconst sb_get = (m, k, d) => m.has(k) ? m.get(k) : d;\nconst sb_dict = (...p) => new Map(p);\n\nfunction sb_substr(s, st, n) { const c = sb_cps(s), t = c.length; const a = Math.min(Math.max(Number(st), 0), t); const e = Math.min(a + Math.max(Number(n), 0), t); return c.slice(a, e).join(''); }\nconst sb_upper = s => s.toUpperCase(), sb_lower = s => s.toLowerCase(), sb_trim = s => s.trim();\nfunction sb_find(s, sub) { const i = s.indexOf(sub); return i < 0 ? -1n : BigInt(sb_cps(s.slice(0, i)).length); }\nconst sb_contains = (s, sub) => s.includes(sub), sb_starts_with = (s, p) => s.startsWith(p), sb_ends_with = (s, p) => s.endsWith(p);\nconst sb_replace = (s, f, t) => f === '' ? s : s.split(f).join(t);\nconst sb_split = (s, sep) => sep === '' ? sb_cps(s) : s.split(sep);\nconst sb_join = (a, sep) => a.join(sep);\nfunction sb_repeat(s, n) { if (n < 0n) throw new SbError('repeat: el número de veces no puede ser negativo'); if (BigInt(Buffer ? Buffer.byteLength(s) : s.length) * n > 1000000000n) throw new SbError('repeat: resultado demasiado grande'); return s.repeat(Number(n)); }\nfunction sb_chr(n) { if (n < 0n || n > 0x10FFFFn || (n >= 0xD800n && n <= 0xDFFFn)) throw new SbError('chr: ' + n + ' no es un carácter Unicode válido'); return String.fromCodePoint(Number(n)); }\nfunction sb_ord(s) { if (s === '') throw new SbError('ord: el string está vacío'); return BigInt(s.codePointAt(0)); }\nfunction sb_int(x) {\n  if (typeof x === 'bigint') return x;\n  if (typeof x === 'boolean') return x ? 1n : 0n;\n  if (typeof x === 'number') { if (Number.isNaN(x)) return 0n; if (x >= 9.223372036854776e18) return SB_MAX; if (x <= -9.223372036854776e18) return SB_MIN; return BigInt(Math.trunc(x)); }\n  const t = x.trim(); if (!/^[+-]?\\d+$/.test(t)) throw new SbError(\"'\" + x + \"' no es un int\"); const v = BigInt(t); if (v > SB_MAX || v < SB_MIN) throw new SbError(\"'\" + x + \"' no es un int\"); return v;\n}\nfunction sb_float(x) {\n  if (typeof x === 'number') return x; if (typeof x === 'bigint') return Number(x); if (typeof x === 'boolean') return x ? 1 : 0;\n  const t = x.trim(); if (t === '' || !/^[+-]?(\\d+\\.?\\d*([eE][+-]?\\d+)?|\\.\\d+([eE][+-]?\\d+)?|inf|nan|infinity)$/i.test(t)) throw new SbError(\"'\" + x + \"' no es un float\"); return Number(t);\n}\nconst sb_sqrt = x => Math.sqrt(Number(x)), sb_abs = x => typeof x === 'bigint' ? (x < 0n ? -x : x) : Math.abs(x), sb_n = x => Number(x);\nconst sb_random = n => n <= 0n ? 0n : BigInt(Math.floor(Math.random() * Number(n)));\nfunction sb_input(p) { sb_write(p ?? ''); if (SB_WEB) return prompt(p ?? '') ?? ''; sb_flush(); const b = Buffer.alloc(1); let s = []; try { for (;;) { const n = SB_FS.readSync(0, b, 0, 1, null); if (n === 0 || b[0] === 10) break; s.push(b[0]); } } catch (e) {} return Buffer.from(s).toString('utf8').replace(/\\r$/, ''); }\nfunction sb_exit(code) { throw new SbExit(Number(code)); }\nlet sb_args = [];\nfunction sb_done(code) { sb_flush(); if (code !== 0 && !SB_WEB) process.exit(code); }\n// posiciones [archivo, línea] de una pila (V8: «at f (url:l:c)»; Firefox/Safari: «f@url:l:c»)\nfunction sb_frames(st) { const r = []; for (const l of String(st).split('\\n')) { const m = /([^\\s()@]+):(\\d+):\\d+\\)?\\s*$/.exec(l); if (m) r.push([m[1], +m[2]]); } return r; }\n// línea del .sb donde falló: primera posición de la pila dentro del programa, traducida con sb_map (generado junto al programa)\nfunction sb_lineOf(e) {\n  try {\n    const p = sb_frames(sb_p0)[0]; if (!p) return 0;\n    for (const [f, n] of sb_frames(e.stack)) {\n      if (f !== p[0] || n < p[1]) continue;\n      const rel = n - p[1]; let l = 0;\n      for (let i = 0; i < sb_map.length && sb_map[i] <= rel; i += 2) l = sb_map[i + 1];\n      return l;\n    }\n  } catch (_) {}\n  return 0;\n}\nlet sb_ln = 0;\nfunction sb_fail(e) {\n  if (e instanceof SbExit) return e.code;\n  if (e instanceof SbError) { sb_flush(); sb_errln('Error de ejecución: ' + (e.noLine || !(sb_ln = sb_lineOf(e)) ? '' : sb_at(sb_ln) + ': ') + e.message); return 1; }\n  if (e instanceof RangeError && /call stack/i.test(e.message)) { sb_flush(); sb_errln('Error de ejecución: desbordamiento de pila'); return 1; }\n  throw e;\n}\nfunction sb_run(body) {\n  let r;\n  try { r = body(); } catch (e) { return sb_done(sb_fail(e)); }\n  if (r && typeof r.then === 'function') r.then(() => sb_done(0), e => sb_done(sb_fail(e))); else sb_done(0);\n}\n\n// ---- funciones nativas ----\nconst nat_err_fail = m => { throw new SbError(m); };\nconst nat_math_sqrt = Math.sqrt, nat_math_abs = Math.abs, nat_math_sin = Math.sin, nat_math_cos = Math.cos, nat_math_tan = Math.tan;\nconst nat_math_asin = Math.asin, nat_math_acos = Math.acos, nat_math_atan = Math.atan, nat_math_sinh = Math.sinh, nat_math_cosh = Math.cosh, nat_math_tanh = Math.tanh;\nconst nat_math_exp = Math.exp, nat_math_log = Math.log, nat_math_log2 = Math.log2, nat_math_log10 = Math.log10, nat_math_floor = Math.floor, nat_math_ceil = Math.ceil;\nconst nat_math_round = x => !Number.isFinite(x) ? x : (x < 0 ? -Math.floor(-x + 0.5) : Math.floor(x + 0.5));\nconst nat_math_trunc = Math.trunc, nat_math_cbrt = Math.cbrt, nat_math_pow = Math.pow, nat_math_atan2 = Math.atan2, nat_math_hypot = Math.hypot;\nconst nat_math_min = Math.min, nat_math_max = Math.max;\nfunction sb_pad(s, w, c, left, center) {\n  const n = sb_cps(s).length, pad = Number(w) - n; if (pad <= 0 || c === '') return s;\n  const cp = sb_cps(c)[0], fill = k => cp.repeat(k);\n  return center ? fill(Math.floor(pad / 2)) + s + fill(pad - Math.floor(pad / 2)) : left ? fill(pad) + s : s + fill(pad);\n}\nconst nat_text_pad_left = (s, w, c) => sb_pad(s, w, c, true, false), nat_text_pad_right = (s, w, c) => sb_pad(s, w, c, false, false), nat_text_center = (s, w, c) => sb_pad(s, w, c, false, true);\nconst nat_text_trim_left = s => s.trimStart(), nat_text_trim_right = s => s.trimEnd();\nconst nat_text_reverse = s => sb_cps(s).reverse().join('');\nfunction nat_text_count(s, sub) { if (sub === '') return 0n; let c = 0n, i = s.indexOf(sub); while (i >= 0) { c++; i = s.indexOf(sub, i + sub.length); } return c; }\nfunction nat_text_index_of(s, sub, from) { const c = sb_cps(s); const f = Math.min(Math.max(Number(from), 0), c.length); const start = c.slice(0, f).join('').length; const i = s.indexOf(sub, start); return i < 0 ? -1n : BigInt(sb_cps(s.slice(0, i)).length); }\nfunction nat_text_last_index_of(s, sub) { const i = s.lastIndexOf(sub); return i < 0 ? -1n : BigInt(sb_cps(s.slice(0, i)).length); }\nfunction nat_text_lines(s) { const l = s.split('\\n'); if (l.length && l[l.length - 1] === '') l.pop(); return l.map(x => x.replace(/\\r$/, '')); }\nconst nat_text_words = s => s.trim().split(/\\s+/).filter(x => x !== '');\nconst nat_text_capitalize = s => { const c = sb_cps(s); return c.length ? c[0].toUpperCase() + c.slice(1).join('').toLowerCase() : s; };\nconst nat_text_title = s => s.split(' ').map(nat_text_capitalize).join(' ');\nconst nat_text_is_int = s => /^[+-]?\\d+$/.test(s.trim()) && BigInt(s.trim()) <= SB_MAX && BigInt(s.trim()) >= SB_MIN;\nconst nat_text_is_float = s => { const t = s.trim(); return t !== '' && /^[+-]?(\\d+\\.?\\d*|\\.\\d+)([eE][+-]?\\d+)?$/.test(t) && Number.isFinite(Number(t)); };\nconst nat_text_is_blank = s => s.trim() === '';\nconst nat_text_is_alpha = s => s !== '' && /^\\p{L}+$/u.test(s), nat_text_is_digit = s => /^[0-9]+$/.test(s);\nconst nat_text_left = (s, n) => sb_substr(s, 0n, n);\nconst nat_text_right = (s, n) => { const l = sb_cps(s).length; return sb_substr(s, BigInt(Math.max(l - Math.max(Number(n), 0), 0)), BigInt(l)); };\nconst nat_text_strip_prefix = (s, p) => s.startsWith(p) ? s.slice(p.length) : s, nat_text_strip_suffix = (s, p) => p !== '' && s.endsWith(p) ? s.slice(0, s.length - p.length) : s;\nconst nat_text_replace_first = (s, f, t) => { if (f === '') return s; const i = s.indexOf(f); return i < 0 ? s : s.slice(0, i) + t + s.slice(i + f.length); };\nconst nat_text_fixed = (x, d) => Number.isFinite(x) ? x.toFixed(Math.min(Math.max(Number(d), 0), 30)) : sb_fmt(x);\nconst nat_text_hex = n => BigInt.asUintN(64, n).toString(16), nat_text_bin = n => BigInt.asUintN(64, n).toString(2);\nfunction nat_text_from_hex(s) { const t = s.trim().replace(/^0x/, ''); if (!/^[+-]?[0-9a-fA-F]+$/.test(t)) throw new SbError(\"'\" + s + \"' no es un número hexadecimal\"); return BigInt.asIntN(64, BigInt('0x' + t.replace(/^[+-]/, '')) * (t[0] === '-' ? -1n : 1n)); }\nfunction nat_text_from_bin(s) { const t = s.trim().replace(/^0b/, ''); if (!/^[01]+$/.test(t)) throw new SbError(\"'\" + s + \"' no es un número binario\"); return BigInt.asIntN(64, BigInt('0b' + t)); }\nfunction nat_text_format(f, args) {\n  let o = '', i = 0, k = 0;\n  while (i < f.length) {\n    const c = f[i];\n    if (c === '{' && f[i + 1] === '{') { o += '{'; i += 2; }\n    else if (c === '}' && f[i + 1] === '}') { o += '}'; i += 2; }\n    else if (c === '{' && f[i + 1] === '}') { if (k >= args.length) throw new SbError('text.format: faltan argumentos para los {}'); o += args[k++]; i += 2; }\n    else { o += c; i++; }\n  }\n  return o;\n}\nconst nat_text_base64 = s => Buffer.from(s, 'utf8').toString('base64');\nconst nat_text_from_base64 = s => { if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s.trim())) throw new SbError('base64 no válido'); return Buffer.from(s.trim(), 'base64').toString('utf8'); };\nfunction nat_net_encode(s) { let o = ''; for (const b of Buffer.from(s, 'utf8')) { const c = String.fromCharCode(b); o += /[A-Za-z0-9\\-_.~]/.test(c) ? c : '%' + b.toString(16).toUpperCase().padStart(2, '0'); } return o; }\n\n// ---- os / time ----\nconst sb_env = new Map();\nconst nat_os_platform = () => SB_WEB ? 'web' : ({ win32: 'windows', darwin: 'macos' }[process.platform] ?? process.platform);\nconst nat_os_cwd = () => SB_WEB ? '/' : process.cwd();\nconst nat_os_env = n => sb_env.get(n) ?? (SB_WEB ? '' : (process.env[n] ?? ''));\nconst nat_os_has_env = n => sb_env.has(n) || (!SB_WEB && n in process.env);\nfunction nat_os_set_env(n, v) { if (n === '' || n.includes('=') || n.includes('\\0') || v.includes('\\0')) throw new SbError('nombre de variable no válido'); sb_env.set(n, v); }\nconst nat_os_exit = c => sb_exit(c);\nconst nat_os_args = () => sb_args.slice();\nfunction nat_os_chdir(p) { try { process.chdir(p); } catch (e) { throw new SbError(\"no puedo entrar en '\" + p + \"': no existe\"); } }\nfunction nat_os_run(c) { sb_flush(); const r = require('child_process').spawnSync(c, { shell: true, stdio: 'inherit', env: { ...process.env, ...Object.fromEntries(sb_env) } }); return BigInt(r.status ?? -1); }\nfunction nat_os_output(c) { sb_flush(); const r = require('child_process').spawnSync(c, { shell: true, stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...Object.fromEntries(sb_env) } }); return String(r.stdout ?? ''); }\nconst nat_time_millis = () => BigInt(Date.now()), nat_time_now = () => Date.now() / 1000;\nconst nat_time_clock = (() => { const t0 = performance.now(); return () => (performance.now() - t0) / 1000; })();\nfunction nat_time_sleep(s) { sb_flush(); const end = Date.now() + Number(s) * 1000; if (typeof SharedArrayBuffer !== 'undefined' && !SB_WEB) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, end - Date.now())); } else while (Date.now() < end); }\nfunction sb_date(t, utc) { const x = Number(t); if (!Number.isFinite(x)) throw new SbError('fecha no válida'); const d = new Date(Math.floor(x) * 1000); if (Number.isNaN(d.getTime())) throw new SbError('fecha fuera de rango'); return d; }\nfunction sb_dparts(d, utc) { const g = n => utc ? d['getUTC' + n]() : d['get' + n](); const wd = g('Day'); return { y: g('FullYear'), mo: g('Month') + 1, d: g('Date'), h: g('Hours'), mi: g('Minutes'), s: g('Seconds'), wd: wd === 0 ? 7 : wd }; }\nconst nat_time_local = t => { const p = sb_dparts(sb_date(t), false); return [p.y, p.mo, p.d, p.h, p.mi, p.s, p.wd].map(BigInt); };\nconst nat_time_utc = t => { const p = sb_dparts(sb_date(t), true); return [p.y, p.mo, p.d, p.h, p.mi, p.s, p.wd].map(BigInt); };\nconst SB_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'], SB_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];\nfunction sb_strftime(d, f, utc) {\n  const p = sb_dparts(d, utc), z = (n, w = 2) => String(n).padStart(w, '0'); let o = '';\n  for (let i = 0; i < f.length; i++) {\n    if (f[i] !== '%') { o += f[i]; continue; }\n    i++; if (i >= f.length) throw new SbError(\"formato de fecha no válido: '\" + f + \"'\");\n    switch (f[i]) {\n      case 'Y': o += p.y; break; case 'y': o += z(p.y % 100); break; case 'm': o += z(p.mo); break; case 'd': o += z(p.d); break; case 'e': o += String(p.d).padStart(2, ' '); break;\n      case 'H': o += z(p.h); break; case 'M': o += z(p.mi); break; case 'S': o += z(p.s); break; case 'I': o += z(p.h % 12 === 0 ? 12 : p.h % 12); break; case 'p': o += p.h < 12 ? 'AM' : 'PM'; break;\n      case 'j': { const st = utc ? Date.UTC(p.y, 0, 1) : new Date(p.y, 0, 1).getTime(); const cur = utc ? Date.UTC(p.y, p.mo - 1, p.d) : new Date(p.y, p.mo - 1, p.d).getTime(); o += z(Math.round((cur - st) / 864e5) + 1, 3); break; }\n      case 'a': o += SB_DAYS[p.wd - 1].slice(0, 3); break; case 'A': o += SB_DAYS[p.wd - 1]; break;\n      case 'b': o += SB_MONTHS[p.mo - 1].slice(0, 3); break; case 'B': o += SB_MONTHS[p.mo - 1]; break;\n      case 'F': o += p.y + '-' + z(p.mo) + '-' + z(p.d); break; case 'T': o += z(p.h) + ':' + z(p.mi) + ':' + z(p.s); break; case 'u': o += p.wd; break; case '%': o += '%'; break;\n      default: throw new SbError(\"formato de fecha no válido: '\" + f + \"'\");\n    }\n  }\n  return o;\n}\nconst nat_time_format = (t, f) => sb_strftime(sb_date(t), f, false), nat_time_format_utc = (t, f) => sb_strftime(sb_date(t), f, true);\nfunction sb_make(y, mo, d, h, mi, s, utc) {\n  y = Number(y); mo = Number(mo); d = Number(d); h = Number(h); mi = Number(mi); s = Number(s);\n  const dt = utc ? new Date(Date.UTC(y, mo - 1, d, h, mi, s)) : new Date(y, mo - 1, d, h, mi, s);\n  const g = n => utc ? dt['getUTC' + n]() : dt['get' + n]();\n  if (mo < 1 || mo > 12 || d < 1 || h < 0 || h > 23 || mi < 0 || mi > 59 || s < 0 || s > 59 || g('Month') + 1 !== mo || g('Date') !== d) throw new SbError('fecha u hora no válida');\n  return dt.getTime() / 1000;\n}\nconst nat_time_make = (...a) => sb_make(...a, false), nat_time_make_utc = (...a) => sb_make(...a, true);\n\nfunction ui_wait(ms) { nat_time_sleep(Number(ms) / 1000); }\n\n// ---- fs (node) ----\nfunction sb_ioerr(what, p, e) { const why = e.code === 'ENOENT' ? 'no existe' : e.code === 'EACCES' || e.code === 'EPERM' ? 'permiso denegado' : e.code === 'EEXIST' ? 'ya existe' : e.message; return new SbError('no puedo ' + what + \" '\" + p + \"': \" + why); }\nfunction sb_fsx(what, p, f) { if (!SB_FS) sb_unsupported('fs'); try { return f(); } catch (e) { if (e instanceof SbError) throw e; throw sb_ioerr(what, p, e); } }\nconst nat_fs_read = p => sb_fsx('leer', p, () => SB_FS.readFileSync(p, 'utf8'));\nconst nat_fs_lines = p => nat_text_lines(nat_fs_read(p));\nconst nat_fs_write = (p, t) => sb_fsx('escribir', p, () => SB_FS.writeFileSync(p, t));\nconst nat_fs_append = (p, t) => sb_fsx('escribir', p, () => SB_FS.appendFileSync(p, t));\nconst nat_fs_exists = p => SB_FS ? SB_FS.existsSync(p) : SB_WEB && SB_FILES.has(p);\nconst nat_fs_is_dir = p => !!SB_FS && SB_FS.existsSync(p) && SB_FS.statSync(p).isDirectory();\nconst nat_fs_size = p => sb_fsx('leer', p, () => BigInt(SB_FS.statSync(p).size));\nconst nat_fs_remove = p => sb_fsx('borrar', p, () => { if (SB_FS.statSync(p).isDirectory()) SB_FS.rmdirSync(p); else SB_FS.unlinkSync(p); });\nconst nat_fs_mkdir = p => SB_WEB ? undefined : sb_fsx('crear la carpeta', p, () => { SB_FS.mkdirSync(p, { recursive: true }); });\nconst nat_fs_list = p => sb_fsx('listar', p, () => SB_FS.readdirSync(p).sort());\n\n// ---- re ----\nfunction sb_rxmsg(m) { m = String(m).replace(/^.*: /, ''); return /Unterminated group|missing \\)/i.test(m) ? 'unclosed group' : /Unterminated character class/i.test(m) ? 'unclosed character class' : /Unmatched '\\)'/i.test(m) ? 'unopened group' : /Nothing to repeat/i.test(m) ? 'repetition operator missing expression' : m.toLowerCase(); }\nfunction sb_rx(p, flags) {\n  flags = flags || ''; let q = p; const m = /^\\(\\?([imsx]+)\\)/.exec(p);\n  if (m) { q = p.slice(m[0].length); for (const c of m[1]) if (c !== 'x' && !flags.includes(c)) flags += c; }\n  try { return new RegExp(q, flags); } catch (e) { throw new SbError(\"expresión regular no válida '\" + p + \"': error: \" + sb_rxmsg(e.message)); }\n}\nconst sb_rrep = r => r.replace(/\\$\\{(\\w+)\\}/g, '$<$1>');\nconst nat_re_is_match = (p, s) => sb_rx(p).test(s);\nconst nat_re_pos = (p, s) => { const m = sb_rx(p).exec(s); return m ? BigInt(sb_cps(s.slice(0, m.index)).length) : -1n; };\nconst nat_re_find = (p, s) => { const m = sb_rx(p).exec(s); return m ? m[0] : ''; };\nconst nat_re_groups = (p, s) => { const m = sb_rx(p).exec(s); return m ? [...m].map(x => x ?? '') : []; };\nconst nat_re_find_all = (p, s) => [...s.matchAll(sb_rx(p, 'g'))].map(m => m[0]);\nconst nat_re_replace = (p, s, r) => s.replace(sb_rx(p, 'g'), sb_rrep(r));\nconst nat_re_replace_first = (p, s, r) => s.replace(sb_rx(p), sb_rrep(r));\nconst nat_re_split = (p, s) => s.split(sb_rx(p));\nconst nat_re_escape = s => s.replace(/[\\\\.+*?()|\\[\\]{}^$#&\\-~ ]/g, '\\\\$&');\n\n// ---- json y xml ----\n// objeto = Map (conserva el orden), array = Array, int = bigint, float = number, null = null.\nconst sb_jerr = m => new SbError(m);\nconst sb_jkind = j => j === null ? 'null' : Array.isArray(j) ? 'array' : j instanceof Map ? 'object' : typeof j === 'boolean' ? 'bool' : typeof j === 'string' ? 'string' : 'number';\nfunction sb_jparse(s) {\n  let i = 0, depth = 0;\n  const err = m => { const t = s.slice(0, i).split('\\n'); throw sb_jerr('JSON no válido (texto: línea ' + t.length + ', columna ' + ([...t[t.length - 1]].length + 1) + '): ' + m); };\n  const ws = () => { while (i < s.length && ' \\t\\n\\r'.includes(s[i])) i++; };\n  const str = () => {\n    let out = ''; i++;\n    for (;;) {\n      if (i >= s.length) err(\"texto sin cerrar (falta '\\\"')\");\n      const c = s[i++];\n      if (c === '\"') return out;\n      if (c === '\\\\') {\n        const e = s[i++];\n        if (e === 'u') { const h = s.slice(i, i + 4); if (!/^[0-9a-fA-F]{4}$/.test(h)) err('secuencia \\\\u no válida'); out += String.fromCharCode(parseInt(h, 16)); i += 4; continue; }\n        const r = { '\"': '\"', '\\\\': '\\\\', '/': '/', b: '\\b', f: '\\f', n: '\\n', r: '\\r', t: '\\t' }[e];\n        if (r === undefined) err('escape no válido en el texto');\n        out += r;\n      } else { if (c < ' ') { i--; err('carácter de control sin escapar en el texto'); } out += c; }\n    }\n  };\n  const val = () => {\n    ws();\n    if (i >= s.length) err('el texto termina antes de tiempo');\n    const c = s[i];\n    if (c === '\"') return str();\n    for (const [w, v] of [['null', null], ['true', true], ['false', false]]) if (s.startsWith(w, i)) { i += w.length; return v; }\n    if (c === '[' || c === '{') {\n      if (++depth > 512) err('demasiado anidado');\n      const obj = c === '{', end = obj ? '}' : ']', out = obj ? new Map() : [];\n      i++; ws();\n      if (s[i] === end) { i++; depth--; return out; }\n      for (;;) {\n        if (obj) {\n          ws(); if (s[i] !== '\"') err('se esperaba el nombre de una clave entre comillas');\n          const k = str(); ws(); if (s[i] !== ':') err(\"se esperaba ':'\"); i++;\n          out.set(k, val());\n        } else out.push(val());\n        ws();\n        if (s[i] === ',') i++; else if (s[i] === end) { i++; break; } else err(\"se esperaba ',' o '\" + end + \"'\");\n      }\n      depth--; return out;\n    }\n    const m = /-?[0-9][0-9.eE+-]*|-/y; m.lastIndex = i; const r = m.exec(s);\n    if (!r) err('valor no reconocido');\n    if (!/[.eE+]|.-/.test(r[0]) && r[0] !== '-') { const n = BigInt(r[0]); if (n >= SB_MIN && n <= SB_MAX) { i += r[0].length; return n; } }\n    const f = Number(r[0]); if (!Number.isFinite(f)) err('número no válido');\n    i += r[0].length; return f;\n  };\n  const v = val(); ws(); if (i < s.length) err('hay texto después del valor');\n  return v;\n}\nfunction sb_jof(v) {\n  if (v === null || v === undefined) return null;\n  if (typeof v === 'number') { if (!Number.isFinite(v)) throw sb_jerr('json: NaN e infinito no existen en JSON'); return v; }\n  if (typeof v === 'function') throw sb_jerr('json: una función no se puede convertir');\n  if (typeof v !== 'object') return v;\n  if (Array.isArray(v)) return v.map(sb_jof);\n  const o = new Map();\n  for (const [k, x] of v instanceof Map ? v : Object.entries(v)) o.set(String(k), sb_jof(x));\n  return o;\n}\nfunction sb_jtext(v, pretty, ind) {\n  if (v === null) return 'null';\n  if (typeof v === 'string') return JSON.stringify(v);\n  if (typeof v === 'number') return Number.isInteger(v) && Math.abs(v) < 1e15 ? (Object.is(v, -0) ? '-0.0' : v.toFixed(1)) : String(v);\n  if (typeof v !== 'object') return String(v);\n  const arr = Array.isArray(v), n = arr ? v.length : v.size;\n  if (!n) return arr ? '[]' : '{}';\n  const nl = d => pretty ? '\\n' + '  '.repeat(d) : '';\n  const parts = arr ? v.map(x => sb_jtext(x, pretty, ind + 1)) : [...v].map(([k, x]) => JSON.stringify(k) + (pretty ? ': ' : ':') + sb_jtext(x, pretty, ind + 1));\n  return (arr ? '[' : '{') + parts.map(p => nl(ind + 1) + p).join(',') + nl(ind) + (arr ? ']' : '}');\n}\nconst nat_json_parse = t => sb_jparse(t);\nconst nat_json_encode = x => sb_jtext(sb_jof(x), false, 0);\nconst nat_json_pretty = x => sb_jtext(sb_jof(x), true, 0);\nconst nat_json_of = x => sb_jof(x);\nconst nat_json_kind = j => sb_jkind(j);\nfunction nat_json_len(j) { if (Array.isArray(j)) return BigInt(j.length); if (j instanceof Map) return BigInt(j.size); if (typeof j === 'string') return BigInt([...j].length); throw sb_jerr('json.len: un ' + sb_jkind(j) + ' no tiene longitud'); }\nfunction nat_json_keys(j) { if (j instanceof Map) return [...j.keys()]; throw sb_jerr('json.keys: se esperaba un object y es un ' + sb_jkind(j)); }\nfunction nat_json_items(j) { if (Array.isArray(j)) return j.slice(); if (j instanceof Map) return [...j.values()]; throw sb_jerr('json.items: se esperaba un array u object y es un ' + sb_jkind(j)); }\nconst nat_json_has = (j, k) => j instanceof Map && j.has(k);\nconst nat_json_get = (j, k) => j instanceof Map && j.has(k) ? j.get(k) : null;\nconst nat_json_to_str = j => typeof j === 'string' ? j : sb_jtext(j, false, 0);\nfunction nat_json_to_int(j) { if (typeof j === 'bigint') return j; if (typeof j === 'number' && Number.isInteger(j) && Math.abs(j) < 9.2e18) return BigInt(j); throw sb_jerr('json.to_int: no es un entero (' + (typeof j === 'number' ? 'tiene decimales' : 'es un ' + sb_jkind(j)) + ')'); }\nfunction nat_json_to_float(j) { if (typeof j === 'bigint' || typeof j === 'number') return Number(j); throw sb_jerr('json.to_float: no es un número (es un ' + sb_jkind(j) + ')'); }\nfunction nat_json_to_bool(j) { if (typeof j === 'boolean') return j; throw sb_jerr('json.to_bool: no es un bool (es un ' + sb_jkind(j) + ')'); }\nfunction nat_json_set(j, k, v) { if (j !== null && !(j instanceof Map)) throw sb_jerr('json.set: se esperaba un object y es un ' + sb_jkind(j)); const o = new Map(j || []); o.set(k, v); return o; }\nfunction nat_json_push(j, v) { if (j !== null && !Array.isArray(j)) throw sb_jerr('json.push: se esperaba un array y es un ' + sb_jkind(j)); const a = (j || []).slice(); a.push(v); return a; }\n\n// un elemento XML es un objeto {name, attrs, text, children} (como en el intérprete)\nfunction nat_xml_parse(s) {\n  let i = s.charCodeAt(0) === 0xFEFF ? 1 : 0, depth = 0;\n  const err = m => { const t = s.slice(0, i).split('\\n'); throw sb_jerr('XML no válido (texto: línea ' + t.length + ', columna ' + ([...t[t.length - 1]].length + 1) + '): ' + m); };\n  const ws = () => { while (i < s.length && ' \\t\\n\\r\\f'.includes(s[i])) i++; };\n  const skip = (end, what) => { const p = s.indexOf(end, i); if (p < 0) err(what + ' sin cerrar'); i = p + end.length; };\n  const name = () => { const m = /[A-Za-z0-9_:.\\-\\u0080-￿]+/y; m.lastIndex = i; const r = m.exec(s); if (!r) err('se esperaba un nombre'); i += r[0].length; return r[0]; };\n  const ENT = { lt: '<', gt: '>', amp: '&', quot: '\"', apos: \"'\" };\n  const entities = raw => raw.replace(/&([^;&]*);?/g, (all, e) => {\n    if (!all.endsWith(';')) err(\"'&' sin ';' (usa &amp;)\");\n    if (Object.prototype.hasOwnProperty.call(ENT, e)) return ENT[e];\n    if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return n >= 0 && n <= 0x10FFFF && !(n >= 0xD800 && n < 0xE000) ? String.fromCodePoint(n) : '�'; }\n    err(\"entidad desconocida '&\" + e + \";'\");\n  });\n  const mk = (n, a, t, k) => new Map([['name', n], ['attrs', a], ['text', t], ['children', k]]);\n  const element = () => {\n    if (++depth > 512) err('demasiado anidado');\n    i++;\n    const tag = name(), attrs = new Map();\n    for (;;) {\n      ws();\n      if (i >= s.length) err('etiqueta sin cerrar');\n      if (s[i] === '/') { if (s[i + 1] !== '>') err(\"se esperaba '>' tras '/'\"); i += 2; depth--; return mk(tag, attrs, '', []); }\n      if (s[i] === '>') { i++; break; }\n      const k = name(); ws(); if (s[i] !== '=') err(\"se esperaba '=' después del atributo\"); i++; ws();\n      const q = s[i]; if (q !== '\"' && q !== \"'\") err('el valor del atributo va entre comillas'); i++;\n      const p = s.indexOf(q, i); if (p < 0) err('atributo sin cerrar');\n      const v = entities(s.slice(i, p)); i = p + 1;\n      if (attrs.has(k)) err(\"atributo '\" + k + \"' repetido\");\n      attrs.set(k, v);\n    }\n    let text = ''; const kids = [];\n    for (;;) {\n      if (i >= s.length) err('falta cerrar <' + tag + '>');\n      if (s.startsWith('</', i)) { i += 2; const c = name(); ws(); if (s[i] !== '>') err(\"se esperaba '>'\"); i++; if (c !== tag) err('</' + c + '> no coincide con <' + tag + '>'); break; }\n      else if (s.startsWith('<!--', i)) { i += 4; skip('-->', 'comentario'); }\n      else if (s.startsWith('<![CDATA[', i)) { i += 9; const st = i; skip(']]>', 'CDATA'); text += s.slice(st, i - 3); }\n      else if (s.startsWith('<?', i)) { i += 2; skip('?>', 'instrucción'); }\n      else if (s[i] === '<') kids.push(element());\n      else { let p = s.indexOf('<', i); if (p < 0) p = s.length; const raw = s.slice(i, p); text += entities(raw); i = p; }\n    }\n    depth--; return mk(tag, attrs, text.trim(), kids);\n  };\n  for (;;) {\n    ws();\n    if (s.startsWith('<?', i)) { i += 2; skip('?>', 'instrucción'); }\n    else if (s.startsWith('<!--', i)) { i += 4; skip('-->', 'comentario'); }\n    else if (s.startsWith('<!', i)) { let d = 0; for (; i < s.length; i++) { if (s[i] === '[') d++; else if (s[i] === ']') d--; else if (s[i] === '>' && d <= 0) break; } if (i >= s.length) err('DOCTYPE sin cerrar'); i++; }\n    else break;\n  }\n  if (s[i] !== '<') err(\"se esperaba un elemento raíz '<...>'\");\n  const root = element();\n  for (;;) { ws(); if (s.startsWith('<!--', i)) { i += 4; skip('-->', 'comentario'); } else if (s.startsWith('<?', i)) { i += 2; skip('?>', 'instrucción'); } else break; }\n  if (i < s.length) err('hay texto después del elemento raíz');\n  return root;\n}\n\n// ---- net (solo en la página: `await`; dentro de spkui `fetch` no tiene CORS) ----\nconst SB_FILES = new Map();   // ruta -> URL en memoria de lo descargado con net.download\nasync function sb_fetch(url) {\n  let r;\n  try { r = await fetch(url, { signal: AbortSignal.timeout(30000) }); }\n  catch (e) { throw new SbError(\"error de red en '\" + url + \"': \" + (e.name === 'TimeoutError' ? 'tiempo agotado' : 'no se puede conectar (en un navegador normal puede ser CORS; con spk run no pasa)')); }\n  if (!r.ok) throw new SbError(\"error HTTP \" + r.status + \" en '\" + url + \"'\");\n  return r;\n}\n// el texto se lee como UTF-8 salvo que el servidor diga otra cosa\nasync function nat_net_get(url) {\n  const r = await sb_fetch(url), cs = /charset=([^;]+)/i.exec(r.headers.get('content-type') || '');\n  const b = await r.arrayBuffer();\n  try { return new TextDecoder(cs ? cs[1].trim().replace(/\"/g, '') : 'utf-8').decode(b); } catch (e) { return new TextDecoder().decode(b); }\n}\nasync function nat_net_download(url, ruta) {\n  const r = await sb_fetch(url), blob = await r.blob(), old = SB_FILES.get(ruta);\n  if (old) URL.revokeObjectURL(old);\n  SB_FILES.set(ruta, URL.createObjectURL(blob));\n  return BigInt(blob.size);\n}\n","UI_RUNTIME":"// ---- UI para el navegador (lo añade `spk html` cuando el programa usa ventana, dibujo o widgets) ----\n// Mismo comportamiento que la ventana nativa: lienzo + capa de controles; ui_clicked / ui_get_text / ui_value leen el estado.\nconst sbui = (() => {\n  const BR = typeof SporkBridge !== 'undefined' ? SporkBridge : null;   // en Android, Kotlin recibe los eventos y guarda el estado\n  const S = { id: 1, layout: [], clicked: new Set(), texts: new Map(), keys: new Set(), mx: 0, my: 0, theme: 'dark', cmode: false, cx: 0, cy: 0, dirty: false, bg2: null, key: '' };\n  let rc = null, lfont = '';   // rc: rectángulo del lienzo en caché (getBoundingClientRect fuerza layout en cada movimiento); lfont: última fuente puesta\n  const rect = () => rc || (rc = cv.getBoundingClientRect());\n  const cv = document.getElementById('spk-canvas'), layer = document.getElementById('spk-ui-layer');\n  let ctx = cv.getContext('2d'), svg = null;   // svg: modo vectorial (`window(..., svg)`)\n  // tamaño que ve el programa; el lienzo puede tener S.res veces más píxeles para que al agrandar no se vea borroso\n  const LW = () => S.fixed ? S.fixed.w : cv.width, LH = () => S.fixed ? S.fixed.h : cv.height;\n  let ops = null, replay = () => false;   // dibujos desde el último ui.clear, para repetirlos al cambiar de resolución\n  const sharp = k => {\n    if (svg) return;\n    const f = S.fixed, res = Math.max(1, Math.min(4, Math.floor(Math.sqrt(16e6 / (f.w * f.h))), Math.ceil(k * (window.devicePixelRatio || 1) - 0.01)));\n    if (res === S.res) return;\n    const old = document.createElement('canvas'); old.width = cv.width; old.height = cv.height; old.getContext('2d').drawImage(cv, 0, 0);\n    cv.width = f.w * res; cv.height = f.h * res; ctx.setTransform(res, 0, 0, res, 0, 0); S.res = res; lfont = '';\n    if (!replay()) ctx.drawImage(old, 0, 0, f.w, f.h);\n  };\n  const resize = () => { if (S.fixed) return center(); const w = Math.max(1, innerWidth), h = Math.max(1, innerHeight); if (cv.width === w && cv.height === h) return;\n    const old = document.createElement('canvas'); old.width = cv.width; old.height = cv.height; old.getContext('2d').drawImage(cv, 0, 0);\n    cv.width = w; cv.height = h; lfont = ''; rc = null;\n    if (svg) { svg.setAttribute('width', w); svg.setAttribute('height', h); } else ctx.drawImage(old, 0, 0); };\n  // con ui_window(t, w, h) el lienzo tiene ese tamaño fijo y queda centrado en la página (como la ventana nativa)\n  // si la pantalla es más pequeña que el lienzo (móvil), se reduce para que quepa entero; en la ventana de spkui, además,\n  // crece al estirarla (sin deformar). En un navegador normal no se agranda (k ≤ 1)\n  // En el WebView de Android el viewport \"crece\" hasta el ancho del lienzo (innerWidth = 800), así que se limita con screen.width/height\n  const center = () => { rc = null; const f = S.fixed; if (!f) return; document.documentElement.style.overflow = 'hidden'; document.body.style.overflow = 'hidden';\n    const W = Math.min(innerWidth, screen.width || innerWidth), H = Math.min(innerHeight, screen.height || innerHeight);\n    const k = S.k = Math.min(typeof window.spkui_emit === 'function' || window.SB_NATIVE ? Infinity : 1, W / f.w, H / f.h) || 1;\n    const l = Math.max(0, (W - f.w * k) / 2) + 'px', t = Math.max(0, (H - f.h * k) / 2) + 'px';\n    for (const el of svg ? [cv, layer, svg] : [cv, layer]) { el.style.left = l; el.style.top = t; el.style.width = f.w + 'px'; el.style.height = f.h + 'px'; el.style.transformOrigin = '0 0'; el.style.transform = k !== 1 ? 'scale(' + k + ')' : ''; }\n    // el SVG se agranda con viewBox (no con transform) para que se vea nítido en cualquier WebView\n    if (svg) { svg.setAttribute('viewBox', '0 0 ' + f.w + ' ' + f.h); svg.setAttribute('width', f.w * k); svg.setAttribute('height', f.h * k); svg.style.width = f.w * k + 'px'; svg.style.height = f.h * k + 'px'; svg.style.transform = ''; }\n    placeLayer(); sharp(k); };\n  // con `center` los controles se desplazan en bloque junto con lo dibujado\n  // el color de ui.clear cubre también lo que sobra alrededor de la ventana\n  const margins = c => { S.bg = c; for (const e of [document.documentElement, document.body]) e.style.setProperty('background', c, 'important'); };\n  const placeLayer = () => { const k = S.fixed ? S.k || 1 : 1; layer.style.transform = (k !== 1 ? 'scale(' + k + ') ' : '') + (S.cx || S.cy ? 'translate(' + S.cx + 'px,' + S.cy + 'px)' : ''); };\n  // con ui.row/col/grid manda el diseño automático: la página ocupa la ventana en vez de tener tamaño fijo\n  const fluid = () => !!layer.querySelector(':scope > [id^=\"box_\"]');\n  const unfix = () => {\n    if (!S.fixed) return;\n    S.fixed = null; S.k = 1; S.res = 1; rc = null; lfont = '';\n    for (const el of svg ? [cv, layer, svg] : [cv, layer]) { el.style.left = el.style.top = '0'; el.style.width = el.style.height = el.style.transform = ''; }\n    layer.style.width = layer.style.height = '100%';\n    if (svg) svg.removeAttribute('viewBox');\n    if (!svg) ctx.setTransform(1, 0, 0, 1, 0, 0);\n    resize(); replay();\n  };\n  resize(); addEventListener('resize', resize); addEventListener('scroll', () => { rc = null; }, true);\n  const KEYMAP = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down', ' ': 'space' };\n  const typing = e => e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT');\n  addEventListener('keydown', e => { if (typing(e) || e.repeat) return; { const k = KEYMAP[e.key] || e.key.toLowerCase(); if (BR) BR.key(k, 1); else S.keys.add(k); } if (e.key.startsWith('Arrow') || e.key === ' ') e.preventDefault(); }, true);\n  addEventListener('keyup', e => { if (typing(e)) return; { const k = KEYMAP[e.key] || e.key.toLowerCase(); if (BR) BR.key(k, 0); else S.keys.delete(k); } }, true);\n  // ratón y táctil: la tecla `mouse` está pulsada mientras haya un dedo o un botón apretado (key_down(\"mouse\"))\n  const pos = e => { const r = rect(); S.mx = (e.clientX - r.left) / (S.k || 1) - S.cx; S.my = (e.clientY - r.top) / (S.k || 1) - S.cy; if (BR) BR.mouse(S.mx, S.my); };\n  const onCtrl = e => e.target && e.target.closest && e.target.closest('.spk-ctrl');\n  addEventListener('pointermove', pos, true);\n  addEventListener('pointerdown', e => { if (onCtrl(e)) return; pos(e); if (BR) BR.key('mouse', 1); else S.keys.add('mouse'); }, true);\n  const up = () => { if (BR) BR.key('mouse', 0); else S.keys.delete('mouse'); };\n  addEventListener('pointerup', up, true); addEventListener('pointercancel', up, true);\n  const put = (id, v) => { if (BR) BR.input(id, String(v)); else S.texts.set(id, String(v)); };\n  const box = (id, tag, text, parent) => {\n    const p = (text || '8|1').split('|'), el = document.createElement('div');\n    if (document.getElementById('box_' + id)) return;\n    el.id = 'box_' + id; el.style.cssText = 'box-sizing:border-box;pointer-events:none;min-width:0;min-height:0;gap:' + p[0] + 'px;';\n    if (tag === 'grid') { el.style.display = 'grid'; el.style.gridTemplateColumns = 'repeat(' + p[1] + ', minmax(0, 1fr))'; el.style.alignItems = 'center'; }\n    else { el.style.display = 'flex'; el.style.flexDirection = tag === 'col' ? 'column' : 'row'; el.style.alignItems = tag === 'col' ? 'stretch' : 'center'; }\n    if (parent) document.getElementById('box_' + parent).appendChild(el);\n    else { el.style.position = 'absolute'; el.style.left = '0'; el.style.top = '0'; el.style.width = '100%'; el.style.height = '100%'; el.style.padding = '8px'; layer.appendChild(el); unfix(); }\n  };\n  const place = (el, x, y, w, h, parent, grow) => {\n    if (!parent) { el.style.left = x + 'px'; el.style.top = y + 'px'; el.style.width = w + 'px'; el.style.height = h + 'px'; return; }\n    el.style.position = 'relative'; el.style.width = w > 0 ? w + 'px' : ''; el.style.height = h > 0 ? h + 'px' : '';\n    if (grow && !(w > 0)) { el.style.flex = '1 1 auto'; el.style.minWidth = '0'; }\n  };\n  const add = (id, tag, x, y, w, h, text, parent) => {\n    if (tag === 'row' || tag === 'col' || tag === 'grid') return box(id, tag, text, parent);\n    const host = parent ? document.getElementById('box_' + parent) : layer;\n    const old = document.getElementById('ctrl_' + id);\n    if (old) { const b = old.parentElement && old.parentElement.tagName === 'LABEL' ? old.parentElement : old; place(b, x, y, w, h, parent, tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'slider'); return; }\n    if (tag === 'checkbox' || tag === 'select' || tag === 'slider') {\n      const wrap = document.createElement('label'); wrap.className = 'spk-label spk-ctrl'; wrap.style.gap = '8px'; let el;\n      if (tag === 'checkbox') { el = document.createElement('input'); el.type = 'checkbox'; const sp = document.createElement('span'); sp.textContent = text; wrap.append(el, sp); el.onchange = () => put(id, el.checked ? '1' : '0'); }\n      else if (tag === 'select') { el = document.createElement('select'); el.className = 'sz-select'; el.style.cssText = window.SB_NATIVE ? 'width:100%;background:#1e1e1e;color:#eee;border:1px solid #444;border-radius:8px;padding:6px' : 'width:100%'; text.split('|').forEach(o => { const op = document.createElement('option'); op.value = o; op.textContent = o; el.appendChild(op); }); wrap.appendChild(el); el.onchange = () => put(id, el.value); }\n      else { const p = text.split('|'); el = document.createElement('input'); el.type = 'range'; el.min = p[0]; el.max = p[1]; el.value = p[2]; el.style.width = '100%'; wrap.appendChild(el); el.oninput = () => put(id, el.value); }\n      el.id = 'ctrl_' + id; host.appendChild(wrap); place(wrap, x, y, w, h, parent, tag !== 'checkbox'); return;\n    }\n    let el;\n    if (tag === 'button') { el = document.createElement('button'); el.className = 'sz-btn sz-btn-filled spk-btn spk-ctrl'; el.onclick = () => { if (BR) BR.click(id); else S.clicked.add(id); }; }\n    else if (tag === 'input') { el = document.createElement('input'); el.className = 'sz-input spk-input spk-ctrl'; el.oninput = () => put(id, el.value); }\n    else if (tag === 'textarea') { el = document.createElement('textarea'); el.className = 'sz-textarea spk-input spk-ctrl'; el.oninput = () => put(id, el.value); }\n    else { el = document.createElement('div'); el.className = 'spk-label spk-ctrl'; }\n    el.id = 'ctrl_' + id; host.appendChild(el); place(el, x, y, w, h, parent, tag === 'input' || tag === 'textarea');\n    if (tag === 'input' || tag === 'textarea') el.value = text || ''; else el.innerText = text || '';\n  };\n  const create = (tag, x, y, w, h, text, fid) => {\n    const id = fid !== undefined ? Number(fid) : S.id++;\n    const init = tag === 'checkbox' ? '0' : tag === 'select' ? text.split('|')[0] : tag === 'slider' ? (text.split('|')[2] ?? '0') : (tag === 'input' || tag === 'textarea') ? text : null;\n    if (init !== null) S.texts.set(id, init);\n    add(id, tag, Number(x), Number(y), Number(w), Number(h), text, S.layout.length ? S.layout[S.layout.length - 1] : 0);\n    return BigInt(id);\n  };\n  const imgs = new Map(), img = u => {\n    const key = typeof SB_FILES !== 'undefined' && SB_FILES.get(u) || u;   // lo bajado con net.download está en memoria\n    let i = imgs.get(key);\n    if (!i) {\n      // si no está junto a la página, se prueba en assets/img/ y en img/\n      i = new Image(); const alt = key !== u || /^(?:[a-z]+:|\\/|assets\\/|img\\/)/i.test(u) ? [] : ['assets/img/' + u, 'img/' + u];\n      i.onerror = () => { const n = alt.shift(); if (n) i.src = n; };\n      i.addEventListener('load', () => { S.dirty = true; });\n      i.src = key; imgs.set(key, i);\n    }\n    return i;\n  };\n  let audio = null, actx = null;\n  // ui.font: familia para el texto dibujado (si no existe, monoespaciada) y para los controles\n  let family = '', ST = null;\n  const fontOf = (size, name) => size + 'px ' + (name ? '\"' + name + '\", ' : '') + 'monospace';\n  const setFont = f => { if (f !== lfont) ctx.font = lfont = f; };\n  // columna automática (ui.stack): se apuntan los elementos y al cerrar se miden y se centran\n  const layoutStack = () => {\n    const gap = ST.gap, W = LW(), H = LH(), maxW = Math.max(40, W - 16), rows = [];\n    for (const m of ST.items) {\n      if (m[0] === 'text') {\n        const [, t, size, c, name] = m; setFont(fontOf(size, name));\n        const lines = [''];   // si no cabe, se parte por palabras\n        for (const word of t.split(' ')) { const cur = lines[lines.length - 1], next = cur ? cur + ' ' + word : word; if (cur && ctx.measureText(next).width > maxW) lines.push(word); else lines[lines.length - 1] = next; }\n        const lh = Math.round(size * 1.3);\n        rows.push({ h: lh * lines.length, draw: y => { ctx.fillStyle = c; setFont(fontOf(size, name)); lines.forEach((l, i) => ctx.fillText(l, Math.round((W - ctx.measureText(l).width) / 2 - S.cx), y + i * lh + size - S.cy)); } });\n      } else if (m[0] === 'image') {   // las imágenes seguidas comparten fila\n        let row = rows[rows.length - 1];\n        if (!row || !row.imgs || row.w + gap + m[2] > maxW) { row = { h: 0, w: -gap, imgs: [] }; rows.push(row); }\n        row.imgs.push(m); row.w += gap + m[2]; row.h = Math.max(row.h, m[3]);\n      } else if (m[0] === 'space') rows.push({ h: m[1], draw: () => {} });\n      else {\n        const el = document.getElementById('ctrl_' + m[1]); if (!el) continue;\n        const b = el.parentElement && el.parentElement.tagName === 'LABEL' ? el.parentElement : el;\n        b.dataset.stack = '1';\n        rows.push({ h: b.offsetHeight, draw: y => { b.style.position = 'absolute'; b.style.left = Math.round((W - b.offsetWidth) / 2 - S.cx) + 'px'; b.style.top = Math.round(y - S.cy) + 'px'; } });\n      }\n    }\n    let y = Math.max(0, Math.round((H - rows.reduce((s, r) => s + r.h, 0) - gap * Math.max(0, rows.length - 1)) / 2));\n    for (const r of rows) {\n      if (r.imgs) {\n        let x = Math.round((W - r.w) / 2 - S.cx);\n        for (const [, u, w, h] of r.imgs) { const i = img(u), px = x, py = y + Math.round((r.h - h) / 2) - S.cy, d = () => { if (i.naturalWidth) ctx.drawImage(i, px, py, w, h); }; if (i.complete) d(); else i.addEventListener('load', d, { once: true }); x += w + gap; }\n      } else r.draw(y);\n      y += r.h + gap;\n    }\n    ST = null;\n  };\n  // modo SVG: un «ctx» con las mismas funciones del lienzo que dibuja elementos vectoriales. Tras ui.clear se\n  // reutilizan los del fotograma anterior (sin parpadeo) y los que sobren se quitan antes de pintar\n  const svgContext = el => {\n    const NS = 'http://www.w3.org/2000/svg', measure = document.createElement('canvas').getContext('2d');\n    let at = 0, pending = false, tf = '', path = null;\n    const saved = [];\n    const sweep = () => { pending = false; while (el.childNodes.length > at) el.lastChild.remove(); };\n    const set = (n, attrs) => { for (const k in attrs) { const v = String(attrs[k]); if (n.getAttribute(k) !== v) n.setAttribute(k, v); } return n; };\n    const node = (tag, attrs) => {\n      if (at >= 20000) { el.firstChild.remove(); at--; }   // sin ui.clear no se acumula sin límite\n      let n = el.childNodes[at];\n      if (!n || n.localName !== tag) { const m = document.createElementNS(NS, tag); if (n) el.replaceChild(m, n); else el.appendChild(m); n = m; }\n      at++;\n      return set(n, attrs);\n    };\n    const opaque = c => !/^(rgba|hsla|transparent)|^#([0-9a-f]{4}|[0-9a-f]{8})$/i.test(String(c).trim());\n    const box = (x, y, w, h) => ({ x: Math.min(x, x + w), y: Math.min(y, y + h), width: Math.abs(w), height: Math.abs(h) });\n    return {\n      fillStyle: '#000', strokeStyle: '#000', font: '10px monospace',\n      clearRect() { at = 0; if (!pending) { pending = true; requestAnimationFrame(sweep); } },\n      fillRect(x, y, w, h) {\n        if (!tf && x <= 0 && y <= 0 && x + w >= LW() && y + h >= LH() && opaque(this.fillStyle)) { at = 0; if (!pending) { pending = true; requestAnimationFrame(sweep); } }\n        node('rect', { ...box(x, y, w, h), fill: this.fillStyle, transform: tf });\n      },\n      beginPath() { path = { d: '', arc: null }; },\n      arc(x, y, r) { path.arc = [x, y, r]; },\n      moveTo(x, y) { path.d += 'M' + x + ' ' + y; },\n      lineTo(x, y) { path.d += 'L' + x + ' ' + y; },\n      fill() { if (path && path.arc) node('circle', { cx: path.arc[0], cy: path.arc[1], r: Math.max(0, path.arc[2]), fill: this.fillStyle, transform: tf }); },\n      stroke() { if (path) node('path', { d: path.d, stroke: this.strokeStyle, 'stroke-width': 1, fill: 'none', transform: tf }); },\n      fillText(t, x, y) {\n        const n = node('text', { x, y, fill: this.fillStyle, transform: tf, style: 'white-space:pre;font:' + this.font });\n        if (n.textContent !== String(t)) n.textContent = t;\n      },\n      measureText(t) { measure.font = this.font; return measure.measureText(t); },\n      drawImage(i, ...a) {\n        if (!i.naturalWidth) return;\n        if (a.length < 8) {\n          const [x, y, w = i.naturalWidth, h = i.naturalHeight] = a;\n          node('image', { href: i.src, ...box(x, y, w, h), preserveAspectRatio: 'none', transform: tf });\n        } else {   // trozo de una hoja de sprites: un <svg> interior que recorta\n          const [sx, sy, sw, sh, x, y, w, h] = a, g = node('g', { transform: tf });\n          const s = g.firstChild || g.appendChild(document.createElementNS(NS, 'svg'));\n          set(s, { ...box(x, y, w, h), viewBox: [sx, sy, sw, sh].join(' '), preserveAspectRatio: 'none' });\n          const m = s.firstChild || s.appendChild(document.createElementNS(NS, 'image'));\n          set(m, { href: i.src, width: i.naturalWidth, height: i.naturalHeight });\n        }\n      },\n      save() { saved.push(tf); }, restore() { tf = saved.pop() ?? ''; },\n      translate(x, y) { tf += 'translate(' + x + ' ' + y + ')'; },\n      rotate(r) { tf += 'rotate(' + r * 180 / Math.PI + ')'; },\n      scale(x, y) { tf += 'scale(' + x + ' ' + y + ')'; },\n    };\n  };\n  const toSvg = () => {\n    if (svg) return;\n    svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');\n    svg.id = 'spk-svg';\n    svg.setAttribute('width', LW()); svg.setAttribute('height', LH());\n    svg.style.cssText = 'position:absolute;left:0;top:0;z-index:1;display:block;overflow:hidden;touch-action:none;user-select:none';\n    cv.after(svg); cv.style.visibility = 'hidden';\n    ctx = svgContext(svg); lfont = ''; if (!S.cmode) ops = null; else S.dirty = true;\n    if (S.fixed) center();\n  };\n  if (BR) setTimeout(() => BR.ready(), 0);\n  const api = {\n    S, create, add,\n    window(t, w, h) { document.title = t; w = Number(w); h = Number(h); if (w > 0 && h > 0 && !fluid()) { S.fixed = { w, h }; cv.width = w; cv.height = h; S.res = 1; ops = []; lfont = ''; if (svg) { svg.setAttribute('width', w); svg.setAttribute('height', h); } center(); } },\n    wait: ms => new Promise(r => setTimeout(r, Math.max(0, Number(ms)))),\n    // con ventana de tamaño fijo, el color de ui.clear cubre también lo que sobre alrededor\n    clear(c) { ST = null; ctx.fillStyle = c; ctx.fillRect(0, 0, LW(), LH()); if (S.fixed && S.bg !== c) margins(c); },\n    rect(x, y, w, h, c) { ctx.fillStyle = c; ctx.fillRect(Number(x), Number(y), Number(w), Number(h)); },\n    circle(x, y, r, c) { ctx.fillStyle = c; ctx.beginPath(); ctx.arc(Number(x), Number(y), Number(r), 0, 6.2832); ctx.fill(); },\n    line(x1, y1, x2, y2, c) { ctx.strokeStyle = c; ctx.beginPath(); ctx.moveTo(Number(x1), Number(y1)); ctx.lineTo(Number(x2), Number(y2)); ctx.stroke(); },\n    text(x, y, t, c, size, fam) { ctx.fillStyle = c; setFont(fontOf(size ?? 16, fam ?? family)); ctx.fillText(t, Number(x), Number(y)); },\n    textCenter(y, t, size, c, fam) { ctx.fillStyle = c; setFont(fontOf(Number(size), fam ?? family)); ctx.fillText(t, Math.round((LW() - ctx.measureText(t).width) / 2 - S.cx), Number(y)); },\n    font(n) {\n      family = String(n).replace(/[^\\p{L}\\p{N} _-]/gu, '');\n      let st = document.getElementById('spk-font');\n      if (!st) { st = document.createElement('style'); st.id = 'spk-font'; document.head.appendChild(st); }\n      const css = family ? '#spk-ui-layer .spk-ctrl{font-family:\"' + family + '\",system-ui,sans-serif !important}' : '';\n      if (st.textContent !== css) st.textContent = css;\n    },\n    stack(gap) { ST = { gap: Number(gap), items: [] }; },\n    stackText(t, size, c, fam) { if (ST) ST.items.push(['text', String(t), Number(size), c, fam ?? family]); },\n    stackImage(u, w, h) { if (ST) ST.items.push(['image', u, Number(w), Number(h)]); },\n    stackSpace(h) { if (ST) ST.items.push(['space', Number(h)]); },\n    stackUi(id) { if (ST) ST.items.push(['ui', Number(id)]); },\n    stackEnd() { if (ST) layoutStack(); },\n    sprite(u, sx, sy, sw, sh, x, y, w, h) { const i = img(u), f = () => ctx.drawImage(i, Number(sx), Number(sy), Number(sw), Number(sh), Number(x), Number(y), Number(w), Number(h)); if (i.complete) f(); else i.addEventListener('load', f, { once: true }); },\n    spriteEx(u, sx, sy, sw, sh, x, y, w, h, a, f) { const i = img(u), fl = Number(f), d = () => { ctx.save(); ctx.translate(Number(x) + Number(w) / 2, Number(y) + Number(h) / 2); ctx.rotate(Number(a) * Math.PI / 180); ctx.scale(fl & 1 ? -1 : 1, fl & 2 ? -1 : 1); ctx.drawImage(i, Number(sx), Number(sy), Number(sw), Number(sh), -Number(w) / 2, -Number(h) / 2, Number(w), Number(h)); ctx.restore(); }; if (i.complete) d(); else i.addEventListener('load', d, { once: true }); },\n    tone(hz, ms) { try { const AC = window.AudioContext || window.webkitAudioContext; actx = actx || new AC(); const o = actx.createOscillator(), g = actx.createGain(); o.type = 'square'; o.frequency.value = Number(hz); g.gain.value = 0.08; o.connect(g); g.connect(actx.destination); o.start(); o.stop(actx.currentTime + Math.max(1, Number(ms)) / 1000); } catch (e) { console.error(e); } },\n    image(u, x, y, w, h) { const i = img(u), f = () => w === undefined ? ctx.drawImage(i, Number(x), Number(y)) : ctx.drawImage(i, Number(x), Number(y), Number(w), Number(h)); if (i.complete) f(); else i.addEventListener('load', f, { once: true }); },\n    box(kind, gap, cols, fid) { const tag = kind === 0n ? 'row' : kind === 1n ? 'col' : 'grid'; const id = Number(create(tag, 0, 0, 0, 0, Math.max(Number(gap), 0) + '|' + Math.max(Number(cols), 1), fid)); S.layout.push(id); return BigInt(id); },\n    end() { if (!S.layout.pop()) throw new SbError('ui.end(): no hay ningún contenedor abierto'); },\n    setText(id, t) { if (!BR) S.texts.set(Number(id), t); const el = document.getElementById('ctrl_' + id); if (!el) return; if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') el.value = t; else el.innerText = t; },\n    set(id, prop, v) { const el = document.getElementById('ctrl_' + id); if (!el) return; const box = el.parentElement && el.parentElement.tagName === 'LABEL' ? el.parentElement : el; const on = v === 'true' || v === '1' || v === 'True', px = x => v + 'px'; switch (String(prop).toLowerCase()) { case 'enabled': el.disabled = !on; el.style.opacity = on ? '' : '0.5'; el.style.pointerEvents = on ? '' : 'none'; break; case 'visible': box.style.display = on ? '' : 'none'; break; case 'left': box.style.left = px(); break; case 'top': box.style.top = px(); break; case 'width': box.style.width = px(); break; case 'height': box.style.height = px(); break; case 'backcolor': box.style.setProperty('background', v, 'important'); break; case 'forecolor': box.style.setProperty('color', v, 'important'); break; case 'fontsize': box.style.fontSize = px(); break; case 'align': box.style.justifyContent = v; box.style.textAlign = v; break; case 'value': el.value = v; if (!BR) S.texts.set(Number(id), el.value); break; case 'checked': el.checked = on; if (!BR) S.texts.set(Number(id), on ? '1' : '0'); break; } },\n    getText: id => S.texts.get(Number(id)) ?? '',\n    clicked(id) { id = Number(id); const r = S.clicked.has(id); S.clicked.delete(id); return r; },\n    checked: id => S.texts.get(Number(id)) === '1',\n    value(id) { const n = parseInt((S.texts.get(Number(id)) ?? '').trim(), 10); return Number.isNaN(n) ? 0n : BigInt(n); },\n    theme(n) { if (n === 'center') return centerMode(); if (n === 'svg') return toSvg(); S.theme = n === 'light' ? 'light' : 'dark'; document.documentElement.setAttribute('data-theme', S.theme); },\n    keyDown: k => S.keys.has(k),\n    play(u, loop, vol) { try { if (loop && audio) audio.pause(); const a = new Audio(u); a.loop = !!loop; a.volume = vol ?? 1; a.play(); if (loop) audio = a; } catch (e) { console.error(e); } },\n    stop() { if (audio) { audio.pause(); audio = null; } },\n  };\n  // se apunta cada dibujo; ui.clear empieza la lista de nuevo (con la fuente que haya puesta)\n  const raw = {};\n  for (const n of ['clear', 'rect', 'circle', 'line', 'text', 'textCenter', 'font', 'stack', 'stackText', 'stackImage', 'stackSpace', 'stackUi', 'stackEnd', 'sprite', 'spriteEx', 'image']) {\n    const f = raw[n] = api[n];\n    api[n] = (...a) => {\n      if (S.cmode) {   // con `center` solo se apunta; se pinta todo junto, ya centrado, en el siguiente fotograma\n        if (n === 'clear') { S.bg2 = a[0]; ops = [['font', [family]]]; if (S.fixed && S.bg !== a[0]) margins(a[0]); }\n        else { if (n === 'font') f(...a); ops.push([n, a]); if (ops.length > 5000) ops.shift(); }\n        S.dirty = true; return;\n      }\n      if (n === 'clear') ops = svg ? null : [['font', [family]]];\n      if (ops) { if (ops.length < 5000) ops.push([n, a]); else ops = null; }   // sin ui.clear no se guarda sin límite\n      return f(...a);\n    };\n  }\n  const bounds = () => {\n    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;\n    const grow = (x, y, w, h) => { x = Number(x); y = Number(y); x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x + Number(w)); y1 = Math.max(y1, y + Number(h)); };\n    for (const [n, a] of ops) {\n      if (n === 'rect') grow(a[0], a[1], a[2], a[3]);\n      else if (n === 'circle') grow(Number(a[0]) - Number(a[2]), Number(a[1]) - Number(a[2]), 2 * Number(a[2]), 2 * Number(a[2]));\n      else if (n === 'line') grow(Math.min(Number(a[0]), Number(a[2])), Math.min(Number(a[1]), Number(a[3])), Math.abs(Number(a[2]) - Number(a[0])), Math.abs(Number(a[3]) - Number(a[1])));\n      else if (n === 'text') { const size = Number(a[4] ?? 16); ctx.font = fontOf(size, a[5] ?? family); grow(a[0], Number(a[1]) - size, ctx.measureText(a[2]).width, size * 1.25); }\n      else if (n === 'textCenter') { y0 = Math.min(y0, Number(a[0]) - Number(a[2])); y1 = Math.max(y1, Number(a[0]) + Number(a[2]) / 4); }   // ya va centrado a lo ancho\n      else if (n === 'image') { const i = img(a[0]); if (a[3] !== undefined) grow(a[1], a[2], a[3], a[4]); else if (i.naturalWidth) grow(a[1], a[2], i.naturalWidth, i.naturalHeight); }\n      else if (n === 'sprite' || n === 'spriteEx') grow(a[5], a[6], a[7], a[8]);\n    }\n    for (const e of layer.querySelectorAll(':scope > .spk-ctrl')) if (e.offsetWidth && !e.dataset.stack) grow(e.offsetLeft, e.offsetTop, e.offsetWidth, e.offsetHeight);\n    lfont = '';\n    if (y1 < y0) return null;\n    if (x1 < x0) { x0 = 0; x1 = LW(); }\n    return [x0, y0, x1 - x0, y1 - y0];\n  };\n  const renderCentered = () => {\n    const W = LW(), H = LH(), b = fluid() ? null : bounds();\n    const shift = (lo, size, room) => size <= room ? Math.round((room - size) / 2 - lo) : 0;   // si no cabe, no se mueve\n    const dx = b ? shift(b[0], b[2], W) : 0, dy = b ? shift(b[1], b[3], H) : 0;\n    const key = dx + ',' + dy + ',' + W + ',' + H;\n    if (!S.dirty && key === S.key) return;\n    S.dirty = false; S.key = key; S.cx = dx; S.cy = dy;\n    if (S.bg2) { ctx.fillStyle = S.bg2; ctx.fillRect(0, 0, W, H); } else ctx.clearRect(0, 0, W, H);\n    ctx.save(); ctx.translate(dx, dy); lfont = '';\n    const st = ST, fam = family; ST = null;\n    for (const [n, a] of ops) raw[n](...a);\n    ST = st; if (family !== fam) raw.font(fam);\n    ctx.restore(); lfont = '';\n    placeLayer();\n  };\n  const centerMode = () => {\n    if (S.cmode) return;\n    S.cmode = true; S.dirty = true; ops = ops || [];\n    const tick = () => { try { renderCentered(); } catch (e) { console.error(e); } requestAnimationFrame(tick); };\n    requestAnimationFrame(tick);\n  };\n  replay = () => {\n    if (S.cmode) { S.dirty = true; return false; }\n    if (!ops) return false;\n    const st = ST, fam = family;\n    for (const [n, a] of ops) raw[n](...a);\n    ST = st; if (family !== fam) raw.font(fam);\n    return true;\n  };\n  return api;\n})();\n// builtins del lenguaje (las llama el código generado)\nconst ui_window = (t, w, h) => sbui.window(t, w, h);\nui_wait = ms => { sb_flush(); return sbui.wait(ms); };\nconst ui_draw_clear = c => sbui.clear(c), ui_draw_text = (x, y, t, c) => sbui.text(x, y, t, c), ui_draw_text_size = (x, y, t, s, c) => sbui.text(x, y, t, c, Number(s));\nconst ui_draw_text_center = (y, t, s, c) => sbui.textCenter(y, t, s, c), ui_ui_font = n => sbui.font(n);\nconst ui_draw_stack = g => sbui.stack(g), ui_draw_stack_text = (t, s, c) => sbui.stackText(t, s, c), ui_draw_stack_image = (p, w, h) => sbui.stackImage(p, w, h);\nconst ui_draw_stack_space = h => sbui.stackSpace(h), ui_draw_stack_ui = id => sbui.stackUi(id), ui_draw_stack_end = () => sbui.stackEnd();\nconst ui_draw_circle = (x, y, r, c) => sbui.circle(x, y, r, c), ui_draw_rect = (x, y, w, h, c) => sbui.rect(x, y, w, h, c), ui_draw_line = (a, b, c2, d, c) => sbui.line(a, b, c2, d, c);\nconst ui_draw_image = (p, x, y) => sbui.image(p, x, y), ui_draw_image_size = (p, x, y, w, h) => sbui.image(p, x, y, w, h);\nconst ui_draw_sprite_ex = (p, sx, sy, sw, sh, x, y, w, h, a, f) => sbui.spriteEx(p, sx, sy, sw, sh, x, y, w, h, a, f), ui_play_tone = (hz, ms) => sbui.tone(hz, ms);\nconst ui_draw_sprite = (p, sx, sy, sw, sh, x, y, w, h) => sbui.sprite(p, sx, sy, sw, sh, x, y, w, h);\nconst ui_ui_button = (x, y, w, h, t) => sbui.create('button', x, y, w, h, t), ui_ui_textbox = (x, y, w, h) => sbui.create('input', x, y, w, h, ''), ui_ui_textarea = (x, y, w, h) => sbui.create('textarea', x, y, w, h, '');\nconst ui_ui_label = (x, y, w, h, t) => sbui.create('label', x, y, w, h, t), ui_ui_checkbox = (x, y, w, h, t) => sbui.create('checkbox', x, y, w, h, t), ui_ui_select = (x, y, w, h, o) => sbui.create('select', x, y, w, h, o);\nconst ui_ui_slider = (x, y, w, h, mn, mx, v) => sbui.create('slider', x, y, w, h, mn + '|' + mx + '|' + v);\nconst ui_ui_box = (k, g, c) => sbui.box(k, g, c), ui_ui_end = () => sbui.end();\nconst ui_ui_set_text = (id, t) => sbui.setText(id, t), ui_ui_get_text = id => sbui.getText(id), ui_ui_set = (id, p, v) => sbui.set(id, p, v), ui_ui_clicked = id => sbui.clicked(id), ui_ui_checked = id => sbui.checked(id), ui_ui_value = id => sbui.value(id), ui_ui_theme = n => sbui.theme(n);\nconst ui_key_down = k => sbui.keyDown(k), ui_mouse_x = () => BigInt(Math.round(sbui.S.mx)), ui_mouse_y = () => BigInt(Math.round(sbui.S.my));\nconst ui_play_sound = p => sbui.play(p, false), ui_play_sound_loop = p => sbui.play(p, true, 1), ui_play_sound_loop_volume = (p, v) => sbui.play(p, true, Number(v) / 100), ui_stop_sound = () => sbui.stop();\nnat_time_sleep = ms => { sb_flush(); return sbui.wait(Number(ms) * 1000); };\n"};

};
defs["./sugar"] = function (module, exports, require) {
'use strict';
// Port de src/sugar.rs: variables de arriba que usan las funciones → globales; int donde se espera float → float(x)
const { forExprs } = require('./hof');

function free(body, scope, out) {
  const use = n => { if (!scope.some(s => s.has(n))) out.add(n); };
  const ex = e => {
    if (!e) return;
    switch (e.k) {
      case 'Var': use(e.n); break;
      case 'Un': case 'Field': ex(e.e); break;
      case 'Bin': ex(e.l); ex(e.r); break;
      case 'Index': ex(e.e); ex(e.i); break;
      case 'Call': use(e.n); e.a.forEach(ex); break;   // una variable de tipo función se llama como una función
      case 'Arr': case 'Bind': e.a.forEach(ex); break;
      case 'Lit': e.fields.forEach(f => ex(f[1])); break;
      case 'Dict': e.pairs.forEach(([k, v]) => { ex(k); ex(v); }); break;
    }
  };
  const inner = (b, extra) => { scope.push(new Set(extra != null ? [extra] : [])); free(b, scope, out); scope.pop(); };
  for (const s of body) {
    switch (s.k) {
      case 'Let': ex(s.init); scope[scope.length - 1].add(s.name); break;
      case 'Assign': ex(s.target); ex(s.value); break;
      case 'Expr': ex(s.e); break;
      case 'If': ex(s.cond); inner(s.then); inner(s.els); break;
      case 'While': ex(s.cond); inner(s.body); break;
      case 'Range': ex(s.from); ex(s.to); inner(s.body, s.var); break;
      case 'Each': ex(s.iter); inner(s.body, s.var); break;
      case 'Try': inner(s.body); inner(s.handler, s.var); break;
      case 'Return': ex(s.e); break;
    }
  }
}

function autoGlobals(p) {
  const used = new Set();
  for (const f of p.funcs) free(f.body, [new Set(f.params.map(x => x[0]))], used);
  // de abajo arriba: si `b` es global y vale `a + 1`, `a` también tiene que serlo
  for (let i = p.stmts.length - 1; i >= 0; i--) {
    const s = p.stmts[i];
    if (s.k === 'Let' && (s.global || used.has(s.name))) {
      s.global = true;
      free([{ k: 'Expr', e: s.init }], [new Set()], used);
    }
  }
}

function toFloat(p, marks) {
  if (!marks.size) return;
  const f = e => {
    if (!marks.has(e)) return;
    marks.delete(e);
    const inner = Object.assign({}, e);
    for (const k of Object.keys(e)) if (k !== 'line') delete e[k];
    e.k = 'Call'; e.n = 'float'; e.a = [inner];
  };
  forExprs(p.stmts, f);
  for (const fd of p.funcs) forExprs(fd.body, f);
}
module.exports = { autoGlobals, toFloat };

};
defs["./web"] = function (module, exports, require) {
'use strict';
// Cargador de navegador: compila <script type="text/sb" src="main.sb"> (o con el código dentro) y sustituye la página por el resultado
function autorun(api) {
  if (typeof document === 'undefined' || !document.querySelectorAll) return;
  const go = () => {
    const tags = document.querySelectorAll('script[type="text/sb"]');
    if (!tags.length) return;
    const get = u => { try { const x = new XMLHttpRequest(); x.open('GET', u, false); x.send(); return x.status === 200 || x.status === 0 && x.responseText ? x.responseText : null; } catch (e) { return null; } };
    const t = tags[0];
    const src = t.getAttribute('src');
    const code = src ? get(src) : t.textContent;
    if (code === null) { document.body.textContent = 'No puedo leer ' + src; return; }
    const base = src ? src.replace(/[^\/]*$/, '') : '';
    try {
      const r = api.build(code, {
        kind: 'Html', min: true, title: document.title || (src ? src.replace(/^.*\//, '').replace(/\.[^.]*$/, '') : 'sb'),
        loadSource: n => { const a = get(base + n + '.sb'); return a !== null ? a : get(base + 'lib/' + n + '.sb'); }
      });
      document.open(); document.write(r.code); document.close();
    } catch (e) {
      const pre = document.createElement('pre');
      pre.style.cssText = 'color:#ff7b72;background:#111;padding:12px;white-space:pre-wrap';
      pre.textContent = String(e && e.message || e);
      document.body.appendChild(pre);
    }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
}
module.exports = { autorun };

};
const cache = {};
function req(n) {
  if (!defs[n]) throw new Error('módulo no encontrado: ' + n);
  if (cache[n]) return cache[n].exports;
  const m = cache[n] = { exports: {} };
  defs[n](m, m.exports, req);
  return m.exports;
}
const api = req('./index');
if (typeof document !== 'undefined') req('./web').autorun(api);
if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Sb2js = api;
})(typeof self !== 'undefined' ? self : this);
