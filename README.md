# spkui-android

Port de `spkgui` (spkui de escritorio: Rust + tao/wry) a Android en Kotlin.
Instalas spkui **una vez**; las apps `.wsk` se abren como archivos, sin APK por app.

```
.wsk (ZIP)  ──►  AppStore.install()  ──►  files/apps/<id>/app/   (contenido, se reemplaza al reinstalar)
                                          files/apps/<id>/data/  (datos, se conserva)

AppActivity ── WebView ──(HTTP 127.0.0.1)── SpkuiServer ── Ipc  (POST /invoke)
```

## Equivalencias con spkgui

| spkgui (Rust)                         | spkui-android (Kotlin)                          |
|---------------------------------------|------------------------------------------------|
| `run_wax` + `extract_zip`             | `AppStore.install` (ZipInputStream, anti zip-slip) |
| `htv.rs` (`parse_htv_config`)         | `HtvConfig.kt` (`Htv.parse`, `Htv.htmlBody`)   |
| `compile_to_html` (rama HTML puro)    | `Htv.htmlBody` — **solo HTML**, no compila Spork |
| `start_asset_server`                  | `SpkuiServer` (NanoHTTPD) + Range para audio/vídeo |
| `make_init_script` + `dialogs.js`     | `assets/spkui_init.js` (generado desde main.rs) + `dialogs.js` |
| `dispatch_ipc_cmd` (`spkui_api.rs`)    | `Ipc.kt` — mismos comandos y mismas respuestas |
| `launch_window` (tao/wry)             | `AppActivity` (WebView)                        |
| `on_close: confirm/hide/minimize`     | botón Atrás → `spkui:closeRequested` / segundo plano |

`window.__spkui` es **la misma API** que en escritorio: un `.htv` no cambia entre Windows y Android.

## Comandos IPC

| Comando | Android |
|---|---|
| `setTitle`, `close`, `toggleFullscreen`, `confirmClose`, `cancelClose` | ✔ |
| `notify` | ✔ (pide POST_NOTIFICATIONS la 1ª vez; esa 1ª llamada devuelve `false`) |
| `clipboardRead/Write` | ✔ |
| `dialog` open/save/folder | ✔ devuelve `content://` URI (no una ruta) |
| `readFile`/`writeFile`/`exists`/`readDir` | ✔ rutas relativas = carpeta de la app; acepta `content://` (incluidas carpetas SAF) |
| `fetch` | ✔ mismo formato `{ok,status,headers,body,binary}` |
| `env` | ✔ `SPKUI_PLATFORM=android`, `SPKUI_DATA` (usa esta carpeta para guardar datos) |
| `watch`/`watchStop` | ✔ no recursivo, solo rutas de archivo reales |
| `openDevtools` | solo con `devtools: true` → `chrome://inspect` desde el PC |
| `emit` | no-op (no hay WebSocket todavía) |
| `serialList` `{scan?}`, `serialOpen` `{port,baud}`, `serialWrite`, `serialClose` | ✔ `usb:<nombre>` (OTG: CDC-ACM, CH340, CP210x, FTDI), `bt:<MAC>` (SPP emparejado) y `ble:<MAC>` (UART por BLE: Nordic UART o HM-10/JDY FFE0/FFE1). `serialList {scan:true}` busca BLE cercanos ≈3 s. Pide los permisos de Bluetooth y espera la respuesta del usuario |
| `shell` | ✘ error claro |

## Frontmatter del .htv

Igual que escritorio (`title`, `fullscreen`, `devtools`, `on_close`, `url`, `pwa`, `icon`).
`width`/`height`/`frameless`/`always_on_top`/`x`/`y` se leen y se ignoran.
Nuevo, solo móvil: `orientation: portrait | landscape | auto`.

## Seguridad

En Android otras apps del móvil pueden conectar a `127.0.0.1`. Por eso `SpkuiServer` exige una cookie aleatoria
por ejecución (solo la recibe el WebView en la primera carga con `?t=<token>`), también para `/invoke`.

## Compilar

Abre esta carpeta en Android Studio (Ladybug o posterior) → *Sync* → *Run*. JDK 17.
Prueba: copia un `.wsk` al móvil y ábrelo desde el gestor de archivos, o desde «Abrir .wsk…».

## Pendiente (a propósito fuera del MVP)

- `.htx` (consola): requiere terminal (TerminalView de Termux o xterm.js) y runtime WASI/QuickJS.
- Servicio en primer plano para apps en segundo plano (APRS/DSP con el micro).
- Servidor WebSocket (`__spkui.ws()`, `emit`) y `/cb` + `/events` para los bindings externos.
- `.htv` en código Spork sin compilar: hoy hay que empaquetar con `spork pack` para que lleve el HTML.
- Compilar `.spk` en el móvil (quickjs-android + `bun_shim.js`).

## Apps `.htx` y Spork sin compilar (compilador en el dispositivo)

Las apps `.htx` (CLI con `import web`) y los `.htv`/`.spk` que contienen código Spork en vez de HTML
se compilan **en el propio móvil**, sin Bun ni Node:

