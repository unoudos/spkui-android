package dev.spork.spkui

import android.content.Intent
import android.graphics.Typeface
import android.net.Uri
import android.os.Bundle
import android.view.Gravity
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ListView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat

/**
 * Pantalla de inicio de spkui en Android: apps instaladas + "Abrir .wsk".
 * También recibe el intent VIEW cuando se toca un .wsk en el gestor de archivos.
 */
class LauncherActivity : AppCompatActivity() {

    private lateinit var list: ListView
    private lateinit var empty: TextView
    private var apps: List<InstalledApp> = emptyList()

    private val picker = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) installAndRun(uri)
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            applySystemBarPadding(dp(16))
        }
        root.addView(TextView(this).apply {
            text = "spkui"
            textSize = 32f
            setTypeface(typeface, Typeface.BOLD)
        })
        root.addView(TextView(this).apply {
            text = "Abre un .wsk, .htx, .htv, .spk, .py (experimental) o .html para instalarlo y ejecutarlo."
            setPadding(0, dp(4), 0, dp(16))
        })
        val buttons = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        buttons.addView(Button(this).apply {
            text = "Abrir archivo…"
            setOnClickListener { picker.launch(arrayOf("*/*")) }
        })
        buttons.addView(Button(this).apply {
            text = "Nuevo…"
            setOnClickListener { newScript() }
        })
        root.addView(buttons)

        empty = TextView(this).apply {
            text = "Todavía no hay apps instaladas."
            gravity = Gravity.CENTER
            setPadding(0, dp(32), 0, 0)
        }
        list = ListView(this).apply {
            emptyView = empty
            setOnItemClickListener { _, _, pos, _ -> launch(apps[pos]) }
            setOnItemLongClickListener { _, _, pos, _ ->
                val app = apps[pos]
                AlertDialog.Builder(this@LauncherActivity)
                    .setTitle(app.title)
                    .setItems(arrayOf("Editar", "Desinstalar")) { _, which ->
                        if (which == 0) startActivity(EditorActivity.intent(this@LauncherActivity, app.id))
                        else AlertDialog.Builder(this@LauncherActivity)
                            .setTitle(app.title)
                            .setMessage("¿Desinstalar esta app y borrar sus datos?")
                            .setPositiveButton("Desinstalar") { _, _ ->
                                AppStore.delete(this@LauncherActivity, app.id)
                                refresh()
                            }
                            .setNegativeButton("Cancelar", null)
                            .show()
                    }
                    .show()
                true
            }
        }
        root.addView(list, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
        root.addView(empty)
        setContentView(root)

        // al recrearse la actividad (rotación, proceso matado) getIntent() devuelve el VIEW original: no reinstalar ni relanzar
        if (savedInstanceState == null) handleIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        refresh()
    }

    private fun refresh() {
        apps = AppStore.list(this)
        list.adapter = ArrayAdapter(
            this, android.R.layout.simple_list_item_1,
            apps.map { it.title },
        )
    }

    private fun handleIntent(i: Intent?) {
        val uri = i?.takeIf { it.action == Intent.ACTION_VIEW }?.data ?: return
        setIntent(Intent())   // no reinstalar al rotar / volver
        installAndRun(uri)
    }

    private fun installAndRun(uri: Uri) {
        Toast.makeText(this, "Instalando…", Toast.LENGTH_SHORT).show()
        Thread {
            try {
                val app = AppStore.install(this, uri)
                runOnUiThread {
                    refresh()
                    launch(app)
                }
            } catch (e: Exception) {
                runOnUiThread {
                    Toast.makeText(this, "No se pudo instalar: ${e.message}", Toast.LENGTH_LONG).show()
                }
            }
        }.start()
    }

    /** "Nuevo…": pide nombre y tipo (.htx consola / .htv página) y abre el editor. */
    private fun newScript() {
        val name = android.widget.EditText(this).apply { hint = "Nombre"; setSingleLine() }
        val group = android.widget.RadioGroup(this)
        val rbSb = android.widget.RadioButton(this).apply { text = "spork-basic (.sb)"; id = 1004 }
        val rbHtx = android.widget.RadioButton(this).apply { text = "Consola (.htx)"; id = 1001 }
        val rbHtv = android.widget.RadioButton(this).apply { text = "Página visual (.htv)"; id = 1002 }
        val rbHtml = android.widget.RadioButton(this).apply { text = "HTML con Spork (.html)"; id = 1003 }
        group.addView(rbSb); group.addView(rbHtx); group.addView(rbHtv); group.addView(rbHtml)
        group.check(1004)
        val emptyBox = android.widget.CheckBox(this).apply { text = "Empezar vacío (sin ejemplo)" }
        val pad = dp(20)
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, dp(8), pad, 0)
            addView(name, LinearLayout.LayoutParams(-1, -2))
            addView(group, LinearLayout.LayoutParams(-1, -2))
            addView(emptyBox, LinearLayout.LayoutParams(-1, -2))
        }
        AlertDialog.Builder(this)
            .setTitle("Nuevo script")
            .setView(box)
            .setPositiveButton("Crear") { _, _ ->
                val t = name.text.toString().trim().ifEmpty { "mi-app" }
                val ext = when (group.checkedRadioButtonId) { 1002 -> ".htv"; 1003 -> ".html"; 1001 -> ".htx"; else -> ".sb" }
                val app = AppStore.createBlank(this, t, ext, emptyBox.isChecked)
                refresh()
                startActivity(EditorActivity.intent(this, app.id))
            }
            .setNegativeButton("Cancelar", null)
            .show()
    }

    private fun launch(app: InstalledApp) {
        startActivity(AppActivity.launchIntent(this, app.id))
    }
}
