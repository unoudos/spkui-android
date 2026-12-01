"""spkui para Android (Pyodide) — la misma API que el módulo de escritorio, sin DLL.

El script Python corre DENTRO del WebView de spkui-android (Pyodide = CPython en WebAssembly) y la
ventana es un iframe a pantalla completa en esa misma página. El mismo script funciona en el PC
(con spkui.dll) y en el móvil:

    import spkui
    def on_msg(name, data): spkui.eval(f"document.title = {name!r}")
    spkui.on_message(on_msg)
    spkui.run("<h1>Hola</h1><button onclick=\\"spkui_emit('clic', {})\\">+1</button>", title="Demo")

Diferencias con el escritorio (el móvil no tiene hilos ni bucle propio para Python):
  · run() NO bloquea: abre la ventana y vuelve enseguida (devuelve 0). Los manejadores de on_message
    siguen vivos mientras la app esté abierta; no hace falta ningún bucle.
  · No hay input() ni sys.stdin. print() sale en el panel de registro mientras no haya ventana.
  · Los flags (DEVTOOLS, FRAMELESS…) se aceptan y se ignoran; width/height/base_dir también.
  · open() no está disponible.
Acceso al móvil desde Python:  import js; js.__spkui.readFile("x.txt")  (API nativa de spkui).
"""
import sys
import traceback

import js
from pyodide.ffi import create_proxy

DEVTOOLS, FRAMELESS, ALWAYS_ON_TOP, NO_DMABUF = 1, 2, 4, 8
PLATFORM = "android-pyodide"

_cb = None


def _deliver(name, data):
    """La página llama aquí con cada spkui_emit(name, datos)."""
    if _cb is None:
        return
    try:
        _cb(str(name), str(data))
    except Exception:
        traceback.print_exc()


_proxy = create_proxy(_deliver)
js.__spkhost.deliver = _proxy


def version():
    return str(js.__spkhost.version)


def on_message(fn):
    """fn(nombre: str, datos: str) — datos es el JSON que mandó la página."""
    global _cb
    _cb = fn


def eval(js_code):   # noqa: A001
    """Ejecuta JavaScript en la ventana de la app."""
    return int(js.__spkhost.eval(str(js_code)))


def close():
    return int(js.__spkhost.close())


def run(html, title="spkui", width=800, height=600, base_dir=".", flags=0):
    """Abre la ventana con `html` y vuelve ENSEGUIDA (en Android no bloquea). Devuelve 0."""
    return int(js.__spkhost.run(str(html), str(title)))


def open(path, flags=0):   # noqa: A001
    raise NotImplementedError("spkui.open() no está disponible en Android; usa spkui.run(html)")


# `import vspk` (alias antiguo) también funciona
sys.modules.setdefault("vspk", sys.modules[__name__])
