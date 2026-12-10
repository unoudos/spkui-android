package dev.spork.spkui

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.zip.ZipInputStream

/**
 * Una app instalada:  files/apps/<id>/app/   contenido del .wsk (se reemplaza al reinstalar)
 *                     files/apps/<id>/data/  datos de la app (se conserva al reinstalar)
 */
data class InstalledApp(val id: String, val title: String, val entry: String, val root: File) {
    val appDir: File get() = File(root, "app")
    val dataDir: File get() = File(root, "data")
    val entryFile: File get() = File(appDir, entry)
    val isCli: Boolean get() = entry.endsWith(".htx", ignoreCase = true)
    /** Script Python (EXPERIMENTAL): corre en el WebView con Pyodide (assets/pyodide/), con el mismo módulo `spkui` que en el PC. */
    val isPy: Boolean get() = entry.endsWith(".py", ignoreCase = true)
    /** spork-basic (.sb): se compila a una página en el WebView con sb2js.js (assets/spork/sb2js.js). */
    val isSb: Boolean get() = entry.endsWith(".sb", ignoreCase = true)
    /** Lenguajes que corren dentro del WebView (solo Python, experimental) (no se compilan con Spork ni son HTML). */
    val isScript: Boolean get() = isPy
    /** HTML con Spork en <script type="text/spork">: se sirve tal cual (el sporkw.js de assets/ lo compila en el navegador). */
    val isHtml: Boolean get() = entry.endsWith(".html", ignoreCase = true) || entry.endsWith(".htm", ignoreCase = true)
}

object AppStore {

    private fun appsRoot(ctx: Context) = File(ctx.filesDir, "apps").also { it.mkdirs() }

    fun list(ctx: Context): List<InstalledApp> =
        (appsRoot(ctx).listFiles() ?: emptyArray())
            .filter { it.isDirectory && !it.name.startsWith(".") }
            .mapNotNull { readMeta(it) }
            .sortedBy { it.title.lowercase() }

    fun get(ctx: Context, id: String): InstalledApp? = readMeta(File(appsRoot(ctx), id))

    fun delete(ctx: Context, id: String) {
        File(appsRoot(ctx), id).deleteRecursively()
    }

    private fun readMeta(root: File): InstalledApp? = try {
        val m = JSONObject(File(root, "meta.json").readText())
        InstalledApp(m.getString("id"), m.getString("title"), m.getString("entry"), root)
    } catch (_: Exception) {
        null
    }

    /** Extrae un .wsk (ZIP; Android soporta stored y deflate) e instala la app. */
    fun install(ctx: Context, uri: Uri): InstalledApp {
        val id = sanitizeId(displayName(ctx, uri))
        val root = File(appsRoot(ctx), id)
        val tmp = File(appsRoot(ctx), ".tmp-$id")
        tmp.deleteRecursively()
        tmp.mkdirs()
        val tmpPrefix = tmp.canonicalPath + File.separator

        val input = ctx.contentResolver.openInputStream(uri)
            ?: throw IOException("No se pudo abrir el archivo")
        var files = 0
        var single: String? = null          // archivo suelto (.htx/.htv/.spk) en vez de un .wsk
        input.buffered().use { raw ->
            raw.mark(4)
            val b0 = raw.read(); val b1 = raw.read()
            raw.reset()
            if (!(b0 == 'P'.code && b1 == 'K'.code)) {
                val name = displayName(ctx, uri).substringAfterLast('/')
                if (!Regex(".*\\.(htx|htv|spk|sb|py|html?)", RegexOption.IGNORE_CASE).matches(name)) {
                    tmp.deleteRecursively()
                    throw IOException("Formato no soportado: usa un .wsk, .sb, .htx, .htv, .spk, .py (experimental) o .html")
                }
                FileOutputStream(File(tmp, name)).use { raw.copyTo(it) }
                single = name
                files = 1
            } else ZipInputStream(raw).use { zin ->
                while (true) {
                    val e = zin.nextEntry ?: break
                    val name = e.name.replace('\\', '/')
                    if (e.isDirectory) continue
                    // sin rutas absolutas ni salir de la carpeta (zip slip) — igual que extract_zip de spkui
                    if (name.startsWith("/") || name.contains(':') || name.split('/').any { it == ".." }) continue
                    val out = File(tmp, name)
                    if (!out.canonicalPath.startsWith(tmpPrefix)) continue
                    out.parentFile?.mkdirs()
                    FileOutputStream(out).use { zin.copyTo(it) }
                    files++
                }
            }
        }
        if (files == 0) {
            tmp.deleteRecursively()
            throw IOException("El .wsk está vacío o no es un ZIP válido")
        }

        // Entry point: app.htv / app.htx en la raíz, si no el primer .htv / .htx
        val entry = single ?: listOf("app.sb", "main.sb", "app.htv", "app.htx", "index.html", "app.py", "main.py").firstOrNull { File(tmp, it).exists() }
            ?: (tmp.listFiles() ?: emptyArray()).map { it.name }.sorted()
                .let { names -> names.firstOrNull { it.endsWith(".sb", true) } ?: names.firstOrNull { it.endsWith(".htv", true) } ?: names.firstOrNull { it.endsWith(".htx", true) } ?: names.firstOrNull { it.endsWith(".html", true) } ?: names.firstOrNull { it.endsWith(".py", true) } }
            ?: run {
                tmp.deleteRecursively()
                throw IOException("No se encontró entry point (.htv/.htx) en el .wsk")
            }

        val title = if (entry.endsWith(".htv", true)) {
            val cfg = Htv.parse(File(tmp, entry).readText())
            if (cfg.title != "spkui") cfg.title else entry.substringBeforeLast('.')
        } else if (entry.endsWith(".html", true) || entry.endsWith(".htm", true)) {
            Regex("<title>([^<]*)</title>", RegexOption.IGNORE_CASE).find(File(tmp, entry).readText())?.groupValues?.get(1)?.trim()?.takeIf { it.isNotEmpty() } ?: entry.substringBeforeLast('.')
        } else entry.substringBeforeLast('.')

        root.mkdirs()
        val appDir = File(root, "app")
        appDir.deleteRecursively()
        if (!tmp.renameTo(appDir)) {
            tmp.copyRecursively(appDir, overwrite = true)
            tmp.deleteRecursively()
        }
        File(root, "data").mkdirs()
        File(root, "meta.json").writeText(
            JSONObject().put("id", id).put("title", title).put("entry", entry).toString()
        )
        return InstalledApp(id, title, entry, root)
    }

