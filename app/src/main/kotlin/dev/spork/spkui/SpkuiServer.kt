package dev.spork.spkui

import android.content.Context
import android.webkit.MimeTypeMap
import fi.iki.elonen.NanoHTTPD
import fi.iki.elonen.NanoHTTPD.IHTTPSession
import fi.iki.elonen.NanoHTTPD.Method
import fi.iki.elonen.NanoHTTPD.Response
import fi.iki.elonen.NanoHTTPD.Response.Status
import fi.iki.elonen.NanoHTTPD.newFixedLengthResponse
import okhttp3.Request
import java.io.File
import java.io.FileInputStream
import java.net.URLDecoder

/**
 * Servidor local de la app — equivale a start_asset_server + start_ipc_http_server de spkui (Rust).
 *
 *   /                   HTML de la app (con __spkui_init.js inyectado y spk://proxy/ -> /proxy?url=)
 *   /__spkui_init.js     window.__spkui (API nativa) + dialogs.js
 *   /spork(.min).css|js runtime embebido
 *   /proxy?url=         proxy HTTP sin CORS
 *   POST /invoke        IPC JS -> Kotlin
 *   /<archivo>          assets de la app (carpeta extraída del .wsk), con soporte Range
 *
 * Seguridad: en Android cualquier otra app del móvil puede conectar a 127.0.0.1. Por eso todo
 * (incluido /invoke) exige una cookie aleatoria por ejecución que solo recibe el WebView, que
 * carga la primera vez  http://127.0.0.1:PORT/?t=<token>.
 */
