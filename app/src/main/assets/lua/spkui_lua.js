// Runtime de Lua para spkui-android: Lua 5.4 compilado a WebAssembly (wasmoon, ~0,4 MB).
// Instala el módulo `spkui` (lua/spkui.lua), redirige print() al panel y ejecuta el .lua de la app.
(function () {
  var host = window.__spkhost, ENTRY = window.__SPKUI_ENTRY;

  async function main() {
    host.log('info', 'Cargando Lua (wasmoon)…');
    var factory = new wasmoon.LuaFactory('/__lua/glue.wasm');
    var lua = await factory.createEngine();

    // puente: funciones sueltas (más simple que pasar el objeto host entero)
    lua.global.set('__spk_version', 'spkui-android + Lua (wasmoon)');
    lua.global.set('__spk_run', function (html, title) { return host.run(html, title); });
    lua.global.set('__spk_eval', function (code) { return host.eval(code); });
    lua.global.set('__spk_close', function () { return host.close(); });
    lua.global.set('__spk_log', function (cls, text) { host.log(cls, text); });
    host.deliver = function (name, data) {
      try { lua.global.get('__spkui_deliver')(name, data); }
      catch (e) { host.log('err', String(e && e.message || e)); }
    };

    // package.preload.spkui = <spkui.lua>; require("spkui") instala además print() → panel de registro
    lua.global.set('__src', await host.text('/__lua/spkui.lua'));
    await lua.doString('package.preload["spkui"] = assert(load(__src, "=spkui")); require("spkui")');

    lua.global.set('__src', await host.text('/' + ENTRY.split('/').map(encodeURIComponent).join('/')));
    host.log('info', 'Ejecutando ' + ENTRY + '…');
    try { await lua.doString('assert(load(__src, "=' + ENTRY.replace(/["\\]/g, '') + '"))()'); }
    catch (e) { host.showLog(); host.log('err', String(e && e.message || e)); }
  }

  main().catch(function (e) {
    host.showLog();
    host.log('err', 'No se pudo iniciar Lua: ' + (e && e.stack || e));
  });
})();