1. `AppActivity` arranca `SpkuiServer` sin HTML; `/` sirve `assets/bootstrap.html`.
2. El WebView carga `assets/spork/sporkc.web.js` (el compilador, generado) + `web-shim.js` (entorno Bun/Node mínimo).
3. El compilador lee fuentes y librerías por XHR síncrono a `/__fs/app/...` (carpeta de la app) y
   `/__fs/spork/...` (`assets/spork/`, con `libs/*.spk`).
4. El HTML resultante se envía a `POST /__compiled` y la página se recarga con la app ya compilada.

Regenerar el compilador tras actualizar `sporkc.js` (en `tools/`):

    npm install
    node make-web.mjs --in ../../run/src/sporkc.js --out ../app/src/main/assets/spork --libs ../../src/libs
    node make-ts.mjs --out ../app/src/main/assets/spork     # ts-strip.js (sucrase): bloques ts{} → JS
    node test-web.mjs --all --bun <ruta-a-bun>     # compara con Bun: HTML y salida de la página

Limitaciones: sin minificado (los bloques `ts{}` sí se transpilan con sucrase), sin `wasm{}` con paquetes/workers/`bun{}`, ni `Bun.spawn/serve`.

## Editor (.htx / .htv)

- **Nuevo…** en el lanzador crea un script desde una plantilla (consola `.htx` o página `.htv`) y abre el editor.
- Mantener pulsada una app → **Editar**.
- El editor es CodeMirror 6 en un WebView (`assets/editor/`): colores de Spork, números de línea, deshacer/rehacer, cierre de paréntesis, fila de símbolos rápidos.
- Se guarda solo (500 ms tras escribir y al salir). **▶ Ejecutar** abre la app (se compila al abrirla).
- Comprueba mientras escribes (700 ms): los errores de sintaxis de `.htx` salen subrayados en su línea y en un panel (tocar un error salta a la línea); los errores de compilación van al mismo panel.
- Regenerar el editor: `node make-editor.mjs --out ../app/src/main/assets/editor` (en `tools/`; `npm run build` genera compilador, ts-strip y editor).
- Varios archivos por app: desplegable de archivos, **＋** crea uno (`libs/x.spk`, `assets/x.js`…) y 🗑 (dos toques) lo borra.
- Librerías compartidas: un archivo creado como `~libs/x.spk` se guarda en `files/libs/` y cualquier app lo usa con `import "x"` (el servidor las ofrece en `/__fs/spork/libs`, antes que las del APK).
- Librerías JS: `assets/x.js` + `import "js=x.js"` (sin conexión) o `import "cdn=paquete@versión"` (necesita internet).
- Pendiente: exportar a `.wsk`, autocompletado, errores con línea para `.htv`.

## Python y Lua dentro de la app (Pyodide / wasmoon)

Un `.py` o un `.lua` (suelto o como `app.py` / `main.py` / `app.lua` dentro de un `.wsk`) se ejecuta **en el propio WebView**,
sin compilar nada ni instalar nada en el móvil, y con el **mismo módulo `spkui`** que en el PC:

```python
import spkui
spkui.on_message(lambda name, data: spkui.eval(f"document.title = {name!r}"))
spkui.run("<button onclick=\"spkui_emit('clic', {})\">+1</button>", title="Demo")
```

`examples/contador.py` es el `python/examples/contador.py` de spkui **sin cambios**; `spkui.ui` (widgets) también funciona.

```
.py / .lua ──► bootstrap (pybootstrap.html / luabootstrap.html) ──► Pyodide (CPython en WASM) / wasmoon (Lua 5.4 en WASM)
                    │                                                     │  import spkui  (assets/pyodide/py/spkui, assets/lua/spkui.lua)
                    └── spkui_host.js: spkui.run(html) = iframe a pantalla completa; spkui_emit ↔ on_message; eval = iframe.eval
```

Todo es offline (assets/pyodide ≈ 13 MB, assets/lua ≈ 0,4 MB). Regenerar los runtimes: en `tools/`, `npm i pyodide@314.0.8 wasmoon && node make-runtimes.mjs`.

Diferencias con el escritorio (Python/Lua no tienen hilos ni bucle propio aquí):
- `run()` **no bloquea**: abre la ventana y vuelve (0). Los manejadores de `on_message` siguen vivos mientras la app esté abierta.
- Sin `input()`/stdin. `print()` sale en un panel de registro mientras no haya ventana (un script sin `run()` es una app de consola).
- `flags`, `width`, `height`, `base_dir` se aceptan y se ignoran; `spkui.open()` no existe.
- Nativo del móvil desde Python: `import js; js.__spkui.readFile("x.txt")` (devuelve una promesa de JS).
- Paquetes de Pyodide (numpy…): `pyodide.loadPackage` los baja de internet; para ir offline hay que meter las wheels en `assets/pyodide/`.
- Pendiente: el editor integrado todavía no abre `.py`/`.lua`.
