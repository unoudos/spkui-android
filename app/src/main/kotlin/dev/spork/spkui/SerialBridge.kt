package dev.spork.spkui

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothProfile
import android.bluetooth.BluetoothStatusCodes
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothSocket
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.os.Build
import androidx.core.content.ContextCompat
import com.hoho.android.usbserial.driver.UsbSerialPort
import com.hoho.android.usbserial.driver.UsbSerialProber
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.LinkedBlockingDeque
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/**
 * Puerto serie en Android (equivale a serial.rs de escritorio; mismo protocolo de la página):
 *   serialList {} -> [{ port, tipo, desc }]     serialOpen { port, baud } -> id     serialWrite { id, line, nl } -> true     serialClose { id } -> true
 *   Empuja a la página: { __spkui_serial: id, k: "data" | "err", line }  y al cerrarse  { __spkui_serial: id, k: "close" }.
 *
 * Puertos:
 *   "usb:<nombre>"  adaptador USB-serie / Arduino por cable OTG (CDC-ACM, CH340, CP210x, FTDI… vía usb-serial-for-android)
 *   "bt:<MAC>"      módulo Bluetooth clásico SPP (HC-05, HC-06, ESP32 BluetoothSerial…) ya EMPAREJADO en los ajustes de Android
 *   "ble:<MAC>"     módulo Bluetooth LE con UART: Nordic UART (nRF, micro:bit, ESP32 NUS) o tipo HM-10/JDY (servicio FFE0, característica FFE1).
 *                   No hace falta emparejar: serialList { scan: true } busca los que estén cerca (≈3 s) y los añade a la lista. `baud` se ignora.
 */
class SerialBridge(private val ctx: Context, private val host: SpkuiHost) {

    private interface Conn {
        /** lee lo que haya (hasta ~50 ms); 0 si no hay nada; -1 si se cerró */
        fun read(buf: ByteArray): Int
        fun write(b: ByteArray)
        fun close()
    }

    private class Entry(val conn: Conn) { @Volatile var stop = false }

    private val ports = ConcurrentHashMap<Long, Entry>()
    private val next = AtomicLong(1)
    private val SPP: UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB")

    // ── lista ────────────────────────────────────────────────────────────────

    @SuppressLint("MissingPermission")
    fun list(scan: Boolean = false): JSONArray {
        val out = JSONArray()
        val seen = HashSet<String>()
        val um = ctx.getSystemService(Context.USB_SERVICE) as UsbManager
        for (d in um.deviceList.values) {
            val drv = UsbSerialProber.getDefaultProber().probeDevice(d) ?: continue
            out.put(JSONObject().put("port", "usb:${d.deviceName}").put("tipo", "usb")
                .put("desc", (d.productName ?: drv.javaClass.simpleName.removeSuffix("SerialDriver"))))
        }
        val ad = btAdapter()
        if (ad != null && btPermitted()) {
            for (b in ad.bondedDevices) {
                val le = b.type == BluetoothDevice.DEVICE_TYPE_LE   // solo BLE → ble:; clásico y dual → bt: (SPP)
                val port = (if (le) "ble:" else "bt:") + b.address
                seen.add(port)
                out.put(JSONObject().put("port", port).put("tipo", if (le) "ble" else "bluetooth").put("desc", b.name ?: b.address))
            }
        }
        if (scan) bleScan(out, seen)
        return out
    }