class SpkuiServer(
    private val ctx: Context,
    private val appDir: File,
    html: String?,
    private val entry: String,
    private val outDir: File,
    private val iconFile: File?,
    private val ipc: Ipc?,
    private val token: String,
) : NanoHTTPD("127.0.0.1", 0) {

    /** HTML ya compilado (o null hasta que el WebView compile el código Spork en el dispositivo). */
    @Volatile private var html: String? = html

    private val initJs: String by lazy {
        val tpl = ctx.assets.open("spkui_init.js").bufferedReader().use { it.readText() }
        val dialogs = ctx.assets.open("dialogs.js").bufferedReader().use { it.readText() }
        tpl.replace("__IPC_PORT__", listeningPort.toString())
            .replace("__WS_PORT__", "0")
            .replace("/*__DIALOGS__*/", dialogs)
    }

    fun entryUrl(): String = "http://127.0.0.1:$listeningPort/?t=$token"

    override fun serve(session: IHTTPSession): Response {
        val uri = session.uri.ifEmpty { "/" }

        // Sin preflight CORS: la página y el servidor comparten origen, y una web ajena no debe poder ni sondear /invoke.

        // Primera carga: ?t=<token> -> pone la cookie. Después basta la cookie.
        val firstLoad = uri == "/" && session.parameters["t"]?.firstOrNull() == token
        if (!firstLoad && !authed(session)) {
            return text(Status.FORBIDDEN, "forbidden")
        }

        val resp: Response = try {
            route(session, uri)
        } catch (e: Exception) {
            text(Status.INTERNAL_ERROR, "error: ${e.message}")
        }
        if (firstLoad) resp.addHeader("Set-Cookie", "spkui=$token; Path=/; HttpOnly; SameSite=Strict")
        return resp
    }

    private fun route(session: IHTTPSession, uri: String): Response {
        if (session.method == Method.POST && uri == "/invoke") {
            val body = readBody(session)
            val handler = ipc ?: return text(Status.NOT_FOUND, "no ipc")
            return newFixedLengthResponse(Status.OK, "application/json", handler.handle(body)).noStore()
        }

        if (session.method == Method.POST && uri == "/__compiled") {
            val o = org.json.JSONObject(readBody(session).ifEmpty { "{}" })
            outDir.deleteRecursively(); outDir.mkdirs()
            val a = o.optJSONObject("assets")
            a?.keys()?.forEach { k ->
                val f = File(outDir, k).canonicalFile
                if (!f.path.startsWith(outDir.canonicalPath + File.separator)) return@forEach
                f.parentFile?.mkdirs()
                val v = a.getJSONObject(k)
                if (v.has("b")) f.writeBytes(android.util.Base64.decode(v.getString("b"), android.util.Base64.DEFAULT))
                else f.writeText(v.getString("t"))
            }
            html = o.getString("html")
            return text(Status.OK, "ok")
        }
        if (uri.startsWith("/__fs/")) return fs(session, uri)

        // Lenguajes en el WebView, todo offline desde assets: /__pyodide/* (Python, experimental)
        val lang = Regex("^/__(pyodide)/(.+)$").find(uri)
        if (lang != null) {
            val n = URLDecoder.decode(lang.groupValues[2], "UTF-8")
            if (n.split('/').any { it == ".." || it.isEmpty() }) return text(Status.FORBIDDEN, "forbidden")
            return try { asset("${lang.groupValues[1]}/$n", mimeFor(n.substringAfterLast('.', ""))) } catch (e: java.io.IOException) { text(Status.NOT_FOUND, "not found") }
        }

        // modo editor: archivos de la app y librerías compartidas ("~libs/x.spk")
        if (uri == "/__files") return json(org.json.JSONArray(editableFiles()).toString()).noStore()
        if (uri == "/__src") {
            val f = editFile(session) ?: return text(Status.FORBIDDEN, "forbidden")
            if (!f.isFile) return text(Status.NOT_FOUND, "enoent")
            return newFixedLengthResponse(Status.OK, "text/plain; charset=utf-8", f.readText()).noStore()
        }
        if (session.method == Method.POST && uri == "/__save") {
            val f = editFile(session) ?: return text(Status.FORBIDDEN, "forbidden")
            f.parentFile?.mkdirs()
            f.writeText(readBody(session))
            return text(Status.OK, "ok")
        }
        if (session.method == Method.POST && uri == "/__delete") {
            val f = editFile(session) ?: return text(Status.FORBIDDEN, "forbidden")
            if (f.canonicalFile == File(appDir, entry).canonicalFile) return text(Status.FORBIDDEN, "entry")
            f.delete()
            return text(Status.OK, "ok")
        }

        return when (uri) {
            "/__spkui_host.js" -> asset("spkui_host.js", "application/javascript; charset=utf-8")   // puente común de los runtimes (ventana = iframe)
            "/ui.js" -> asset("pyodide/ui.js", "application/javascript; charset=utf-8")   // capa spkui.ui de Python (la página la pide como "ui.js")
            "/__editor.js" -> asset("editor/editor.js", "application/javascript; charset=utf-8")
            "/__ts-strip.js" -> asset("spork/ts-strip.js", "application/javascript; charset=utf-8")
            // HTML con <script type="text/sb">: el sb2js.js de la app si lo trae, si no el de assets
            "/assets/sb2js.js" -> if (File(appDir, "assets/sb2js.js").isFile) serveFile(session, uri) else asset("spork/sb2js.js", "application/javascript; charset=utf-8")
            "/__sb2js.js" -> asset("spork/sb2js.js", "application/javascript; charset=utf-8")   // compilador spork-basic en JS: Sb2js.build(src, opts)
            "/__sporkc.core.js" -> asset("spork/sporkc.core.js", "application/javascript; charset=utf-8")   // compilador sin Bun (src-web/core): SporkCore.createCompiler(host)
            "/__spkui_init.js" -> newFixedLengthResponse(Status.OK, "application/javascript; charset=utf-8", initJs)
                .noStore()

            // sporkw.js (compilador de navegador) para las apps .html con <script type="text/spork">: el de la app si lo trae, si no el de assets.
            // /assets/sporkc.js es el nombre antiguo: las apps hechas antes del cambio siguen funcionando
            "/assets/sporkw.js", "/assets/sporkc.js" -> if (File(appDir, uri.substring(1)).isFile) serveFile(session, uri) else asset("spork/sporkw.js", "application/javascript; charset=utf-8")

            "/spork.css", "/spork.min.css" -> asset("spork.min.css", "text/css; charset=utf-8")
            "/spork.js", "/spork.min.js" -> asset("spork.min.js", "application/javascript; charset=utf-8")

            "/proxy" -> proxy(session)

            "/", "" -> {
                val h = html
                if (h != null) newFixedLengthResponse(Status.OK, "text/html; charset=utf-8", patchHtml(h)).noStore()
                else {
                    val page = when {
                        entry.endsWith(".py", true) -> "pybootstrap.html"
                        entry.endsWith(".sb", true) -> "sbbootstrap.html"
                        else -> "bootstrap.html"
                    }
                    val b = ctx.assets.open(page).bufferedReader().use { it.readText() }
                        .replace("__ENTRY__", org.json.JSONObject.quote(entry).removeSurrounding("\""))
                    newFixedLengthResponse(Status.OK, "text/html; charset=utf-8", b).noStore()
                }
            }

            else -> serveFile(session, uri)
        }
    }

    // ── HTML ──────────────────────────────────────────────────────────────────

    private fun patchHtml(src: String): String {
        val h = src.replace("spk://proxy/", "/proxy?url=")
        val tag = "<script src=\"/__spkui_init.js\"></script>"
        val m = Regex("<head[^>]*>", RegexOption.IGNORE_CASE).find(h)
        return if (m != null) {
            val end = m.range.last + 1
            h.substring(0, end) + tag + h.substring(end)
        } else {
            tag + h
        }
    }

    // ── Archivos de la app ────────────────────────────────────────────────────

    private fun serveFile(session: IHTTPSession, uri: String): Response {
        val rel = URLDecoder.decode(uri.trimStart('/'), "UTF-8")
        var f = File(appDir, rel)
        // archivos generados al compilar (assets del compilador): se usan si la app no los trae
        if (!f.exists()) File(outDir, rel).takeIf { it.isFile }?.let { f = it }

        // el icono hace de favicon cuando la app no trae uno
        val isFavicon = rel == "favicon.ico" || rel == "favicon.png" || rel == "icon.ico" || rel == "icon.png" || rel == "assets/favicon.ico" || rel == "assets/favicon.png"
        if (isFavicon && !f.exists() && iconFile != null) f = iconFile

        val root = appDir.canonicalPath + File.separator
        val canon = f.canonicalFile
        val insideApp = canon.path.startsWith(root) || canon.path.startsWith(outDir.canonicalPath + File.separator)
        val isIcon = iconFile != null && canon == iconFile.canonicalFile
        if (!canon.isFile || !(insideApp || isIcon)) return text(Status.NOT_FOUND, "not found")

        val mime = mimeFor(canon.extension)
        val len = canon.length()
        val range = session.headers["range"]

        if (range != null && range.startsWith("bytes=")) {
            val spec = range.removePrefix("bytes=").substringBefore(',').trim()
            val a = spec.substringBefore('-')
            val b = spec.substringAfter('-', "")
            val start: Long
            val end: Long
            if (a.isEmpty()) {                       // bytes=-N  (últimos N)
                val n = b.toLongOrNull() ?: return text(Status.RANGE_NOT_SATISFIABLE, "")
                start = (len - n).coerceAtLeast(0)
                end = len - 1
            } else {
                start = a.toLongOrNull() ?: return text(Status.RANGE_NOT_SATISFIABLE, "")
                end = (b.toLongOrNull() ?: (len - 1)).coerceAtMost(len - 1)
            }
            if (start > end || start >= len) {
                return text(Status.RANGE_NOT_SATISFIABLE, "").also { it.addHeader("Content-Range", "bytes */$len") }
            }
            val fis = FileInputStream(canon)
            fis.channel.position(start)
            return newFixedLengthResponse(Status.PARTIAL_CONTENT, mime, fis, end - start + 1).apply {
                addHeader("Content-Range", "bytes $start-$end/$len")
                addHeader("Accept-Ranges", "bytes")
            }.cors()
        }

        return newFixedLengthResponse(Status.OK, mime, FileInputStream(canon), len).apply {
            addHeader("Accept-Ranges", "bytes")
        }.cors()
    }

    private fun asset(name: String, mime: String): Response {
        val bytes = ctx.assets.open(name).use { it.readBytes() }
        return newFixedLengthResponse(Status.OK, mime, bytes.inputStream(), bytes.size.toLong()).noStore().cors()
    }

    // ── /proxy?url=  (proxy HTTP sin CORS) ────────────────────────────────────

    private fun proxy(session: IHTTPSession): Response {
        // la URL puede venir sin codificar (con & y ?) -> se toma todo lo que sigue a "url="
        val raw = session.queryParameterString?.removePrefix("url=") ?: ""
        val url = if (raw.contains("%3A", true) || raw.contains("%2F", true)) URLDecoder.decode(raw, "UTF-8") else raw
        if (url.isEmpty()) return text(Status.BAD_REQUEST, "missing url")
        return try {
            Http.client.newCall(Request.Builder().url(url).header("User-Agent", "spkui/1.0").build()).execute().use { r ->
                val bytes = r.body?.bytes() ?: ByteArray(0)
                val ct = r.header("Content-Type") ?: "application/octet-stream"
                newFixedLengthResponse(Status.OK, ct, bytes.inputStream(), bytes.size.toLong()).cors()
            }
        } catch (e: Exception) {
            text(Status.INTERNAL_ERROR, "proxy error: ${e.message}").cors()
        }
    }

    // ── /__fs/<app|spork>/<ruta>?op=read|stat|ls  (sistema de archivos del compilador en el WebView) ──

    private fun fs(session: IHTTPSession, uri: String): Response {
        val parts = uri.removePrefix("/__fs/").split('/', limit = 2)
        val root = parts[0]
        val rel = URLDecoder.decode(parts.getOrElse(1) { "" }, "UTF-8").trim('/')
        if (rel.split('/').any { it == ".." }) return text(Status.FORBIDDEN, "forbidden")
        val op = session.parameters["op"]?.firstOrNull() ?: "read"
        return when (root) {
            "app" -> {
                val f = File(appDir, rel).canonicalFile
                val base = appDir.canonicalFile
                if (f != base && !f.path.startsWith(base.path + File.separator)) return text(Status.FORBIDDEN, "forbidden")
                when {
                    !f.exists() -> text(Status.NOT_FOUND, "enoent")
                    op == "stat" -> json("{\"isFile\":${f.isFile},\"isDir\":${f.isDirectory},\"size\":${f.length()},\"mtimeMs\":${f.lastModified()}}")
                    op == "ls" -> if (f.isDirectory) json(org.json.JSONArray((f.list() ?: emptyArray()).sorted()).toString()) else text(Status.NOT_FOUND, "enotdir")
                    f.isFile -> newFixedLengthResponse(Status.OK, "application/octet-stream", FileInputStream(f), f.length())
                    else -> text(Status.NOT_FOUND, "eisdir")
                }
            }
            "spork" -> {
                // librerías del usuario (files/libs) antes que las del APK
                if (rel.startsWith("libs/")) {
                    val u = File(userLibs, rel.removePrefix("libs/")).canonicalFile
                    if (u.isFile && u.path.startsWith(userLibs.canonicalPath + File.separator)) {
                        return when (op) {
                            "stat" -> json("{\"isFile\":true,\"isDir\":false,\"size\":${u.length()},\"mtimeMs\":${u.lastModified()}}")
                            "ls" -> text(Status.NOT_FOUND, "enotdir")
                            else -> newFixedLengthResponse(Status.OK, "application/octet-stream", FileInputStream(u), u.length())
                        }.noStore()
                    }
                }
                val p = if (rel.isEmpty()) "spork" else "spork/$rel"
                val kids = try { ctx.assets.list(p) } catch (e: Exception) { null } ?: emptyArray()
                val bytes: ByteArray? = if (kids.isEmpty()) try { ctx.assets.open(p).use { it.readBytes() } } catch (e: Exception) { null } else null
                when {
                    kids.isEmpty() && bytes == null -> text(Status.NOT_FOUND, "enoent")
                    op == "stat" -> json("{\"isFile\":${bytes != null},\"isDir\":${bytes == null},\"size\":${bytes?.size ?: 0},\"mtimeMs\":0}")
                    op == "ls" -> if (bytes == null) {
                        val extra = if (rel == "libs") (userLibs.list() ?: emptyArray()).toList() else emptyList()
                        json(org.json.JSONArray((kids.toList() + extra).distinct().sorted()).toString())
                    } else text(Status.NOT_FOUND, "enotdir")
                    bytes != null -> newFixedLengthResponse(Status.OK, "application/octet-stream", bytes.inputStream(), bytes.size.toLong())
                    else -> text(Status.NOT_FOUND, "eisdir")
                }
            }
            else -> text(Status.NOT_FOUND, "enoent")
        }.noStore()
    }

    /** Cuerpo del POST como UTF-8. parseBody() de NanoHTTPD lo lee como US-ASCII si no hay charset y corrompe acentos y emojis. */
    private fun readBody(session: IHTTPSession): String {
        val len = session.headers["content-length"]?.toIntOrNull() ?: 0
        if (len <= 0) return ""
        val buf = ByteArray(len)
        var off = 0
        val ins = session.inputStream
        while (off < len) {
            val n = ins.read(buf, off, len - off)
            if (n < 0) break
            off += n
        }
        return String(buf, 0, off, Charsets.UTF_8)
    }

    private val userLibs: File get() = File(ctx.filesDir, "libs").also { it.mkdirs() }

    private val editableExt = setOf("sb", "htx", "htv", "spk", "js", "ts", "css", "json", "html", "txt", "md", "csv")

    /** Archivo que pide el editor (?f=ruta). "~libs/x.spk" = librería compartida; el resto, dentro de la app. */
    private fun editFile(session: IHTTPSession): File? {
        val f = session.parameters["f"]?.firstOrNull()?.trim('/') ?: entry
        if (f.isEmpty() || f.split('/').any { it == ".." || it.isEmpty() }) return null
        val (base, rel) = if (f.startsWith("~libs/")) userLibs to f.removePrefix("~libs/") else appDir to f
        if (File(rel).extension.lowercase() !in editableExt) return null
        val file = File(base, rel).canonicalFile
        return if (file.path.startsWith(base.canonicalPath + File.separator)) file else null
    }

    private fun editableFiles(): List<String> {
        val out = mutableListOf(entry)
        appDir.walkTopDown().maxDepth(4).filter { it.isFile && it.extension.lowercase() in editableExt && it.length() < 1_000_000 }
            .map { it.relativeTo(appDir).path.replace('\\', '/') }.filter { it != entry }.sorted().forEach { out += it }
        (userLibs.listFiles() ?: emptyArray()).filter { it.isFile && it.extension.lowercase() in editableExt }
            .map { "~libs/" + it.name }.sorted().forEach { out += it }
        return out
    }

    private fun json(s: String): Response = newFixedLengthResponse(Status.OK, "application/json; charset=utf-8", s)

    // ── helpers ───────────────────────────────────────────────────────────────

    private fun authed(session: IHTTPSession): Boolean {
        val c = session.headers["cookie"] ?: return false
        return c.split(';').any { it.trim() == "spkui=$token" }
    }

    private fun text(status: Status, body: String): Response =
        newFixedLengthResponse(status, "text/plain; charset=utf-8", body)

    private fun Response.cors(): Response = apply {
        addHeader("Access-Control-Allow-Origin", "*")
        addHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        addHeader("Access-Control-Allow-Headers", "Content-Type")
        addHeader("Cross-Origin-Resource-Policy", "cross-origin")
    }

    private fun Response.noStore(): Response = apply { addHeader("Cache-Control", "no-store") }

    private fun mimeFor(ext: String): String = when (ext.lowercase()) {
        "html", "htm", "htv" -> "text/html; charset=utf-8"
        "js", "mjs" -> "application/javascript; charset=utf-8"
        "css" -> "text/css; charset=utf-8"
        "json", "map" -> "application/json; charset=utf-8"
        "wasm" -> "application/wasm"
        "svg" -> "image/svg+xml"
        "ico" -> "image/x-icon"
        "txt", "md" -> "text/plain; charset=utf-8"
        "woff" -> "font/woff"
        "woff2" -> "font/woff2"
        "ttf" -> "font/ttf"
        "otf" -> "font/otf"
        "glb" -> "model/gltf-binary"
        else -> MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext.lowercase()) ?: "application/octet-stream"
    }
}