    // ── editor: crear / leer / guardar scripts ───────────────────────────────

    const val TEMPLATE_HTX = """import "web"
# CLI web: sin el import "web" sería un CLI de terminal

print("¿Cómo te llamas?")
nombre = input()
print("Hola, " + nombre + "!")
"""

    const val TEMPLATE_SB = """#@html
# spork-basic: el programa se compila en el teléfono a una página (sb2js)
var string nombre = "mundo"
print("Hola, " + nombre + "!")
"""

    const val TEMPLATE_HTV = """# @title "Mi app"
import "gui"

app "Mi app" {
  page Home "/" {
    state {
      count = 0
    }

    h1 "Hola Spork ⚡"

    card {
      text count
      button mas {
        text: "＋"
        onClick: count = count + 1
      }
    }
  }
}
"""

    /** Crea una app nueva. ext = ".sb" | ".htx" | ".htv" | ".html". Con empty=true solo lleva lo mínimo (sin el ejemplo). */
    fun createBlank(ctx: Context, title: String, ext: String, empty: Boolean = false): InstalledApp {
        val base = sanitizeId(title)
        var id = base
        var n = 2
        while (File(appsRoot(ctx), id).exists()) id = "$base-${n++}"
        val root = File(appsRoot(ctx), id)
        val entry = if (ext == ".html") "index.html" else "app$ext"
        File(root, "app").mkdirs()
        File(root, "data").mkdirs()
        val text = when {
            ext == ".html" -> htmlTemplate(title.ifBlank { id }.replace("<", "").replace(">", ""), empty)
            empty && ext == ".htv" -> "# @title \"${title.ifBlank { id }.replace("\"", "")}\"\nimport \"gui\"\n\n"
            empty -> ""   // .htx vacío: en Android se compila siempre como web, no hace falta import "web"
            ext == ".sb" -> if (empty) "" else TEMPLATE_SB
            ext == ".htv" -> TEMPLATE_HTV
            else -> TEMPLATE_HTX
        }
        File(root, "app/$entry").writeText(text)
        File(root, "meta.json").writeText(
            JSONObject().put("id", id).put("title", title.ifBlank { id }).put("entry", entry).toString()
        )
        return InstalledApp(id, title.ifBlank { id }, entry, root)
    }

    /** Plantilla .html: Spork escrito como si fuera JS dentro de <script type="text/spork"> (sporkw.js lo compila en el navegador). */
    private fun htmlTemplate(title: String, empty: Boolean): String {
        val body = if (empty) "" else "# Aqui va tu codigo Spork, como si fuera JS\nprint(\"hola\")\n\nfor i in 1..4 {\n    print(\"linea #{i}\")\n}\n"
        return "<!DOCTYPE html>\n<html lang=\"es\">\n<head>\n<meta charset=\"UTF-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\">\n<title>$title</title>\n<style>\n  html, body { margin: 0; height: 100%; background: #111; }\n  #spork-console { position: fixed; inset: 0; margin: 0; padding: 12px 16px; overflow: auto; background: #111; color: #e6e6e6; font: 14px/1.45 ui-monospace, Consolas, monospace; white-space: pre-wrap; }\n  #spork-console:empty { display: none; }\n</style>\n</head>\n<body>\n<div id=\"app\"><pre id=\"spork-console\"></pre></div>\n<script src=\"assets/sporkw.js\"></script>\n<script type=\"text/spork\">\n$body</script>\n</body>\n</html>\n"
    }

    fun readSource(app: InstalledApp): String = app.entryFile.readText()

    fun writeSource(app: InstalledApp, text: String) {
        app.entryFile.writeText(text)
    }

    private fun displayName(ctx: Context, uri: Uri): String {
        if (uri.scheme == "content") {
            ctx.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val n = c.getString(0)
                    if (!n.isNullOrBlank()) return n
                }
            }
        }
        return uri.lastPathSegment?.substringAfterLast('/') ?: "app.wsk"
    }
}
