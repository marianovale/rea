package io.github.marianovale.unitv.injector

import android.content.Context
import android.content.ContextWrapper
import android.content.pm.ApplicationInfo
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbDeviceConnection
import android.hardware.usb.UsbEndpoint
import android.hardware.usb.UsbInterface
import android.hardware.usb.UsbManager
import android.hardware.usb.UsbRequest
import android.os.IBinder
import java.io.IOException
import java.nio.ByteBuffer
import java.util.concurrent.TimeoutException
import kotlin.concurrent.thread

// Makes Xbox One and Series pads work on the USB port. The driver in the
// UniTV V10 takes them, so Android lists them, but does not get a Series X pad to
// start, and no button ever arrives. So this takes the pad from that driver,
// reads it, and shows its buttons to Android through a VirtualPad.
//
// It runs in the Injector because both ends need adb's `shell` user, and
// because that way what the pad says goes through no other process.
class Gamepads {
    // The pads on the USB port, by the name of their connection, which is a new
    // one each time a pad is plugged in.
    private val pads = LinkedHashMap<String, ConnectedPad>()
    private var problem = ""

    fun start() {
        thread(name = "gamepads", isDaemon = true) {
            while (true) {
                try {
                    watch(usbManager())
                } catch (error: Throwable) {
                    synchronized(this) { problem = Injector.describe(error) }
                }
                Thread.sleep(SCAN_MS)
            }
        }
    }

    fun describe(): String = synchronized(this) {
        (pads.values.map { it.describe() } + problem).filter { it.isNotEmpty() }.joinToString("; ").ifEmpty { "nenhum no USB" }
    }

    private fun watch(usb: UsbManager): Nothing {
        while (true) {
            val found = usb.deviceList.values.filter { padInterface(it) != null }
            synchronized(this) {
                problem = ""
                pads.keys.retainAll(found.mapTo(HashSet()) { it.deviceName })
                for (device in found) pads.getOrPut(device.deviceName) { ConnectedPad(usb, device).apply { start() } }
            }
            Thread.sleep(SCAN_MS)
        }
    }

    private companion object {
        const val SCAN_MS = 2_000L
    }
}

private class ConnectedPad(private val usb: UsbManager, private val device: UsbDevice) {
    @Volatile private var pad: XboxPad? = null
    @Volatile private var serving = false
    @Volatile private var problem = ""

    fun start() {
        thread(name = "gamepad", isDaemon = true) {
            // A pad that keeps failing is left to the box's own driver.
            repeat(ATTEMPTS) {
                try {
                    serve()
                } catch (error: Throwable) {
                    problem = Injector.describe(error)
                }
                serving = false
                Thread.sleep(RETRY_MS)
            }
        }
    }

    fun describe(): String {
        val pad = pad
        return listOf(
            "%04x:%04x".format(device.vendorId, device.productId),
            when {
                !serving -> "parado"
                pad == null || pad.inputs == 0 -> "ligado, sem botões ainda"
                else -> "pronto, ${pad.inputs} leituras"
            },
            problem,
            pad?.messages?.ifEmpty { "não respondeu" }.orEmpty(),
        ).filter { it.isNotEmpty() }.joinToString(" | ")
    }

    private fun serve() {
        // Hidden, and allowed to `shell`: an app would have to ask on the TV.
        UsbManager::class.java.getMethod("grantPermission", UsbDevice::class.java).invoke(usb, device)
        val connection = usb.openDevice(device) ?: throw IOException("o Android não abriu a porta USB")
        try {
            val buttons = padInterface(device)!!
            if (!connection.claimInterface(buttons, true)) throw IOException("o box não soltou o controle")
            try {
                UsbPadPort(connection, buttons, ::isPluggedIn).use { port ->
                    val started = XboxPad(port, device.productId).also { it.start() }
                    pad = started
                    VirtualPad().use { virtual ->
                        serving = true
                        while (true) started.next()?.let(virtual::send)
                    }
                }
            } finally {
                // Also gives the pad back to the box's driver.
                connection.releaseInterface(buttons)
            }
        } finally {
            connection.close()
        }
    }

