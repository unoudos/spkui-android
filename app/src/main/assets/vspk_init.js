window.__vspk_platform = 'android';

// ── Puerto del servidor HTTP IPC ─────────────────────────────────────────────
window.__vspk_ipc_port = __IPC_PORT__;
window.__vspk_ws_port  = __WS_PORT__;

// ── Dialogs — diferido hasta que el DOM esté listo ───────────────────────────
(function() {
  function __initDialogs() {
    /*__DIALOGS__*/
  }
  if (document.head) {
    __initDialogs();
  } else {
    document.addEventListener('DOMContentLoaded', __initDialogs);
  }
})();

// ── API nativa vspk ──────────────────────────────────────────────────────────
//
// __vspk.invoke(cmd, args?) → Promise<result>
//
//   IPC bidireccional real: POST http://127.0.0.1:<puerto>/invoke
//   La respuesta llega directamente en el await — sin postMessage de vuelta,
//   sin eval_tx, sin event loop intermedio.
//
//   Comandos: setTitle, close, dialog, notify, wifiScan, ping, clipboardRead, clipboardWrite,
//             watch, watchStop, fetch, env, readFile, writeFile, readJSON, writeJSON, exists, readDir,
//             toggleFullscreen, openDevtools, confirmClose, cancelClose, emit

window.__vspk = {

    // ── Núcleo IPC — fetch() real al servidor HTTP local ─────────────────────
    invoke: function(cmd, args) {
        return fetch(
            'http://127.0.0.1:' + window.__vspk_ipc_port + '/invoke',
            {
                method:  'POST',
                headers: { 'Content-Type': 'application/json; charset=utf-8' },
                body:    JSON.stringify(Object.assign({ cmd: cmd }, args || {}))
            }
        ).then(function(r) {
            return r.json();
        }).then(function(d) {
            if (d.ok === false) { throw new Error(d.error || 'IPC error'); }
            return d.result !== undefined ? d.result : d;
        });
    },

    // ── Aliases de conveniencia ───────────────────────────────────────────────
    setTitle:     function(t)            { return __vspk.invoke('setTitle',      { value: t }); },
    close:        function()             { return __vspk.invoke('close'); },
    notify:       function(title, body)  { return __vspk.invoke('notify',        { title: title, body: body }); },
    wifiScan:     function()             { return __vspk.invoke('wifiScan'); },
    ping:         function(host, timeout) { return __vspk.invoke('ping', { host: host, timeout: timeout || 2000 }); },
    confirmClose: function()             { return __vspk.invoke('confirmClose'); },
    cancelClose:  function()             { return __vspk.invoke('cancelClose'); },

    clipboard: {
        write: function(text) { return __vspk.invoke('clipboardWrite', { text: text }); },
        read:  function()     { return __vspk.invoke('clipboardRead'); },
    },

    // fetch nativo sin restricciones CORS
    // opts: { method, headers, body, timeout, redirect }
    fetch: function(url, opts) {
        opts = opts || {};
        var args = {
            url:      url,
            method:   opts.method   || 'GET',
            headers:  opts.headers  || {},
            timeout:  opts.timeout  || 15,
            redirect: opts.redirect || 'follow',
        };
        if (opts.body != null) {
            args.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
        }
        return __vspk.invoke('fetch', args);
    },

    dialog:    function(opts)                { return __vspk.invoke('dialog',    opts); },
    watchStop: function(id)                  { return __vspk.invoke('watchStop', { watchId: id }); },
    env:       function(key)                 { return __vspk.invoke('env',       key ? { key: key } : {}); },
    readFile:  function(path, enc)           { return __vspk.invoke('readFile',  { path: path, encoding: enc || 'utf8' }); },
    writeFile: function(path, data, enc)     { return __vspk.invoke('writeFile', { path: path, data: data, encoding: enc || 'utf8' }); },
    writeJSON: function(path, obj, pretty)   { return __vspk.invoke('writeFile', { path: path, data: JSON.stringify(obj, null, pretty ? 2 : 0), encoding: 'utf8' }); },
    readJSON:  function(path)                { return __vspk.invoke('readFile',  { path: path, encoding: 'utf8' }).then(function (t) { return JSON.parse(t); }); },
    exists:    function(path)                { return __vspk.invoke('exists',    { path: path }); },
    // SQLite (una base por nombre, en la carpeta de datos de la app). Una sentencia por llamada.
    // params: null | número | texto | bool | { $blob: base64 }
    sql: {
        open:  function(name)            { return __vspk.invoke('sqlOpen',  { name: name }); },
        exec:  function(db, sql, params) { return __vspk.invoke('sqlExec',  { db: db, sql: sql, params: params || [] }); },
        query: function(db, sql, params) { return __vspk.invoke('sqlQuery', { db: db, sql: sql, params: params || [] }); },
        close: function(db)              { return __vspk.invoke('sqlClose', { db: db }); },
        ping:  function()                { return __vspk.invoke('sqlPing',  {}); }
    },
    readDir:   function(path)                { return __vspk.invoke('readDir',   { path: path }); },
    emit:      function(event, payload)      { return __vspk.invoke('emit',      { event: event, payload: payload }); },

    // watch: push desde Rust — sigue usando postMessage porque es un evento async
    // que Rust emite cuando el archivo cambia, no una respuesta a una petición.
    watch: function(path, cb) {
        var id = ++window.__vspk._cbId;
        window.__vspk._cbs[id] = cb;
        __vspk.invoke('watch', { path: path, __cb: id });
        return id;
    },

    _cbId: 0,
    _cbs:  {}
};