    private fun btAdapter(): BluetoothAdapter? = (ctx.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter

    private fun btPermitted(): Boolean {
        if (Build.VERSION.SDK_INT < 31) return true
        return host.requestPermission(android.Manifest.permission.BLUETOOTH_CONNECT)
    }

    private fun blePermitted(scan: Boolean): Boolean {
        if (Build.VERSION.SDK_INT >= 31) {
            if (!host.requestPermission(android.Manifest.permission.BLUETOOTH_CONNECT)) return false
            return !scan || host.requestPermission(android.Manifest.permission.BLUETOOTH_SCAN)
        }
        return !scan || host.requestPermission(android.Manifest.permission.ACCESS_FINE_LOCATION)
    }

    /** Busca ≈3 s dispositivos BLE con nombre y los añade a `out` como ble:<MAC> (bloquea el hilo del IPC, como el diálogo de archivos). */
    @SuppressLint("MissingPermission")
    private fun bleScan(out: JSONArray, seen: MutableSet<String>) {
        val ad = btAdapter() ?: return
        if (!ad.isEnabled || !blePermitted(true)) return
        val sc = ad.bluetoothLeScanner ?: return
        val cb = object : ScanCallback() {
            override fun onScanResult(callbackType: Int, r: ScanResult) {
                val name = r.scanRecord?.deviceName ?: r.device.name ?: return
                val port = "ble:${r.device.address}"
                synchronized(seen) { if (seen.add(port)) out.put(JSONObject().put("port", port).put("tipo", "ble").put("desc", name)) }
            }
        }
        try { sc.startScan(cb); Thread.sleep(3000) } catch (_: Exception) {} finally { try { sc.stopScan(cb) } catch (_: Exception) {} }
    }

    // ── abrir ────────────────────────────────────────────────────────────────

    fun open(port: String, baud: Int): Any {
        if (port.isBlank()) throw IOException("serial: falta el puerto (usb:…, bt:… o ble:…; mira serial_ports())")
        val conn: Conn = when {
            port.startsWith("usb:") -> openUsb(port.removePrefix("usb:"), baud)
            port.startsWith("bt:") -> openBt(port.removePrefix("bt:"))
            port.startsWith("ble:") -> openBle(port.removePrefix("ble:"))
            else -> throw IOException("serial: puerto no válido «$port»: usa usb:…, bt:… o ble:… (mira serial_ports())")
        }
        val id = next.getAndIncrement()
        val e = Entry(conn)
        ports[id] = e
        Thread({ pump(id, e) }, "spkui-serial-$id").apply { isDaemon = true; start() }
        return id
    }

    private fun openUsb(name: String, baud: Int): Conn {
        val um = ctx.getSystemService(Context.USB_SERVICE) as UsbManager
        val dev: UsbDevice = um.deviceList.values.firstOrNull { it.deviceName == name } ?: throw IOException("serial: no está conectado $name")
        val drv = UsbSerialProber.getDefaultProber().probeDevice(dev) ?: throw IOException("serial: dispositivo USB sin driver serie conocido")
        if (!um.hasPermission(dev)) {
            val fut = CompletableFuture<Boolean>()
            val action = "dev.spork.spkui.USB_PERMISSION"
            val rx = object : BroadcastReceiver() {
                override fun onReceive(c: Context?, i: Intent?) { fut.complete(i?.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false) == true) }
            }
            ContextCompat.registerReceiver(ctx, rx, IntentFilter(action), ContextCompat.RECEIVER_NOT_EXPORTED)
            try {
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
                um.requestPermission(dev, PendingIntent.getBroadcast(ctx, 0, Intent(action).setPackage(ctx.packageName), flags))
                val granted = try { fut.get(30, TimeUnit.SECONDS) } catch (_: Exception) { false }
                if (!granted) throw IOException("serial: Android no dio permiso al dispositivo USB")
            } finally { try { ctx.unregisterReceiver(rx) } catch (_: Exception) {} }
        }
        val con = um.openDevice(dev) ?: throw IOException("serial: no se pudo abrir el dispositivo USB")
        val p: UsbSerialPort = drv.ports[0]
        p.open(con)
        p.setParameters(baud, 8, UsbSerialPort.STOPBITS_1, UsbSerialPort.PARITY_NONE)
        // Arduino/ESP32 con USB nativo (CDC-ACM) no envían nada hasta que el host sube DTR; algunos drivers no lo soportan → se ignora
        try { p.setDTR(true); p.setRTS(true) } catch (_: Exception) {}
        return object : Conn {
            override fun read(buf: ByteArray): Int = try { p.read(buf, 50) } catch (e: IOException) { -1 }
            override fun write(b: ByteArray) { p.write(b, 2000) }
            override fun close() { try { p.close() } catch (_: Exception) {} }
        }
    }

