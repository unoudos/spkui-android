// Runtime de Python (Pyodide) para spkui-android: carga Pyodide desde /__pyodide/, instala el módulo
// `spkui` (py/spkui/) y ejecuta el .py de la app. Usa el puente común spkui_host.js.
(function () {
  var host = window.__spkhost, ENTRY = window.__SPKUI_ENTRY;

  function addPy(pyodide, path, text) {
    pyodide.FS.mkdirTree(path.substring(0, path.lastIndexOf('/')));
    pyodide.FS.writeFile(path, text);
  }

  async function main() {
    host.log('info', 'Cargando Python (Pyodide)…');
    var pyodide = await loadPyodide({ indexURL: '/__pyodide/' });
    pyodide.setStdout({ batched: function (s) { host.log('out', s); } });
    pyodide.setStderr({ batched: function (s) { host.log('err', s); } });

    // módulo spkui (+ capa spkui.ui)
    var files = ['__init__.py', 'ui.py'];
    for (var i = 0; i < files.length; i++) {
      addPy(pyodide, '/home/pyodide/lib/spkui/' + files[i], await host.text('/__pyodide/py/spkui/' + files[i]));
    }
    pyodide.runPython('import sys; sys.path.insert(0, "/home/pyodide/lib")');

    var src = await host.text('/' + ENTRY.split('/').map(encodeURIComponent).join('/'));
    host.log('info', 'Ejecutando ' + ENTRY + '…');
    pyodide.globals.set('__file__', '/home/pyodide/app/' + ENTRY);   // los ejemplos usan os.path.abspath(__file__)
    try {
      await pyodide.runPythonAsync(src, { filename: ENTRY });
    } catch (e) {
      host.showLog();
      host.log('err', String(e && e.message || e));
    }
  }

  main().catch(function (e) {
    host.showLog();
    host.log('err', 'No se pudo iniciar Python: ' + (e && e.stack || e));
  });
})();