// ── Eventos push de Rust → JS (watch, on_close:confirm) ──────────────────────
// Solo se usa para eventos que Rust inicia (no respuestas a peticiones).
window.addEventListener('message', function(e) {
    var d = e.data;

    // Notificación de cambio de archivo (watch)
    if (d && d.__vspk_reply != null) {
        var cb = window.__vspk._cbs[d.__vspk_reply];
        if (cb) {
            if (!d.__watch_keep) delete window.__vspk._cbs[d.__vspk_reply];
            cb(d.result);
        }
    }

    // on_close: confirm — Rust pide permiso para cerrar
    if (d && d.__vspk_wm === 'closeRequested') {
        window.dispatchEvent(new CustomEvent('vspk:closeRequested'));
    }
});

// ── WebSocket — canal bidireccional con procesos externos ────────────────────
// window.__vspk_ws_port contiene el puerto del servidor WS de vspk.
// __vspk.ws() devuelve una Promise<WebSocket> ya conectado.
// Uso:
//   const ws = await __vspk.ws();
//   ws.send(JSON.stringify({ cmd: 'eval', js: 'alert("hola")' }));
//   ws.onmessage = e => console.log(JSON.parse(e.data));
(function() {
    var _ws = null;
    var _pending = [];

    window.__vspk.ws = function() {
        return new Promise(function(resolve, reject) {
            if (_ws && _ws.readyState === 1) { resolve(_ws); return; }
            if (_ws && _ws.readyState === 0) {
                _pending.push({ resolve: resolve, reject: reject });
                return;
            }
            _ws = new WebSocket('ws://127.0.0.1:' + window.__vspk_ws_port);
            _pending.push({ resolve: resolve, reject: reject });
            _ws.onopen  = function() {
                _pending.forEach(function(p) { p.resolve(_ws); });
                _pending = [];
            };
            _ws.onerror = function(e) {
                _pending.forEach(function(p) { p.reject(e); });
                _pending = [];
                _ws = null;
            };
            _ws.onclose = function() { _ws = null; };
        });
    };

    // Shorthand: __vspk.wsSend(msg) — conecta si no está conectado
    window.__vspk.wsSend = function(msg) {
        return window.__vspk.ws().then(function(ws) {
            ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
        });
    };
})();

// ── F11 / F12 — fire-and-forget al ipc_handler de wry ────────────────────────
document.addEventListener('keydown', function(e) {
    if (e.key === 'F11') {
        e.preventDefault();
        __vspk.invoke('toggleFullscreen');
    }
    if (e.key === 'F12') {
        e.preventDefault();
        __vspk.invoke('openDevtools');
    }
});
