// Puente común de los runtimes de lenguajes (Python/Pyodide, Lua/fengari…) de spkui-android.
// La "ventana" que abre spkui.run(html) es un iframe a pantalla completa de esta misma página.
//   window.__spkhost.run(html, title)  · .eval(js) · .close() · .emit(name, json) → .deliver(name, json)
//   window.__spkhost.log(cls, text)    · .text(url)       cls: 'out' | 'err' | 'info'
(function () {
  var logEl = document.getElementById('log');
  var frame = document.getElementById('win');

  var host = window.__spkhost = {
    version: 'spkui-android',
    deliver: null,            // lo pone el runtime del lenguaje: fn(name, jsonString)
    log: function (cls, text) {
      var d = document.createElement('div');
      d.className = cls; d.textContent = text;
      logEl.appendChild(d);
      logEl.scrollTop = logEl.scrollHeight;
    },
    showLog: function () { logEl.style.display = 'block'; },
    text: async function (url) {
      var r = await fetch(url);
      if (!r.ok) throw new Error(url + ' → HTTP ' + r.status);
      return r.text();
    },
    run: function (html, title) {
      if (title) document.title = title;
      var inject =
        '<script>(function(){var p=parent;' +
        'window.__spkui=p.__spkui;window.__spkui_platform="android";' +
        'window.spkui_emit=function(n,d){p.__spkhost.emit(String(n),d===undefined?"{}":JSON.stringify(d));};' +
        'window.vspk_emit=window.spkui_emit;' +      // alias antiguo
        '})();<\/script>';
      html = String(html).replace(/spk:\/\/proxy\//g, '/proxy?url=');
      // el script va DESPUÉS del doctype (si va antes, el navegador entra en modo quirks)
      var m = /^\s*<!doctype[^>]*>/i.exec(html) || /<head[^>]*>/i.exec(html);
      frame.srcdoc = m ? html.slice(0, m.index + m[0].length) + inject + html.slice(m.index + m[0].length) : inject + html;
      frame.style.display = 'block';
      logEl.style.display = 'none';
      return 0;
    },
    eval: function (code) {
      try { frame.contentWindow.eval(String(code)); return 0; }
      catch (e) { host.log('err', 'eval: ' + e); return 1; }
    },
    close: function () {
      try { window.__spkui.close(); } catch (e) {}
      return 0;
    },
    emit: function (name, data) { if (host.deliver) host.deliver(name, data); },
  };
})();
