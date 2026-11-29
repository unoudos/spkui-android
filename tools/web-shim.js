// web-shim.js — entorno mínimo "Bun/Node" para correr sporkc.js en un navegador / WebView / Worker.
//
// sporkc.js (el compilador de Spork, un bundle de Bun) solo toca el sistema a través de:
//   Bun.file / Bun.write / Bun.env / Bun.which / Bun.spawn …, process.*, y los módulos fs / path / url.
// Aquí se implementan sobre un objeto `host` SÍNCRONO que pone la plataforma:
//   · Android (WebView): XHR síncrono contra /__fs/… del servidor local (lo atiende Kotlin)
//   · Node (tests):      fs real
//
// host = {
//   readText(p)  -> string | null            readBytes(p) -> Uint8Array | null
//   stat(p)      -> {isDir,isFile,size,mtimeMs} | null
//   readDir(p)   -> string[] | null
//   writeFile?(p, data)                       (opcional; sin él, escribir lanza error)
//   stdout?(s)   stderr?(s)                   (opcional)
//   cwd: '/app', sporkDir: '/spork', env?: {}
// }
(function (root) {
  'use strict';

  function enoent(p, op) {
    const e = new Error("ENOENT: no such file or directory, " + (op || 'open') + " '" + p + "'");
    e.code = 'ENOENT';
    return e;
  }

  // ── Buffer mínimo ──────────────────────────────────────────────────────────
  class Buf extends Uint8Array {
    static from(x, enc) {
      if (typeof x === 'string') {
        if (enc === 'base64' || enc === 'base64url') {
          const bin = atob(x.replace(/-/g, '+').replace(/_/g, '/'));
          const u = new Buf(bin.length);
          for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
          return u;
        }
        if (enc === 'hex') {
          const u = new Buf(x.length >> 1);
          for (let i = 0; i < u.length; i++) u[i] = parseInt(x.substr(i * 2, 2), 16);
          return u;
        }
        const b = new TextEncoder().encode(x);
        const u = new Buf(b.length);
        u.set(b);
        return u;
      }
      if (x instanceof ArrayBuffer) return new Buf(x);
      const n = x.length != null ? x.length : x.byteLength;
      const u = new Buf(n);
      u.set(x);
      return u;
    }
    static alloc(n, fill) { const b = new Buf(n); if (fill) b.fill(fill); return b; }
    static allocUnsafe(n) { return new Buf(n); }
    static isBuffer(x) { return x instanceof Buf; }
    static byteLength(s) { return new TextEncoder().encode(String(s)).length; }
    static concat(list, total) {
      const n = total != null ? total : list.reduce((a, b) => a + b.length, 0);
      const out = new Buf(n);
      let o = 0;
      for (const b of list) { out.set(b, o); o += b.length; }
      return out;
    }
    toString(enc) {
      if (enc === 'base64' || enc === 'base64url') {
        let s = '';
        for (let i = 0; i < this.length; i += 0x8000) s += String.fromCharCode.apply(null, this.subarray(i, i + 0x8000));
        const b = btoa(s);
        return enc === 'base64url' ? b.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : b;
      }
      if (enc === 'hex') return Array.from(this, (b) => b.toString(16).padStart(2, '0')).join('');
      return new TextDecoder().decode(this);
    }
  }

  // ── path (POSIX) ───────────────────────────────────────────────────────────
  function normParts(parts, abs) {
    const out = [];
    for (const p of parts) {
      if (!p || p === '.') continue;
      if (p === '..') {
        if (out.length && out[out.length - 1] !== '..') out.pop();
        else if (!abs) out.push('..');
      } else out.push(p);
    }
    return out;
  }

  function makePath(getCwd) {
    const path = {
      sep: '/',
      delimiter: ':',
      isAbsolute: (p) => p.startsWith('/'),
      normalize(p) {
        if (p === '') return '.';
        const abs = p.startsWith('/'), trail = p.endsWith('/');
        let r = normParts(p.split('/'), abs).join('/');
        if (!r && !abs) r = '.';
        if (r && trail) r += '/';
        return (abs ? '/' : '') + r;
      },
      join(...a) {
        const j = a.filter((x) => x !== '').join('/');
        return j ? path.normalize(j) : '.';
      },
      resolve(...a) {
        let r = '', abs = false;
        for (let i = a.length - 1; i >= -1 && !abs; i--) {
          const s = i >= 0 ? a[i] : getCwd();
          if (!s) continue;
          r = s + '/' + r;
          abs = s.startsWith('/');
        }
        const n = normParts(r.split('/'), abs).join('/');
        return abs ? '/' + n : n || '.';
      },
      dirname(p) {
        if (!p) return '.';
        let end = p.length;
        while (end > 1 && p[end - 1] === '/') end--;
        const s = p.slice(0, end), i = s.lastIndexOf('/');
        if (i === -1) return '.';
        if (i === 0) return '/';
        return s.slice(0, i).replace(/\/+$/, '') || '/';
      },
      basename(p, ext) {
        let end = p.length;
        while (end > 1 && p[end - 1] === '/') end--;
        const s = p.slice(0, end);
        let b = s.slice(s.lastIndexOf('/') + 1);
        if (ext && b !== ext && b.endsWith(ext)) b = b.slice(0, -ext.length);
        return b;
      },
      extname(p) {
        const b = path.basename(p);
        if (b === '..') return '';
        const i = b.lastIndexOf('.');
        return i <= 0 ? '' : b.slice(i);
      },
      relative(from, to) {
        const f = path.resolve(from).split('/').filter(Boolean);
        const t = path.resolve(to).split('/').filter(Boolean);
        let i = 0;
        while (i < f.length && i < t.length && f[i] === t[i]) i++;
        return [...f.slice(i).map(() => '..'), ...t.slice(i)].join('/');
      },
      parse(p) {
        const base = path.basename(p), ext = path.extname(p);
        return { root: p.startsWith('/') ? '/' : '', dir: path.dirname(p), base, ext, name: ext ? base.slice(0, -ext.length) : base };
      },
    };
    path.posix = path;
    return path;
  }

  const unsupportedProxy = (label) =>
    new Proxy({}, {
      get(_t, k) {
        if (typeof k === 'symbol' || k === 'then' || k === 'default' || k === '__esModule') return undefined;
        return () => { throw new Error(label + '.' + String(k) + ' no está disponible en el navegador'); };
      },
    });

  // ── entorno ────────────────────────────────────────────────────────────────
  function makeEnv(host) {
    const cwd = () => host.cwd || '/app';
    const path = makePath(cwd);
    const env = Object.assign({ SPORK_DIR: host.sporkDir || '/spork' }, host.env || {});
    const out = (s) => host.stdout && host.stdout(String(s));
    const errw = (s) => host.stderr && host.stderr(String(s));

    // fs
    const needText = (p) => { const t = host.readText(p); if (t == null) throw enoent(p); return t; };
    const statObj = (s) => ({
      size: s.size || 0, mtimeMs: s.mtimeMs || 0, mtime: new Date(s.mtimeMs || 0),
      isDirectory: () => !!s.isDir, isFile: () => !!s.isFile, isSymbolicLink: () => false,
    });
    const fsBase = {
      existsSync: (p) => !!host.stat(String(p)),
      statSync(p, opts) {
        const s = host.stat(String(p));
        if (!s) { if (opts && opts.throwIfNoEntry === false) return undefined; throw enoent(p, 'stat'); }
        return statObj(s);
      },
      readFileSync(p, opts) {
        const enc = typeof opts === 'string' ? opts : opts && opts.encoding;
        if (enc) return needText(String(p));
        const b = host.readBytes(String(p));
        if (!b) throw enoent(p);
        return Buf.from(b);
      },
      readdirSync(p, opts) {
        const names = host.readDir(String(p));
        if (!names) throw enoent(p, 'scandir');
        if (opts && opts.withFileTypes) {
          return names.map((n) => {
            const s = host.stat(String(p) + '/' + n) || {};
            return { name: n, isDirectory: () => !!s.isDir, isFile: () => !!s.isFile, isSymbolicLink: () => false };
          });
        }
        return names;
      },
      writeFileSync(p, data) {
        if (!host.writeFile) throw new Error('escribir archivos no está disponible aquí (' + p + ')');
        host.writeFile(String(p), data);
      },
      mkdirSync() {},
      copyFileSync(a, b) {
        if (!host.writeFile) throw new Error('escribir archivos no está disponible aquí (' + b + ')');
        const bytes = host.readBytes(String(a));
        if (!bytes) throw enoent(a);
        host.writeFile(String(b), bytes);
      },
      unlinkSync() {},
      rmSync() {},
    };
    const fs = new Proxy(fsBase, {
      get(t, k) {
        if (k in t) return t[k];
        if (typeof k === 'symbol' || k === 'then' || k === 'default' || k === '__esModule') return undefined;
        return () => { throw new Error('fs.' + String(k) + ' no está disponible en el navegador'); };
      },
    });

    const url = {
      pathToFileURL: (p) => ({ href: 'file://' + path.resolve(p), toString() { return this.href; } }),
      fileURLToPath: (u) => String(u.href || u).replace(/^file:\/\//, ''),
    };

    const mods = new Proxy({ fs, path, url }, {
      get(t, k) {
        if (typeof k === 'symbol') return undefined;
        const name = String(k).replace(/^node:/, '');
        return name in t ? t[name] : unsupportedProxy(name);
      },
    });

    // Bun
    const STDOUT = { __std: 'out' }, STDERR = { __std: 'err' };
    const bunFile = (p) => ({
      path: p, name: p,
      exists: async () => { const s = host.stat(p); return !!s && !!s.isFile; },
      text: async () => needText(p),
      json: async () => JSON.parse(needText(p)),
      arrayBuffer: async () => {
        const b = host.readBytes(p);
        if (!b) throw enoent(p);
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      },
      bytes: async () => { const b = host.readBytes(p); if (!b) throw enoent(p); return b; },
      get size() { const s = host.stat(p); return s ? s.size : 0; },
    });
    const Bun = {
      env,
      version: '0.0.0-web',
      main: '',
      stdout: STDOUT,
      stderr: STDERR,
      file: bunFile,
      async write(dest, data) {
        let payload = data;
        if (data && typeof data.arrayBuffer === 'function' && data.path) payload = new Uint8Array(await data.arrayBuffer());
        if (dest === STDOUT) { out(typeof payload === 'string' ? payload : new TextDecoder().decode(payload)); return 0; }
        if (dest === STDERR) { errw(typeof payload === 'string' ? payload : new TextDecoder().decode(payload)); return 0; }
        if (!host.writeFile) throw new Error('escribir archivos no está disponible aquí (' + dest + ')');
        host.writeFile(String(dest), payload);
        return typeof payload === 'string' ? payload.length : payload.byteLength;
      },
      which: () => null,
      spawn() { throw new Error('Bun.spawn no está disponible en el navegador'); },
      spawnSync() { throw new Error('Bun.spawnSync no está disponible en el navegador'); },
      serve() { throw new Error('Bun.serve no está disponible en el navegador'); },
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      hash(s) { // FNV-1a 64 bits (solo se usa como huella de caché)
        let h = 0xcbf29ce484222325n;
        for (const c of new TextEncoder().encode(String(s))) { h ^= BigInt(c); h = (h * 0x100000001b3n) & 0xffffffffffffffffn; }
        return h;
      },
      CryptoHasher: class { constructor() { throw new Error('Bun.CryptoHasher no está disponible en el navegador'); } },
      Glob: class { constructor() { throw new Error('Bun.Glob no está disponible en el navegador'); } },
      // El compilador usa Transpiler solo para minificar (dentro de try/catch: si falla deja el código tal cual)
      // y para ts{} (no soportado en el navegador).
      // ts → js con sucrase (ts-strip.js, opcional: define globalThis.__sucrase). Sin minificar: con loader js devuelve el código igual.
      Transpiler: class {
        constructor(o) { this.loader = (o && o.loader) || 'js'; }
        transformSync(code) {
          const sc = root.__sucrase;
          if (this.loader === 'js' || this.loader === 'jsx') return String(code);
          if (!sc) throw new Error('ts-strip.js no está cargado: no se puede transpilar TypeScript');
          return sc.transform(String(code), { transforms: ['typescript'], disableESTransforms: true }).code;
        }
      },
    };

    const std = (w) => ({ write(s) { w(s); return true; }, isTTY: false, columns: 80, on() {}, once() {}, end() {} });
    const process = {
      env, argv: ['bun', '/spork/sporkc.js'], platform: 'linux', arch: 'arm64', pid: 1,
      version: 'v0.0.0', versions: {}, execPath: '/spork/bun',
      cwd, chdir() {}, exit(c) { const e = new Error('process.exit(' + c + ')'); e.exitCode = c; throw e; },
      on() {}, off() {}, once() {}, emit() {}, kill() {},
      nextTick: (f, ...a) => queueMicrotask(() => f(...a)),
      stdout: std(out), stderr: std(errw), stdin: { isTTY: false, on() {}, once() {} },
    };

    const meta = { main: false, dir: host.sporkDir || '/spork', path: (host.sporkDir || '/spork') + '/sporkc.js', url: 'file://' + (host.sporkDir || '/spork') + '/sporkc.js' };
    return { Bun, process, Buffer: Buf, mods, meta, path };
  }

  // ── API de alto nivel: compilar una app Spork visual (.htv / .htx / .spk) a HTML ──
  // factory = globalThis.__sporkc_factory (sporkc.web.js). Equivale a `spork --print-html archivo`.
  async function createCompiler(host, factory) {
    const env = makeEnv(host);
    const api = await factory(env.Bun, env.process, env.Buffer, env.mods, env.meta);
    return {
      api,
      path: env.path,
      isVisual: (source, dir) => api.isVisual(source, dir),
      async compileVisual(file) {
        const abs = env.path.resolve(file);
        const r = await api.compileVisual(abs);
        const warnings = (r.warnings || []).map(String);
        if (r.errors && r.errors.length) return { ok: false, errors: r.errors.map(String), warnings };
        const html = await api.withFavicon(r.html, null);
        return { ok: true, html, assets: r.assets || {}, backend: r.backend || null, meta: r.meta || null, warnings };
      },
    };
  }

  const api = { makeEnv, createCompiler, makePath, Buf };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.__sporkShim = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
