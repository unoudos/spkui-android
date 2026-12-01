package dev.spork.spkui

import android.content.Context
import android.net.Uri
import android.os.FileObserver
import android.provider.DocumentsContract
import android.util.Base64
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/** Lo que el IPC necesita de la ventana (la implementa AppActivity). Se llama desde hilos del servidor. */
interface SpkuiHost {
    val devtoolsEnabled: Boolean
    fun setWindowTitle(t: String)
    fun close()
    fun toggleFullscreen(): Boolean
    fun confirmClose()
    fun cancelClose()
    fun showNotification(title: String, body: String): Boolean
    fun clipboardWrite(text: String): Boolean
    fun clipboardRead(): String?
    /** kind: open | save | folder. Bloquea hasta que el usuario elige. Devuelve un content:// URI o null. */
    fun pick(kind: String, title: String, name: String): String?
    fun evalJs(js: String)
    /** Permiso de ejecución (p. ej. BLUETOOTH_CONNECT): true si ya está concedido; si no, lo pide, espera la respuesta del usuario (máx. 90 s) y devuelve si lo dio. No llamar desde el hilo de la UI. */
    fun requestPermission(perm: String): Boolean
    /** Redes Wi-Fi cercanas: [{ssid,bssid,dbm,calidad,mhz,canal,banda,seguridad}] ordenadas por señal. Lanza si falta permiso/ubicación. */
    fun wifiScan(): org.json.JSONArray
}

/**
 * POST /invoke  { "cmd": "...", ... }  ->  { "ok": true, "result": ... } | { "ok": false, "error": "..." }
 * Mismos comandos y mismas formas de respuesta que dispatch_ipc_cmd de spkui_api.rs.
 *
 * Rutas: las relativas se resuelven contra la carpeta de la app; también valen content:// URIs
 * (lo que devuelven los diálogos). Para datos propios usa env("SPKUI_DATA").
 */
