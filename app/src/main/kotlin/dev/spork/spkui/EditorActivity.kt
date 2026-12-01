package dev.spork.spkui

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.widget.FrameLayout
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import java.io.File
import java.security.SecureRandom

/**
 * Editor de scripts (.htx / .htv) de una app instalada: CodeMirror 6 dentro de un WebView
 * (assets/editor), con colores de Spork, números de línea, deshacer, símbolos rápidos y errores
 * marcados en su línea. Se guarda solo; «▶ Ejecutar» abre la app (se compila al abrirla).
 */
class EditorActivity : AppCompatActivity() {

    private lateinit var app: InstalledApp
    private lateinit var web: WebView
    private var server: SpkuiServer? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)

        val found = intent.getStringExtra(EXTRA_ID)?.let { AppStore.get(this, it) }
        if (found == null) {
            Toast.makeText(this, "No se encontró la app", Toast.LENGTH_LONG).show()
            finish()
            return
        }
        app = found
        title = app.title

        val root = FrameLayout(this).apply { setBackgroundColor(0xFF1E2127.toInt()); applySystemBarPadding() }
        setContentView(root)

        val html = assets.open("editor/editor.html").bufferedReader().use { it.readText() }
            .replace("__TITLE__", escHtml(app.title))
            .replace("__ENTRY_JS__", org.json.JSONObject.quote(app.entry).removeSurrounding("\""))
            .replace("__ENTRY__", escHtml(app.entry))

        val token = ByteArray(24).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
        val srv = SpkuiServer(this, app.appDir, html, app.entry, File(cacheDir, "editor-unused"), null, null, token)
        srv.start(5000, true)
        server = srv

        web = WebView(this).apply {
            setBackgroundColor(Color.TRANSPARENT)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            addJavascriptInterface(object {
                @JavascriptInterface
                fun run() {
                    runOnUiThread { startActivity(AppActivity.launchIntent(this@EditorActivity, app.id)) }
                }
            }, "AndroidEditor")
        }
        root.addView(web, FrameLayout.LayoutParams(-1, -1))
        web.loadUrl(srv.entryUrl())
    }

    private fun escHtml(s: String) = s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;")

    override fun onPause() {
        super.onPause()
        if (::web.isInitialized) web.evaluateJavascript("window.__flush && window.__flush()", null)
    }

    override fun onDestroy() {
        server?.stop()
        if (::web.isInitialized) {
            (web.parent as? FrameLayout)?.removeView(web)
            web.destroy()
        }
        super.onDestroy()
    }

    companion object {
        const val EXTRA_ID = "app_id"
        fun intent(ctx: Context, id: String) = Intent(ctx, EditorActivity::class.java).putExtra(EXTRA_ID, id)
    }
}
