# Licencias de terceros

spkui-android es software libre bajo licencia **MIT** (ver `LICENSE`), © 2026 Victor (@uno_u_dos).
Cada proyecto de esta lista conserva su propia licencia y su copyright.

## Librerías de Android/Kotlin (dependencias de Gradle)

| Proyecto | Para qué se usa | Licencia |
|---|---|---|
| [NanoHTTPD](https://github.com/NanoHttpd/nanohttpd) 2.3.1 | Servidor local (`SpkuiServer`) | BSD-3-Clause |
| [OkHttp](https://github.com/square/okhttp) 4.12.0 | `fetch` nativo sin CORS y `/proxy` | Apache-2.0 |
| [usb-serial-for-android](https://github.com/mik3y/usb-serial-for-android) 3.8.1 | USB-serie (`serial()`) | MIT |
| [AndroidX](https://developer.android.com/jetpack/androidx) (core-ktx, appcompat) | Base de la app | Apache-2.0 |
| [Kotlin](https://kotlinlang.org) | Lenguaje | Apache-2.0 |

## Librerías JavaScript incluidas en `app/src/main/assets`

Las mismas que distribuye Spork (Three.js, Pixi, Chart.js, p5.sound, q5, SQLite WASM, cheerio, etc.).
Su lista con versiones y licencias está en
[`THIRD_PARTY_LICENSES.md` de spkui](https://github.com/unoudos/spkui/blob/nuevo-spkui/THIRD_PARTY_LICENSES.md), sección 2.

> Pendiente: revisar a mano que cada librería de `assets/spork/libs` esté en esa lista con su licencia correcta.