class Ipc(
    private val ctx: Context,
    private val host: SpkuiHost,
    private val appDir: File,
    private val dataDir: File,
) {
    private val watchers = ConcurrentHashMap<Long, FileObserver>()
    private val sql = SqlBridge(dataDir)
    private val serial = SerialBridge(ctx, host)   // serial("usb:…" | "bt:…" | "ble:…"): USB-serie OTG, Bluetooth SPP y BLE (UART)
    private val procs = ProcBridge(host, appDir, File(ctx.codeCacheDir, "proc"))   // proc("x"): módulo Kotlin (.dex) dentro de la app

    fun handle(body: String): String {
        val v = try {
            JSONObject(body)
        } catch (e: Exception) {
            return error("JSON inválido: ${e.message}")
        }
        return try {
            ok(dispatch(v.optString("cmd"), v))
        } catch (e: Exception) {
            error(e.message ?: e.toString())
        }
    }

    fun shutdown() {
        watchers.values.forEach { it.stopWatching() }
        watchers.clear()
        procs.closeAll()
        serial.closeAll()
        sql.closeAll()
    }

    private fun ok(result: Any?): String =
        JSONObject().put("ok", true).put("result", result ?: JSONObject.NULL).toString()

    private fun error(msg: String): String =
        JSONObject().put("ok", false).put("error", msg).toString()

    private fun dispatch(cmd: String, v: JSONObject): Any? = when (cmd) {
        "setTitle" -> { host.setWindowTitle(v.optString("value")); true }
        "close" -> { host.close(); true }
        "toggleFullscreen" -> host.toggleFullscreen()
        "openDevtools" -> host.devtoolsEnabled       // en Android: chrome://inspect si devtools:true
        "confirmClose" -> { host.confirmClose(); true }
        "cancelClose" -> { host.cancelClose(); true }
        "notify" -> host.showNotification(v.optString("title", "spkui"), v.optString("body"))
        "clipboardWrite" -> host.clipboardWrite(v.optString("text"))
        "clipboardRead" -> host.clipboardRead() ?: throw IOException("clipboard vacío")
        "dialog" -> host.pick(v.optString("kind", "open"), v.optString("title"), v.optString("name", "archivo"))
            ?: JSONObject.NULL
        "wifiScan" -> host.wifiScan()
        "ping" -> ping(v.optString("host"), v.optInt("timeout", 2000))
        "sqlOpen" -> sql.open(v.optString("name"))
        "sqlExec" -> sql.exec(v)
        "sqlQuery" -> sql.query(v)
        "sqlClose" -> sql.close(v.optLong("db"))
        "sqlPing" -> sql.ping()
        "serialList" -> serial.list(v.optBoolean("scan", false))
        "serialOpen" -> serial.open(v.optString("port"), v.optInt("baud", 9600))
        "serialWrite" -> serial.write(v.optLong("id"), v.optString("line"), v.optBoolean("nl", true))
        "serialClose" -> serial.close(v.optLong("id"))
        "procOpen" -> procs.open(v.optString("path"))
        "procSend" -> procs.send(v.optLong("id"), v.optString("line"))
        "procClose" -> procs.close(v.optLong("id"))
        "fetch" -> doFetch(v)
        "env" -> env(v.optString("key").ifEmpty { null })
        "readFile" -> readFile(v.optString("path"), v.optString("encoding", "utf8"))
        "writeFile" -> writeFile(v.optString("path"), v.optString("data"), v.optString("encoding", "utf8"))
        "exists" -> exists(v.optString("path"))
        "readDir" -> readDir(v.optString("path", "."))
        "watch" -> watch(v)
        "watchStop" -> { watchers.remove(v.optLong("watchId"))?.stopWatching(); true }
        "emit" -> true  // sin servidor WebSocket en Android (aún): no hay otros procesos a los que emitir
        "shell" -> throw IOException("shell no está disponible en Android")
        else -> throw IOException("comando desconocido: $cmd")
    }

    // ── Ping (ICMP con /system/bin/ping; una muestra por llamada) ──────────────

    private val hostRe = Regex("[A-Za-z0-9._:-]{1,253}")
    private val msRe = Regex("""time[=<]\s*([0-9.]+)\s*ms""")

    private fun ping(host: String, timeoutMs: Int): JSONObject {
        if (!hostRe.matches(host) || host.startsWith("-")) throw IOException("host no válido")
        val t = timeoutMs.coerceIn(200, 10000)
        val p = ProcessBuilder("ping", "-c", "1", "-W", ((t + 999) / 1000).toString(), host)
            .redirectErrorStream(true).start()
        if (!p.waitFor(t + 2000L, java.util.concurrent.TimeUnit.MILLISECONDS)) p.destroyForcibly()
        val out = p.inputStream.bufferedReader().use { it.readText() }
        val ms = msRe.find(out)?.groupValues?.get(1)?.toDoubleOrNull()
        return JSONObject().put("host", host).put("ok", ms != null).put("ms", ms ?: JSONObject.NULL)
    }

    // ── Entorno ───────────────────────────────────────────────────────────────

    private fun env(key: String?): Any {
        val m = linkedMapOf(
            "SPKUI_PLATFORM" to "android",
            "SPKUI_DATA" to dataDir.absolutePath,
            "HOME" to dataDir.absolutePath,
        )
        return if (key != null) (m[key] ?: JSONObject.NULL) else JSONObject(m as Map<*, *>)
    }

    // ── Archivos ──────────────────────────────────────────────────────────────

    private fun isContent(path: String) = path.startsWith("content://")

    private fun file(path: String): File {
        val f = File(path)
        return if (f.isAbsolute) f else File(appDir, path)
    }

    private fun readFile(path: String, encoding: String): String {
        val bytes = if (isContent(path)) {
            ctx.contentResolver.openInputStream(Uri.parse(path))?.use { it.readBytes() }
                ?: throw IOException("No se puede abrir $path")
        } else file(path).readBytes()
        if (encoding == "base64") return Base64.encodeToString(bytes, Base64.NO_WRAP)
        return decodeUtf8OrNull(bytes) ?: Base64.encodeToString(bytes, Base64.NO_WRAP)
    }

    private fun writeFile(path: String, data: String, encoding: String): Boolean {
        val bytes = if (encoding == "base64") Base64.decode(data, Base64.DEFAULT) else data.toByteArray()
        if (isContent(path)) {
            ctx.contentResolver.openOutputStream(Uri.parse(path), "wt")?.use { it.write(bytes) }
                ?: throw IOException("No se puede escribir $path")
        } else {
            val f = file(path)
            f.parentFile?.mkdirs()
            f.writeBytes(bytes)
        }
        return true
    }

    private fun exists(path: String): Boolean {
        if (!isContent(path)) return file(path).exists()
        return try {
            ctx.contentResolver.openInputStream(Uri.parse(path))?.use { true } ?: false
        } catch (_: Exception) {
            false
        }
    }

    private fun readDir(path: String): JSONArray {
        if (isContent(path)) return readTree(Uri.parse(path))
        val d = file(path.ifEmpty { "." })
        val list = d.listFiles() ?: throw IOException("No se puede leer ${d.path}")
        val arr = JSONArray()
        for (f in list) {
            arr.put(
                JSONObject().put("name", f.name).put("path", f.absolutePath)
                    .put("isDir", f.isDirectory).put("size", f.length())
            )
        }
        return arr
    }

    /** readDir sobre una carpeta elegida con el diálogo "folder" (SAF). */
    private fun readTree(uri: Uri): JSONArray {
        val docId = if (DocumentsContract.isDocumentUri(ctx, uri)) DocumentsContract.getDocumentId(uri)
        else DocumentsContract.getTreeDocumentId(uri)
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(uri, docId)
        val arr = JSONArray()
        ctx.contentResolver.query(
            children,
            arrayOf(
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE,
            ),
            null, null, null,
        )?.use { c ->
            while (c.moveToNext()) {
                val id = c.getString(0)
                arr.put(
                    JSONObject()
                        .put("name", c.getString(1))
                        .put("path", DocumentsContract.buildDocumentUriUsingTree(uri, id).toString())
                        .put("isDir", c.getString(2) == DocumentsContract.Document.MIME_TYPE_DIR)
                        .put("size", if (c.isNull(3)) 0L else c.getLong(3))
                )
            }
        }
        return arr
    }

    // ── Watch (FileObserver, no recursivo) ────────────────────────────────────

    @Suppress("DEPRECATION")
    private fun watch(v: JSONObject): Any {
        val cb = v.optLong("__cb", -1)
        if (cb < 0) throw IOException("falta __cb")
        val path = v.optString("path")
        if (path.isEmpty()) throw IOException("falta path")
        if (isContent(path)) throw IOException("watch no funciona con content:// URIs")
        val f = file(path)
        val mask = FileObserver.CREATE or FileObserver.MODIFY or FileObserver.DELETE or
            FileObserver.MOVED_TO or FileObserver.MOVED_FROM or FileObserver.CLOSE_WRITE
        val obs = object : FileObserver(f.absolutePath, mask) {
            override fun onEvent(event: Int, p: String?) {
                val full = if (p == null) f.absolutePath else File(f, p).absolutePath
                host.evalJs(
                    "window.postMessage({__spkui_reply:$cb,result:${JSONObject.quote(full)},__watch_keep:true},'*')"
                )
            }
        }
        obs.startWatching()
        watchers[cb]?.stopWatching()
        watchers[cb] = obs
        return cb
    }

    // ── fetch nativo sin CORS ─────────────────────────────────────────────────

    private fun doFetch(v: JSONObject): JSONObject {
        val url = v.optString("url")
        val method = v.optString("method", "GET").uppercase()
        val timeout = v.optLong("timeout", 15)
        val follow = v.optString("redirect", "follow") == "follow"

        val client = Http.client.newBuilder()
            .callTimeout(timeout, TimeUnit.SECONDS)
            .followRedirects(follow)
            .followSslRedirects(follow)
            .build()

        val hdrs = linkedMapOf<String, String>()
        v.optJSONObject("headers")?.let { h -> h.keys().forEach { k -> hdrs[k] = h.optString(k) } }
        val contentType = hdrs.entries.firstOrNull { it.key.equals("content-type", true) }?.value

        val rb = Request.Builder().url(url).header("User-Agent", "spkui/1.0")
        hdrs.forEach { (k, value) -> rb.header(k, value) }

        val bodyBytes: ByteArray? = when (val b = v.opt("body")) {
            null, JSONObject.NULL -> null
            is String -> b.toByteArray()
            else -> b.toString().toByteArray()
        }
        val reqBody = when {
            method == "GET" || method == "HEAD" -> null
            bodyBytes != null -> bodyBytes.toRequestBody((contentType ?: "text/plain; charset=utf-8").toMediaTypeOrNull())
            method == "POST" || method == "PUT" || method == "PATCH" -> ByteArray(0).toRequestBody(null)
            else -> null
        }
        rb.method(method, reqBody)

        client.newCall(rb.build()).execute().use { resp ->
            val bytes = resp.body?.bytes() ?: ByteArray(0)
            val headers = JSONObject()
            for (name in resp.headers.names()) headers.put(name.lowercase(), resp.headers[name])
            val text = decodeUtf8OrNull(bytes)
            return JSONObject()
                .put("ok", resp.isSuccessful)
                .put("status", resp.code)
                .put("headers", headers)
                .put("body", text ?: Base64.encodeToString(bytes, Base64.NO_WRAP))
                .put("binary", text == null)
        }
    }

    private fun decodeUtf8OrNull(bytes: ByteArray): String? = try {
        Charsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
            .decode(ByteBuffer.wrap(bytes)).toString()
    } catch (_: CharacterCodingException) {
        null
    }
}

object Http {
    val client: okhttp3.OkHttpClient by lazy { okhttp3.OkHttpClient() }
}
