package dev.spork.spkui

import android.view.View
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

/** Rellena el padding con las barras del sistema / teclado (edge-to-edge en todas las versiones). */
fun View.applySystemBarPadding(extraPx: Int = 0) {
    ViewCompat.setOnApplyWindowInsetsListener(this) { v, insets ->
        val i = insets.getInsets(
            WindowInsetsCompat.Type.systemBars() or
                WindowInsetsCompat.Type.displayCutout() or
                WindowInsetsCompat.Type.ime()
        )
        v.setPadding(i.left + extraPx, i.top + extraPx, i.right + extraPx, i.bottom + extraPx)
        WindowInsetsCompat.CONSUMED
    }
}

/** "Mi App (2).wsk" -> "mi-app--2-" : id seguro para carpeta. */
fun sanitizeId(name: String): String {
    val base = name.substringBeforeLast('.', name).lowercase()
    val id = base.map { if (it in 'a'..'z' || it in '0'..'9' || it == '_' || it == '-') it else '-' }
        .joinToString("")
        .trim('-')
    return id.ifEmpty { "app" }
}