    @SuppressLint("MissingPermission")
    private fun openBt(mac: String): Conn {
        val ad = btAdapter() ?: throw IOException("serial: este teléfono no tiene Bluetooth")
        if (!btPermitted()) throw IOException("serial: Android pide permiso de Bluetooth: acéptalo y vuelve a intentarlo")
        if (!ad.isEnabled) throw IOException("serial: el Bluetooth está apagado")
        val dev: BluetoothDevice = ad.bondedDevices.firstOrNull { it.address.equals(mac, true) }
            ?: throw IOException("serial: $mac no está emparejado: empareja el módulo en los ajustes de Bluetooth de Android")
        ad.cancelDiscovery()
        val sock: BluetoothSocket = dev.createRfcommSocketToServiceRecord(SPP)
        try { sock.connect() } catch (e: IOException) { try { sock.close() } catch (_: Exception) {}; throw IOException("serial: no se pudo conectar con ${dev.name ?: mac}: ${e.message}") }
        val ins = sock.inputStream; val outs = sock.outputStream
        return object : Conn {
            override fun read(buf: ByteArray): Int = try {
                if (ins.available() > 0) ins.read(buf) else { Thread.sleep(20); 0 }
            } catch (e: IOException) { -1 }
            override fun write(b: ByteArray) { outs.write(b); outs.flush() }
            override fun close() { try { sock.close() } catch (_: Exception) {} }
        }
    }

    // ── Bluetooth LE: UART por GATT ───────────────────────────────────────────

    private val NUS_SVC: UUID = UUID.fromString("6E400001-B5A3-F393-E0A9-E50E24DCCA9E")
    private val NUS_RX: UUID = UUID.fromString("6E400002-B5A3-F393-E0A9-E50E24DCCA9E")   // teléfono → módulo
    private val NUS_TX: UUID = UUID.fromString("6E400003-B5A3-F393-E0A9-E50E24DCCA9E")   // módulo → teléfono (notify)
    private val HM10_SVC: UUID = UUID.fromString("0000FFE0-0000-1000-8000-00805F9B34FB")
    private val HM10_CHR: UUID = UUID.fromString("0000FFE1-0000-1000-8000-00805F9B34FB")  // lectura y escritura en la misma
    private val CCCD: UUID = UUID.fromString("00002902-0000-1000-8000-00805F9B34FB")

    private class BleState {
        @Volatile var gatt: BluetoothGatt? = null
        @Volatile var write: BluetoothGattCharacteristic? = null
        @Volatile var writeType: Int = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
        @Volatile var chunk: Int = 20            // MTU 23 − 3; sube si el módulo acepta un MTU mayor
        val alive = AtomicBoolean(true)
    }

    /** (característica de la que llegan los datos, característica en la que se escribe) o null si no hay UART conocido. */
    private fun pickUart(g: BluetoothGatt): Pair<BluetoothGattCharacteristic, BluetoothGattCharacteristic>? {
        g.getService(NUS_SVC)?.let { s ->
            val n = s.getCharacteristic(NUS_TX); val w = s.getCharacteristic(NUS_RX)
            if (n != null && w != null) return n to w
        }
        g.getService(HM10_SVC)?.getCharacteristic(HM10_CHR)?.let { return it to it }
        return null
    }

