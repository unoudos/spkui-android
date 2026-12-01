package dev.spork.spkui

import android.database.Cursor
import android.database.sqlite.SQLiteCursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteProgram
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException

// Clave JSON de los blobs: el caracter dolar + "blob" (separado para que Kotlin no lo trate como plantilla)
private val BLOB_KEY = Char(36) + "blob"   // Char(36) = dolar

/**
 * Puente SQLite de spkui-android. Mismo contrato que sql.rs en spkui (escritorio):
 *
 *   sqlOpen  { name }              -> { db, path }   abre/crea <dataDir>/<name>.db
 *   sqlExec  { db, sql, params? }  -> { changes, lastId }
 *   sqlQuery { db, sql, params? }  -> [ { col: valor, ... }, ... ]
 *   sqlClose { db }                -> true
 *
 * Tipos JSON: null, entero, real, texto, bool (-> 0/1) y bytes como { "$blob": "<base64>" }
 * (parámetros y resultados). Una sentencia por llamada; los parámetros van siempre aparte (?).
 * Usa el SQLite del sistema (sin dependencias nuevas). Sin WAL a propósito: un único .db copiable
 * entre spkui y spkui-android.
 */
class SqlBridge(private val dir: File) {
    private var next = 1L
    private val conns = HashMap<Long, SQLiteDatabase>()
    private val names = HashMap<String, Long>()   // nombre de fichero -> id

    /** Comprobación rápida: host, versión de SQLite y carpeta de datos. */
    fun ping(): JSONObject {
        val ver = SQLiteDatabase.create(null).use { d ->
            d.rawQuery("SELECT sqlite_version()", null).use { c -> if (c.moveToFirst()) c.getString(0) else "?" }
        }
        return JSONObject().put("host", "android").put("sqlite", ver).put("dir", dir.absolutePath)
    }

    @Synchronized
    fun open(name: String): JSONObject {
        val fileName = dbFileName(name)
        val file = File(dir, fileName)
        names[fileName]?.let { return JSONObject().put("db", it).put("path", file.absolutePath) }
        dir.mkdirs()
        val db = SQLiteDatabase.openOrCreateDatabase(file, null)
        db.disableWriteAheadLogging()
        db.setForeignKeyConstraintsEnabled(true)
        val id = next++
        conns[id] = db
        names[fileName] = id
        return JSONObject().put("db", id).put("path", file.absolutePath)
    }

    @Synchronized
    fun exec(v: JSONObject): JSONObject {
        val db = conn(v)
        val sql = v.optString("sql").ifEmpty { throw IOException("falta 'sql'") }
        checkSingle(sql)
        db.compileStatement(sql).use { st ->
            bind(st, v.optJSONArray("params"))
            st.execute()
        }
        db.rawQuery("SELECT changes(), last_insert_rowid()", null).use { c ->
            c.moveToFirst()
            return JSONObject().put("changes", c.getLong(0)).put("lastId", c.getLong(1))
        }
    }

    @Synchronized
    fun query(v: JSONObject): JSONArray {
        val db = conn(v)
        val sql = v.optString("sql").ifEmpty { throw IOException("falta 'sql'") }
        checkSingle(sql)
        val params = v.optJSONArray("params")
        // rawQuery solo acepta parámetros String; con la factory enlazamos con su tipo real.
        val cursor = db.rawQueryWithFactory(
            { _, driver, editTable, query ->
                bind(query, params)
                SQLiteCursor(driver, editTable, query)
            },
            sql, null, "",   // editTable no admite null (API 35); "" = sin tabla editable
        )
        cursor.use { c ->
            val out = JSONArray()
            val n = c.columnCount
            while (c.moveToNext()) {
                val row = JSONObject()
                for (i in 0 until n) {
                    val col = c.getColumnName(i)
                    when (c.getType(i)) {
                        Cursor.FIELD_TYPE_NULL -> row.put(col, JSONObject.NULL)
                        Cursor.FIELD_TYPE_INTEGER -> row.put(col, c.getLong(i))
                        Cursor.FIELD_TYPE_FLOAT -> row.put(col, c.getDouble(i))
                        Cursor.FIELD_TYPE_BLOB -> row.put(
                            col,
                            JSONObject().put(BLOB_KEY, Base64.encodeToString(c.getBlob(i), Base64.NO_WRAP)),
                        )
                        else -> row.put(col, c.getString(i))
                    }
                }
                out.put(row)
            }
            return out
        }
    }

    @Synchronized
    fun close(id: Long): Boolean {
        names.entries.removeAll { it.value == id }
        val db = conns.remove(id) ?: return false
        db.close()
        return true
    }

    @Synchronized
    fun closeAll() {
        conns.values.forEach { runCatching { it.close() } }
        conns.clear()
        names.clear()
    }

    // ── helpers ──────────────────────────────────────────────────────────────

    private fun conn(v: JSONObject): SQLiteDatabase {
        if (!v.has("db")) throw IOException("falta 'db'")
        return conns[v.optLong("db")] ?: throw IOException("base de datos no abierta (usa sqlOpen)")
    }

    private fun bind(p: SQLiteProgram, params: JSONArray?) {
        if (params == null) return
        for (i in 0 until params.length()) {
            val idx = i + 1
            when (val x = params.get(i)) {
                JSONObject.NULL -> p.bindNull(idx)
                is Boolean -> p.bindLong(idx, if (x) 1L else 0L)
                is Int -> p.bindLong(idx, x.toLong())
                is Long -> p.bindLong(idx, x)
                is Double -> p.bindDouble(idx, x)
                is String -> p.bindString(idx, x)
                is JSONObject ->
                    if (x.has(BLOB_KEY)) p.bindBlob(idx, Base64.decode(x.getString(BLOB_KEY), Base64.DEFAULT))
                    else throw IOException("parámetro objeto no soportado (solo {\"$BLOB_KEY\": base64})")
                else -> throw IOException("tipo de parámetro no soportado: ${x.javaClass.simpleName}")
            }
        }
    }

    /**
     * SQLite en Android ejecuta solo la primera sentencia y descarta el resto sin avisar;
     * rusqlite da error. Aquí se da error también, para que ambos hosts se comporten igual.
     */
    private fun checkSingle(sql: String) {
        var seenSemicolon = false
        var i = 0
        while (i < sql.length) {
            val ch = sql[i]
            when {
                ch == '\'' || ch == '"' || ch == '`' -> {
                    if (seenSemicolon) throw multi()
                    i++
                    while (i < sql.length) {
                        if (sql[i] == ch) {
                            if (i + 1 < sql.length && sql[i + 1] == ch) i++ else break
                        }
                        i++
                    }
                }
                ch == '-' && sql.startsWith("--", i) -> while (i < sql.length && sql[i] != '\n') i++
                ch == '/' && sql.startsWith("/*", i) -> {
                    val e = sql.indexOf("*/", i + 2)
                    i = if (e < 0) sql.length else e + 1
                }
                ch == ';' -> seenSemicolon = true
                !ch.isWhitespace() -> if (seenSemicolon) throw multi()
            }
            i++
        }
    }

    private fun multi() = IOException("una sola sentencia SQL por llamada (hay varias separadas por ';')")

    private fun dbFileName(name: String): String {
        val ok = name.isNotEmpty() && name.length <= 64 && !name.startsWith(".") &&
            name.all { it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' || it == '.' || it == '_' || it == '-' }
        if (!ok) throw IOException(
            "nombre de base de datos inválido: '$name' (solo letras, números, '.', '_' y '-', máx. 64)"
        )
        return if (name.contains('.')) name else "$name.db"
    }
}
