package dev.spork.spkui

import android.Manifest
import android.app.ActivityManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.io.File
import java.security.SecureRandom
import java.util.concurrent.CompletableFuture

/**
 * Una "ventana" spkui: abre una app .wsk instalada en un WebView, servida por SpkuiServer.
 * Equivale a launch_window() de spkui (tao + wry), pero con la ventana de Android.
 */
class AppActivity : AppCompatActivity(), SpkuiHost {

    companion object {
        private const val EXTRA_ID = "app_id"
        private const val TAG = "spkui"
        private const val CHANNEL = "spkui"

        fun launchIntent(ctx: Context, id: String): Intent =
            Intent(ctx, AppActivity::class.java)
                .putExtra(EXTRA_ID, id)
                // data distinta por app: Android compara intents sin mirar los extras y podría reutilizar la tarea de otra app
                .setData(android.net.Uri.parse("spkui://app/" + android.net.Uri.encode(id)))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_DOCUMENT or Intent.FLAG_ACTIVITY_MULTIPLE_TASK)
    }

    private lateinit var web: WebView
    private lateinit var root: FrameLayout
    private var cfg = HtvConfig()
    private var server: SpkuiServer? = null
    private var ipc: Ipc? = null
    private var fullscreen = false
    private var notifId = 1

    // ── ActivityResult: diálogos de archivo, <input type=file>, permisos ──────
    private var pendingPick: CompletableFuture<String?>? = null
    private val pickLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        val uri = if (r.resultCode == RESULT_OK) r.data?.data else null
        pendingPick?.complete(uri?.toString())
        pendingPick = null
    }

    private var chooserCb: ValueCallback<Array<Uri>>? = null
    private val chooserLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        chooserCb?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(r.resultCode, r.data))
        chooserCb = null
    }

    private var pendingWebPerm: PermissionRequest? = null
    private val mediaPermLauncher = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { grants ->
        val req = pendingWebPerm
        pendingWebPerm = null
        if (req != null) {
            if (grants.isNotEmpty() && grants.values.all { it }) req.grant(req.resources) else req.deny()
        }
    }

    private val notifPermLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }
    private val locPermLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }
    @Volatile private var permWait: CompletableFuture<Boolean>? = null
    private val genPermLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) { ok -> permWait?.complete(ok) }

    // ── Ciclo de vida ─────────────────────────────────────────────────────────

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)

        root = FrameLayout(this).apply { applySystemBarPadding((10 * resources.displayMetrics.density).toInt()) }
        setContentView(root)

        val id = intent.getStringExtra(EXTRA_ID)
        val app = id?.let { AppStore.get(this, it) }
        if (app == null) {
            showMessage("No se encontró la app instalada.")
            return
        }
        val src = try {
            app.entryFile.readText()
        } catch (e: Exception) {
            showMessage("No se puede leer ${app.entry}: ${e.message}")
            return
        }
        cfg = Htv.parse(src)
        if (cfg.title == "spkui") cfg.title = app.title

        // .htx y código Spork sin compilar: se compila en el dispositivo (sporkc.core.js dentro del WebView)
        val html: String? = if (cfg.url == null && app.isHtml) src else if (cfg.url == null && !app.isCli && !app.isScript && !app.isSb) Htv.htmlBody(src) else null

        applyWindowConfig(app)

        web = WebView(this).apply {
            layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
            setBackgroundColor(Color.TRANSPARENT)
        }
        root.addView(web)
        configureWebView()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when (cfg.onClose.trim()) {
                    // el JS recibe spkui:closeRequested y llama a confirmClose / cancelClose
                    "confirm" -> evalJs("window.postMessage({__spkui_wm:'closeRequested'},'*')")
                    "hide", "minimize" -> moveTaskToBack(true)
                    else -> if (cfg.url != null && web.canGoBack()) web.goBack() else finish()
                }
            }
        })

        if (cfg.url != null) {
            // modo PWA / URL: sin servidor local ni API __spkui
            web.loadUrl(cfg.url!!)
        } else {
            val token = ByteArray(24).also { SecureRandom().nextBytes(it) }
                .joinToString("") { "%02x".format(it) }
            val icon = cfg.icon?.let { File(app.appDir, it) }?.takeIf { it.isFile }
                ?: listOf("assets/favicon.ico", "assets/favicon.png", "favicon.ico", "favicon.png", "icon.png", "icon.ico").map { File(app.appDir, it) }.firstOrNull { it.isFile }
            app.dataDir.mkdirs()
            val ipc = Ipc(this, this, app.appDir, app.dataDir).also { this.ipc = it }
            val srv = SpkuiServer(this, app.appDir, html, app.entry, File(cacheDir, "compiled/${app.id}"), icon, ipc, token)
            srv.start(5000, true)
            server = srv
            web.loadUrl(srv.entryUrl())
        }
    }

    override fun onDestroy() {
        server?.stop()
        ipc?.shutdown()
        pendingPick?.complete(null)
        if (::web.isInitialized) {
            root.removeView(web)
            web.destroy()
        }
        super.onDestroy()
    }

    // ── Configuración ─────────────────────────────────────────────────────────

    @Suppress("DEPRECATION")
    private fun applyWindowConfig(app: InstalledApp) {
        title = cfg.title
        runCatching {
            val icon = cfg.icon?.let { File(app.appDir, it) }?.takeIf { it.isFile }
                ?: listOf("assets/favicon.ico", "assets/favicon.png", "favicon.ico", "favicon.png", "icon.png", "icon.ico").map { File(app.appDir, it) }.firstOrNull { it.isFile }
            if (icon != null) {
                val bmp = BitmapFactory.decodeFile(icon.path)
                if (bmp != null) setTaskDescription(ActivityManager.TaskDescription(cfg.title, bmp))
                else setTaskDescription(ActivityManager.TaskDescription(cfg.title))
            } else {
                setTaskDescription(ActivityManager.TaskDescription(cfg.title))
            }
        }
        requestedOrientation = when (cfg.orientation) {
            "portrait" -> ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
            "landscape" -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            else -> ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        }
        if (cfg.fullscreen) {
            fullscreen = true
            applyFullscreen()
        }
    }

    private fun applyFullscreen() {
        val c = WindowCompat.getInsetsController(window, window.decorView)
        if (fullscreen) {
            c.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            c.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            c.show(WindowInsetsCompat.Type.systemBars())
        }
    }

    private fun configureWebView() {
        WebView.setWebContentsDebuggingEnabled(cfg.devtools)
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            userAgentString = userAgentString + " spkui/android"
        }
        android.webkit.CookieManager.getInstance().setAcceptCookie(true)

        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val u = request.url
                // en modo URL/PWA todo se queda dentro; en local solo 127.0.0.1, lo demás al navegador
                if (cfg.url != null || u.host == "127.0.0.1") return false
                return try {
                    startActivity(Intent(Intent.ACTION_VIEW, u))
                    true
                } catch (_: Exception) {
                    false
                }
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                Log.d(TAG, "[js] ${m.message()} (${m.sourceId()}:${m.lineNumber()})")
                return true
            }

            // getUserMedia: cámara / micrófono (p. ej. DSP/APRS con el micro del móvil)
            override fun onPermissionRequest(req: PermissionRequest) {
                runOnUiThread {
                    val need = mutableListOf<String>()
                    for (r in req.resources) when (r) {
                        PermissionRequest.RESOURCE_VIDEO_CAPTURE -> need += Manifest.permission.CAMERA
                        PermissionRequest.RESOURCE_AUDIO_CAPTURE -> need += Manifest.permission.RECORD_AUDIO
                    }
                    val missing = need.filter {
                        ContextCompat.checkSelfPermission(this@AppActivity, it) != PackageManager.PERMISSION_GRANTED
                    }
                    if (missing.isEmpty()) {
                        req.grant(req.resources)
                    } else {
                        pendingWebPerm?.deny()
                        pendingWebPerm = req
                        mediaPermLauncher.launch(missing.toTypedArray())
                    }
                }
            }

            override fun onShowFileChooser(
                w: WebView, cb: ValueCallback<Array<Uri>>, params: WebChromeClient.FileChooserParams,
            ): Boolean {
                chooserCb?.onReceiveValue(null)
                chooserCb = cb
                return try {
                    chooserLauncher.launch(params.createIntent())
                    true
                } catch (_: Exception) {
                    chooserCb = null
                    false
                }
            }
        }
    }

    private fun showMessage(msg: String) {
        root.addView(
            TextView(this).apply {
                text = msg
                textSize = 16f
                setPadding(48, 48, 48, 48)
            }
        )
    }

    // ── SpkuiHost ──────────────────────────────────────────────────────────────

    override val devtoolsEnabled: Boolean get() = cfg.devtools

    override fun setWindowTitle(t: String) {
        runOnUiThread {
            title = t
            runCatching { setTaskDescription(ActivityManager.TaskDescription(t)) }
        }
    }

    override fun close() {
        runOnUiThread { finish() }
    }

    override fun toggleFullscreen(): Boolean {
        fullscreen = !fullscreen
        runOnUiThread { applyFullscreen() }
        return fullscreen
    }

    override fun confirmClose() {
        runOnUiThread { finish() }
    }

    override fun cancelClose() { /* la ventana sigue abierta */ }

    override fun showNotification(title: String, body: String): Boolean {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            runOnUiThread { notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS) }
            return false   // la primera vez solo pide el permiso
        }
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "spkui", NotificationManager.IMPORTANCE_DEFAULT))
        val n = NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_launcher)
            .setContentTitle(title)
            .setContentText(body)
            .setAutoCancel(true)
            .build()
        nm.notify(notifId++, n)
        return true
    }

    override fun wifiScan(): org.json.JSONArray {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            runOnUiThread { locPermLauncher.launch(Manifest.permission.ACCESS_FINE_LOCATION) }
            throw java.io.IOException("Android pide permiso de ubicación para ver redes Wi-Fi: acéptalo y vuelve a intentarlo")
        }
        val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as android.net.wifi.WifiManager
        if (!wm.isWifiEnabled) throw java.io.IOException("El Wi-Fi está apagado")
        val lm = getSystemService(Context.LOCATION_SERVICE) as android.location.LocationManager
        if (Build.VERSION.SDK_INT >= 28 && !lm.isLocationEnabled)
            throw java.io.IOException("Activa la ubicación del teléfono: Android la exige para listar redes Wi-Fi")

        // pide un escaneo nuevo y espera hasta 10 s; Android limita a ~4 cada 2 min y entonces devuelve el último resultado
        val done = CompletableFuture<Boolean>()
        val rx = object : android.content.BroadcastReceiver() {
            override fun onReceive(c: Context?, i: Intent?) { done.complete(true) }
        }
        ContextCompat.registerReceiver(
            this, rx, android.content.IntentFilter(android.net.wifi.WifiManager.SCAN_RESULTS_AVAILABLE_ACTION),
            ContextCompat.RECEIVER_NOT_EXPORTED,
        )
        try {
            @Suppress("DEPRECATION")
            if (wm.startScan()) try { done.get(10, java.util.concurrent.TimeUnit.SECONDS) } catch (_: Exception) {}
        } finally {
            try { unregisterReceiver(rx) } catch (_: Exception) {}
        }

        @Suppress("DEPRECATION")
        val list = wm.scanResults.sortedByDescending { it.level }
        val out = org.json.JSONArray()
        for (r in list) {
            val f = r.frequency
            val canal = when {
                f == 2484 -> 14
                f in 2412..2472 -> (f - 2407) / 5
                f in 5160..5885 -> (f - 5000) / 5
                f in 5955..7115 -> (f - 5950) / 5
                else -> 0
            }
            val banda = when { f < 3000 -> "2.4 GHz"; f < 5900 -> "5 GHz"; else -> "6 GHz" }
            val cap = r.capabilities ?: ""
            val seg = when {
                cap.contains("SAE") -> "WPA3"
                cap.contains("WPA2") || cap.contains("RSN") -> "WPA2"
                cap.contains("WPA") -> "WPA"
                cap.contains("WEP") -> "WEP"
                else -> "Abierta"
            }
            @Suppress("DEPRECATION")
            val ssid = r.SSID.orEmpty().ifEmpty { "(oculta)" }
            out.put(
                org.json.JSONObject()
                    .put("ssid", ssid).put("bssid", r.BSSID ?: "")
                    .put("dbm", r.level).put("calidad", ((r.level + 100) * 2).coerceIn(0, 100))
                    .put("mhz", f).put("canal", canal).put("banda", banda).put("seguridad", seg)
            )
        }
        return out
    }

    override fun clipboardWrite(text: String): Boolean {
        val done = CompletableFuture<Boolean>()
        runOnUiThread {
            done.complete(runCatching {
                (getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager)
                    .setPrimaryClip(ClipData.newPlainText("spkui", text))
            }.isSuccess)
        }
        return done.get()
    }

    override fun requestPermission(perm: String): Boolean {
        if (ContextCompat.checkSelfPermission(this, perm) == PackageManager.PERMISSION_GRANTED) return true
        val f = CompletableFuture<Boolean>()
        permWait?.complete(false)
        permWait = f
        runOnUiThread { genPermLauncher.launch(perm) }
        // se llama desde un hilo del servidor (nunca desde la UI): espera a que el usuario conteste
        return try { f.get(90, java.util.concurrent.TimeUnit.SECONDS) } catch (_: Exception) { false }
    }

    override fun clipboardRead(): String? {
        val done = CompletableFuture<String?>()
        runOnUiThread {
            done.complete(runCatching {
                val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                cm.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(this)?.toString()
            }.getOrNull())
        }
        return done.get()
    }

    override fun pick(kind: String, title: String, name: String): String? {
        val f = CompletableFuture<String?>()
        runOnUiThread {
            pendingPick?.complete(null)
            pendingPick = f
            val i = when (kind) {
                "save" -> Intent(Intent.ACTION_CREATE_DOCUMENT)
                    .addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
                    .putExtra(Intent.EXTRA_TITLE, name.ifBlank { "archivo" })
                "folder" -> Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
                else -> Intent(Intent.ACTION_OPEN_DOCUMENT)
                    .addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
            }
            try {
                pickLauncher.launch(i)
            } catch (_: Exception) {
                f.complete(null)
            }
        }
        return f.get()
    }

    override fun evalJs(js: String) {
        runOnUiThread { if (::web.isInitialized) web.evaluateJavascript(js, null) }
    }
}