    @SuppressLint("MissingPermission")
    private fun openBle(mac: String): Conn {
        val ad = btAdapter() ?: throw IOException("serial: este teléfono no tiene Bluetooth")
        if (!blePermitted(false)) throw IOException("serial: falta el permiso de Bluetooth")
        if (!ad.isEnabled) throw IOException("serial: el Bluetooth está apagado")
        val dev: BluetoothDevice = try { ad.getRemoteDevice(mac.uppercase()) }
            catch (_: IllegalArgumentException) { throw IOException("serial: dirección Bluetooth no válida «$mac»") }

        val st = BleState()
        val rx = LinkedBlockingDeque<ByteArray>()
        val ready = CompletableFuture<Unit>()
        val wrote = Semaphore(0)

        val cb = object : BluetoothGattCallback() {
            override fun onConnectionStateChange(g: BluetoothGatt, status: Int, newState: Int) {
                if (newState == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS) {
                    if (!g.discoverServices()) ready.completeExceptionally(IOException("serial: no se pudo explorar el dispositivo BLE"))
                } else {
                    st.alive.set(false)
                    ready.completeExceptionally(IOException("serial: BLE desconectado (código $status)"))
                    wrote.release()
                }
            }

            override fun onServicesDiscovered(g: BluetoothGatt, status: Int) {
                val uart = if (status == BluetoothGatt.GATT_SUCCESS) pickUart(g) else null
                if (uart == null) {
                    ready.completeExceptionally(IOException("serial: este dispositivo BLE no tiene un UART conocido (Nordic UART o FFE0/FFE1)"))
                    return
                }
                val (notifyC, writeC) = uart
                st.write = writeC
                st.writeType = if (writeC.properties and BluetoothGattCharacteristic.PROPERTY_WRITE != 0)
                    BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT else BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
                if (!g.setCharacteristicNotification(notifyC, true)) {
                    ready.completeExceptionally(IOException("serial: no se pudieron activar las notificaciones BLE")); return
                }
                val d = notifyC.getDescriptor(CCCD)
                if (d == null) { ready.complete(Unit); return }
                val ind = notifyC.properties and BluetoothGattCharacteristic.PROPERTY_INDICATE != 0 &&
                    notifyC.properties and BluetoothGattCharacteristic.PROPERTY_NOTIFY == 0
                val v = if (ind) BluetoothGattDescriptor.ENABLE_INDICATION_VALUE else BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                val ok = if (Build.VERSION.SDK_INT >= 33) g.writeDescriptor(d, v) == BluetoothStatusCodes.SUCCESS
                else { @Suppress("DEPRECATION") run { d.value = v; g.writeDescriptor(d) } }
                if (!ok) ready.completeExceptionally(IOException("serial: no se pudo activar la recepción BLE"))
            }

            override fun onDescriptorWrite(g: BluetoothGatt, d: BluetoothGattDescriptor, status: Int) {
                if (status == BluetoothGatt.GATT_SUCCESS) ready.complete(Unit)
                else ready.completeExceptionally(IOException("serial: el módulo BLE rechazó las notificaciones (código $status)"))
            }

            override fun onCharacteristicWrite(g: BluetoothGatt, c: BluetoothGattCharacteristic, status: Int) { wrote.release() }

            override fun onMtuChanged(g: BluetoothGatt, mtu: Int, status: Int) {
                if (status == BluetoothGatt.GATT_SUCCESS) st.chunk = (mtu - 3).coerceIn(20, 244)
            }

            // Android 13+ entrega el valor aquí; en versiones anteriores llama a la sobrecarga de abajo
            override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic, value: ByteArray) { rx.add(value) }

            @Deprecated("Android < 13")
            override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic) {
                @Suppress("DEPRECATION") val v = c.value
                if (v != null) rx.add(v.copyOf())
            }
        }

        val g = dev.connectGatt(ctx, false, cb, BluetoothDevice.TRANSPORT_LE)
        st.gatt = g
        try {
            ready.get(12, TimeUnit.SECONDS)
        } catch (e: ExecutionException) {
            try { g.close() } catch (_: Exception) {}
            throw (e.cause as? IOException ?: IOException("serial: ${e.cause?.message}"))
        } catch (_: TimeoutException) {
            try { g.disconnect(); g.close() } catch (_: Exception) {}
            throw IOException("serial: no se pudo conectar con ${dev.name ?: mac} por BLE (¿está encendido y cerca?)")
        }
        try { g.requestMtu(185) } catch (_: Exception) {}

        return object : Conn {
            override fun read(buf: ByteArray): Int {
                val b = rx.poll(50, TimeUnit.MILLISECONDS) ?: return if (st.alive.get()) 0 else -1
                val n = minOf(b.size, buf.size)
                System.arraycopy(b, 0, buf, 0, n)
                if (n < b.size) rx.addFirst(b.copyOfRange(n, b.size))
                return n
            }

            override fun write(b: ByteArray) {
                val w = st.write ?: throw IOException("BLE sin canal de escritura")
                var off = 0
                while (off < b.size) {
                    if (!st.alive.get()) throw IOException("BLE desconectado")
                    val end = minOf(off + st.chunk, b.size)
                    val part = b.copyOfRange(off, end)
                    wrote.drainPermits()
                    val ok = if (Build.VERSION.SDK_INT >= 33) g.writeCharacteristic(w, part, st.writeType) == BluetoothStatusCodes.SUCCESS
                    else { @Suppress("DEPRECATION") run { w.writeType = st.writeType; w.value = part; g.writeCharacteristic(w) } }
                    if (!ok) throw IOException("BLE no aceptó la escritura")
                    if (!wrote.tryAcquire(2, TimeUnit.SECONDS)) throw IOException("BLE no respondió a la escritura")
                    off = end
                }
            }

            override fun close() {
                st.alive.set(false)
                try { g.disconnect() } catch (_: Exception) {}
                try { g.close() } catch (_: Exception) {}
            }
        }
    }

    // ── lectura: una línea por mensaje; una línea sin terminar sale tras 150 ms de silencio (igual que serial.rs) ──

    private fun emit(id: Long, k: String, line: String) {
        host.evalJs("window.postMessage({__spkui_serial:$id,k:\"$k\",line:${JSONObject.quote(line)}},'*')")
    }

    private fun pump(id: Long, e: Entry) {
        val buf = java.io.ByteArrayOutputStream()
        val chunk = ByteArray(1024)
        var last = System.nanoTime()
        try {
            while (!e.stop) {
                val n = e.conn.read(chunk)
                if (n < 0) { if (!e.stop) emit(id, "err", "serial: se cerró la conexión"); break }
                if (n > 0) { buf.write(chunk, 0, n); last = System.nanoTime() }
                var bytes = buf.toByteArray()
                var start = 0
                for (i in bytes.indices) if (bytes[i] == '\n'.code.toByte()) {
                    var end = i; if (end > start && bytes[end - 1] == '\r'.code.toByte()) end--
                    emit(id, "data", String(bytes, start, end - start, Charsets.UTF_8))
                    start = i + 1
                }
                if (start > 0) { buf.reset(); buf.write(bytes, start, bytes.size - start); bytes = buf.toByteArray() }
                if (bytes.isNotEmpty() && (System.nanoTime() - last) > 150_000_000L) {
                    emit(id, "data", String(bytes, Charsets.UTF_8)); buf.reset()
                }
            }
        } finally {
            e.conn.close()
            ports.remove(id)
            host.evalJs("window.postMessage({__spkui_serial:$id,k:\"close\"},'*')")
        }
    }

    // ── escribir / cerrar ────────────────────────────────────────────────────

    fun write(id: Long, line: String, nl: Boolean): Boolean {
        val e = ports[id] ?: return false
        val s = if (nl && !line.endsWith("\n")) line + "\n" else line
        try { e.conn.write(s.toByteArray(Charsets.UTF_8)) } catch (x: IOException) { throw IOException("serial: ${x.message}") }
        return true
    }

    fun close(id: Long): Boolean { ports[id]?.stop = true; return true }

    fun closeAll() { ports.values.forEach { it.stop = true } }
}
