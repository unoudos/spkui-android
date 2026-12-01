// Runtime de Lua (fengari: Lua 5.3 en JavaScript, ~200 KB) para spkui-android.
// Instala el módulo `spkui` (lua/spkui.lua), redirige print() al panel y ejecuta el .lua de la app.
(function () {
  var host = window.__spkhost, ENTRY = window.__SPKUI_ENTRY;

  function exec(code, name) { fengari.load(code, '=' + name)(); }   // los errores de Lua salen como Error de JS

  async function main() {
    host.log('info', 'Cargando Lua (fengari)…');
    var mod = await host.text('/__lua/spkui.lua');
    // package.preload.spkui = <spkui.lua>; require("spkui") instala además print() → panel de registro
    exec('package.preload["spkui"] = assert(load(' + JSON.stringify(mod) + ', "=spkui")); require("spkui")', 'spkui-init');

    var src = await host.text('/' + ENTRY.split('/').map(encodeURIComponent).join('/'));
    host.log('info', 'Ejecutando ' + ENTRY + '…');
    try { exec(src, ENTRY); }
    catch (e) { host.showLog(); host.log('err', String(e && e.message || e)); }
  }

  main().catch(function (e) {
    host.showLog();
    host.log('err', 'No se pudo iniciar Lua: ' + (e && e.stack || e));
  });
})();
