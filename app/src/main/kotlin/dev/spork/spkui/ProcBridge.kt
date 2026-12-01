package dev.spork.spkui

import dalvik.system.DexClassLoader
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.io.PrintStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import java.util.concurrent.atomic.AtomicLong

/**
 * proc("assets/calc") en Android (equivale a proc.rs de spkui de escritorio; mismo protocolo de la página):
 *   procOpen { path } -> id      procSend { id, line } -> true      procClose { id } -> true
 *   Empuja a la página: { __spkui_proc: id, k: "out" | "err", line }  y al terminar  { __spkui_proc: id, k: "exit", code }.
 *
 * Android no puede ejecutar binarios sueltos de una app (ni hay .exe ni Python), así que el "proceso" es un módulo Kotlin
 * precompilado (.dex o .jar de dex) cuya función main() se ejecuta DENTRO de esta app, en su propio hilo, con System.in/out/err
 * conectados a la página. Es el mismo programa de consola que en el PC (un .spk con #@kt: readLine()/println), sin cambios.
 *
 * Límites (conscientes):
 *  · System.in/out/err son globales de la JVM: solo corre un módulo a la vez; el siguiente espera su turno.
 *  · close() cierra su stdin (el programa recibe EOF) e interrumpe el hilo; un bucle sin E/S no se puede matar en Android.
 *  · Solo ficheros de la carpeta de la app. Entrada: <Nombre>Kt (lo que genera #@dex/#@kt para nombre.spk), MainKt, o `ruta#paquete.ClaseKt`.
 */
class ProcBridge(private val host: SpkuiHost, private val appDir: File, private val codeDir: File) {

    private class Run(val id: Long) {
        val input = QueueInputStream()
        @Volatile var thread: Thread? = null
    }

    private val runs = ConcurrentHashMap<Long, Run>()
    private val next = AtomicLong(1)

    fun open(spec: String): Any {
        if (spec.isBlank()) throw IOException("proc: falta la ruta")
        val path = spec.substringBefore('#')
        val base = appDir.canonicalFile
        val cands = if (File(path).extension.isEmpty()) listOf("$path.dex", "$path.jar") else listOf(path)
        val file = cands.map { File(base, it).canonicalFile }.firstOrNull { it.isFile }
            ?: throw IOException("proc: no existe $path")
        if (!file.path.startsWith(base.path + File.separator)) throw IOException("proc: solo ficheros dentro de la carpeta de la app: $path")

        // Android 14+ exige que el código cargado sea de solo lectura; además se copia a la caché de código de la app.
        codeDir.mkdirs()
        val local = File(codeDir, "proc_${next.get()}_${file.name}")
        file.copyTo(local, overwrite = true)
        local.setReadOnly()
        val cl = DexClassLoader(local.path, null, null, ProcBridge::class.java.classLoader)
        // clase de entrada: la indicada tras '#', o la que genera #@dex/#@kt para <nombre>.spk (Nombre + "Kt"), o MainKt
        val stem = file.nameWithoutExtension
        val derived = (stem.replaceFirstChar { it.uppercase() }).replace(Regex("[^A-Za-z0-9_]"), "_") + "Kt"
        val entries = if (spec.contains('#')) listOf(spec.substringAfter('#')) else listOf(derived, "MainKt")
        val mainM = entries.firstNotNullOfOrNull { e ->
            try { cl.loadClass(e).getMethod("main", Array<String>::class.java) } catch (_: Exception) { null }
        } ?: throw IOException("proc: no se encontró ${entries.first()}.main(args) en ${file.name}")

        val run = Run(next.getAndIncrement())
        runs[run.id] = run
        val t = Thread({
            var code = 0
            GLOBAL.lock()   // un módulo a la vez (System.in/out son globales)
            val oi = System.`in`; val oo = System.out; val oe = System.err
            try {
                System.setIn(run.input)
                System.setOut(PrintStream(LineOut(run.id, "out"), true, "UTF-8"))
                System.setErr(PrintStream(LineOut(run.id, "err"), true, "UTF-8"))
                mainM.invoke(null, arrayOf<String>())
            } catch (e: java.lang.reflect.InvocationTargetException) {
                val te = e.targetException ?: e
                if (te.javaClass.simpleName == "SporkExit") {   // exit()/exitp() del programa (ver #@dex): fin normal con ese código
                    code = try { te.javaClass.getMethod("getCode").invoke(te) as Int } catch (_: Throwable) { 0 }
                } else { code = 1; push(run.id, "err", te.toString()) }
            } catch (e: Throwable) {
                code = 1; push(run.id, "err", e.toString())
            } finally {
                System.out.flush(); System.err.flush()
                System.setIn(oi); System.setOut(oo); System.setErr(oe)
                GLOBAL.unlock()
                runs.remove(run.id)
                host.evalJs("window.postMessage({__spkui_proc:${run.id},k:\"exit\",code:$code},'*')")
            }
        }, "spork-proc-${run.id}")
        t.isDaemon = true
        run.thread = t
        t.start()
        return run.id
    }

    fun send(id: Long, line: String): Boolean {
        val r = runs[id] ?: return false
        r.input.feed((if (line.endsWith("\n")) line else line + "\n").toByteArray(Charsets.UTF_8))
        return true
    }

    fun close(id: Long): Boolean {
        val r = runs[id] ?: return true
        r.input.eof()
        r.thread?.interrupt()
        return true
    }

    fun closeAll() { runs.keys.toList().forEach { close(it) } }

    private fun push(id: Long, k: String, line: String) =
        host.evalJs("window.postMessage({__spkui_proc:$id,k:\"$k\",line:${JSONObject.quote(line)}},'*')")

    /** Parte lo que escribe el programa en líneas y las manda a la página. */
    private inner class LineOut(val id: Long, val k: String) : OutputStream() {
        private val buf = ByteArrayOutputStream()
        @Synchronized override fun write(b: Int) {
            if (b == '\n'.code) flushLine() else buf.write(b)
        }
        @Synchronized override fun write(b: ByteArray, off: Int, len: Int) { for (i in off until off + len) write(b[i].toInt()) }
        private fun flushLine() {
            var s = buf.toString("UTF-8"); buf.reset()
            if (s.endsWith("\r")) s = s.dropLast(1)
            push(id, k, s)
        }
        @Synchronized override fun flush() { /* una línea solo sale al llegar el \n (igual que en el PC) */ }
        @Synchronized override fun close() { if (buf.size() > 0) flushLine() }
    }

    /** stdin del programa: bloquea hasta que la página manda una línea; eof() = fin de entrada. */
    private class QueueInputStream : InputStream() {
        private val q = LinkedBlockingQueue<ByteArray>()
        private var cur: ByteArray = ByteArray(0); private var pos = 0
        @Volatile private var done = false
        fun feed(b: ByteArray) { if (!done) q.put(b) }
        fun eof() { done = true; q.put(ByteArray(0)) }
        override fun read(): Int {
            while (pos >= cur.size) {
                if (done && q.isEmpty()) return -1
                val nx = try { q.poll(200, TimeUnit.MILLISECONDS) } catch (e: InterruptedException) { return -1 }
                if (nx == null) continue
                cur = nx
                pos = 0
                if (cur.isEmpty() && done) return -1
            }
            return cur[pos++].toInt() and 0xFF
        }
        override fun available(): Int = (cur.size - pos).coerceAtLeast(0)
    }

    companion object { private val GLOBAL = ReentrantLock() }
}
