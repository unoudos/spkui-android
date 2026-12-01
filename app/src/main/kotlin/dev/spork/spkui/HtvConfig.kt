package dev.spork.spkui

/**
 * Configuración de ventana de un .htv — port de htv.rs.
 *
 * Frontmatter (`clave: valor`) y directivas `# @title "X"`, `# @windowW`, `# @windowH`.
 * En Android width/height/frameless/always_on_top/transparent/x/y no aplican; se leen y se ignoran.
 * Clave nueva solo-móvil:  orientation: portrait | landscape | auto
 */
data class HtvConfig(
    var title: String = "spkui",
    var width: Int = 1024,
    var height: Int = 768,
    var fullscreen: Boolean = false,
    var frameless: Boolean = false,
    var devtools: Boolean = false,
    var onClose: String = "",
    var url: String? = null,
    var pwa: Boolean = false,
    var icon: String? = null,
    var orientation: String = "auto",
)

object Htv {

    fun parse(src: String): HtvConfig {
        val cfg = HtvConfig()
        parseDirectives(src, cfg)   // `# @title ...` (estilo .spk)
        parseFrontmatter(src, cfg)  // `clave: valor` (si existe, manda)
        return cfg
    }

    private fun parseDirectives(src: String, cfg: HtvConfig) {
        for (raw in src.lines()) {
            val line = raw.trim()
            val lower = line.lowercase()
            if (line.startsWith("app ") || line.startsWith("page ") ||
                lower.startsWith("<!doctype") || lower.startsWith("<html")
            ) break
            if (!line.startsWith("#")) continue
            val rest = line.substring(1).trimStart()
            if (!rest.startsWith("@")) continue
            val body = rest.substring(1)
            val idx = body.indexOfFirst { it.isWhitespace() }
            if (idx < 0) continue
            val key = body.substring(0, idx).trim()
            val v = body.substring(idx).trim().trim('"').trim('\'')
            when (key) {
                "title" -> cfg.title = v
                "windowW" -> v.toIntOrNull()?.let { cfg.width = it }
                "windowH" -> v.toIntOrNull()?.let { cfg.height = it }
            }
        }
    }

    private fun parseFrontmatter(src: String, cfg: HtvConfig) {
        for (raw in src.lines()) {
            val line = raw.trim()
            if (line.startsWith("import ") || line.startsWith("def ") || line.startsWith("app ") ||
                line.startsWith("page ") || line.startsWith("html ") || line.startsWith("component ") ||
                line.startsWith("<!DOCTYPE") || line.startsWith("<html") ||
                (line.isNotEmpty() && !line.startsWith("#") && !line.contains(':'))
            ) break
            if (line.isEmpty() || line.startsWith("#")) continue
            val colon = line.indexOf(':')
            if (colon < 0) continue
            val key = line.substring(0, colon).trim()
            val v = line.substring(colon + 1).trim().trim('"').trim('\'')
            when (key) {
                "title" -> cfg.title = v
                "width" -> cfg.width = v.toIntOrNull() ?: 1024
                "height" -> cfg.height = v.toIntOrNull() ?: 768
                "fullscreen" -> cfg.fullscreen = v == "true"
                "frameless" -> cfg.frameless = v == "true"
                "devtools" -> cfg.devtools = v == "true"
                "on_close" -> cfg.onClose = v
                "url" -> cfg.url = v
                "pwa" -> cfg.pwa = v == "true"
                "icon" -> cfg.icon = v
                "orientation" -> cfg.orientation = v.lowercase()
            }
        }
        if (cfg.pwa) cfg.frameless = true
    }

    /**
     * Devuelve el HTML puro (sin frontmatter) si el .htv ya es HTML; null si es código Spork
     * que habría que compilar (en escritorio lo hace `spork --print-html`).
     */
    fun htmlBody(src: String): String? {
        var offset = 0
        for (raw in src.split("\n")) {
            val t = raw.trim()
            val lineStart = offset
            offset += raw.length + 1
            if (t.isEmpty() || t.startsWith("#")) continue
            val lower = t.lowercase()
            if (lower.startsWith("<!doctype") || lower.startsWith("<html") || lower.startsWith("<!")) {
                return src.substring(lineStart.coerceAtMost(src.length))
            }
            if (t.contains(':') && !t.startsWith("<")) continue   // línea de frontmatter
            return null
        }
        return null
    }
}