    private fun isPluggedIn() = device.deviceName in usb.deviceList

    private companion object {
        const val ATTEMPTS = 3
        const val RETRY_MS = 1_000L
    }
}

// Reads through a request that is always waiting. bulkTransfer would be simpler,
// but while it waits the whole process cannot free memory, and a key press from
// the phone could have to wait with it.
private class UsbPadPort(
    private val connection: UsbDeviceConnection,
    buttons: UsbInterface,
    private val isPluggedIn: () -> Boolean,
) : PadPort, AutoCloseable {
    private val output = buttons.endpoint(UsbConstants.USB_DIR_OUT)
    private val request = UsbRequest()
    private val buffer = ByteBuffer.allocateDirect(64)
    private var isWaiting = false
    private var failures = 0

    init {
        if (!request.initialize(connection, buttons.endpoint(UsbConstants.USB_DIR_IN))) throw IOException("a porta USB não abriu")
    }

    override fun write(message: ByteArray) {
        val sent = connection.bulkTransfer(output, message, message.size, WRITE_MS)
        if (sent != message.size) throw IOException("o controle não aceitou o comando ${message[0]}")
    }

    override fun read(): ByteArray? {
        if (!isWaiting) {
            buffer.clear()
            if (!request.queue(buffer)) throw IOException(UNPLUGGED)
            isWaiting = true
        }
        try {
            connection.requestWait(READ_MS) ?: throw IOException(UNPLUGGED)
        } catch (_: TimeoutException) {
            // Android 10 may also say this of a pad that was unplugged.
            if (!isPluggedIn()) throw IOException(UNPLUGGED)
            return null
        }
        isWaiting = false
        buffer.flip()
        // A transfer that failed is reported as an empty one.
        failures = if (buffer.hasRemaining()) 0 else failures + 1
        if (failures == MAX_FAILURES) throw IOException("a leitura do controle falhou")
        return ByteArray(buffer.remaining()).also { buffer.get(it) }
    }

    override fun close() {
        request.cancel()
        request.close()
    }

    private companion object {
        const val WRITE_MS = 1_000
        const val READ_MS = 2_000L
        const val MAX_FAILURES = 20
        const val UNPLUGGED = "o controle foi desligado"
    }
}

// The part of an Xbox One or Series pad that has the buttons; the others are for
// sound. Null for any other device.
private fun padInterface(device: UsbDevice): UsbInterface? = (0 until device.interfaceCount).map(device::getInterface)
    .firstOrNull {
        it.id == 0 && it.interfaceClass == UsbConstants.USB_CLASS_VENDOR_SPEC &&
            it.interfaceSubclass == 71 && it.interfaceProtocol == 208 && it.endpointCount == 2
    }

private fun UsbInterface.endpoint(direction: Int): UsbEndpoint = (0 until endpointCount).map(::getEndpoint)
    .firstOrNull { it.direction == direction } ?: throw IOException("o controle não tem a porta esperada")

// Android's USB service, for a program that is not an app and so has no context.
private fun usbManager(): UsbManager {
    val binder = Class.forName("android.os.ServiceManager").getMethod("getService", String::class.java)
        .invoke(null, Context.USB_SERVICE) ?: throw IOException("este Android não tem USB")
    val service = Class.forName("android.hardware.usb.IUsbManager\$Stub").getMethod("asInterface", IBinder::class.java)
        .invoke(null, binder)
    return UsbManager::class.java
        .getConstructor(Context::class.java, Class.forName("android.hardware.usb.IUsbManager"))
        .newInstance(ShellContext, service)
}

private object ShellContext : ContextWrapper(null) {
    private val info = ApplicationInfo().apply { targetSdkVersion = 29 }

    override fun getPackageName() = "com.android.shell"

    override fun getApplicationContext(): Context = this

    override fun getApplicationInfo() = info
}
