package io.github.marianovale.unitv.box

import android.bluetooth.BluetoothAdapter
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.usb.UsbManager
import android.view.InputDevice

// What the box sees of a game controller, for "Diagnóstico": one that Android can
// use, then whether it at least shows up on USB (so the cable is fine and only
// the driver is missing), then whether it could connect over Bluetooth instead.
object GamepadReport {
    fun describe(context: Context): String = listOf(
        "Controle de jogo: " + gamepads().ifEmpty { "nenhum reconhecido" },
        "USB: " + usbDevices(context),
        "Bluetooth: " + if (BluetoothAdapter.getDefaultAdapter() != null) "tem" else "não tem",
    ).joinToString("\n")

    private fun gamepads(): String = InputDevice.getDeviceIds().toList()
        .mapNotNull(InputDevice::getDevice)
        .filter { it.supportsSource(InputDevice.SOURCE_GAMEPAD) || it.supportsSource(InputDevice.SOURCE_JOYSTICK) }
        .joinToString { "${it.name} (${id(it.vendorId, it.productId)})" }

    private fun usbDevices(context: Context): String {
        if (!context.packageManager.hasSystemFeature(PackageManager.FEATURE_USB_HOST)) {
            return "este Android não deixa os apps verem"
        }
        return context.getSystemService(UsbManager::class.java).deviceList.values
            .joinToString { "${it.productName ?: "sem nome"} (${id(it.vendorId, it.productId)})" }
            .ifEmpty { "nada ligado" }
    }

    private fun id(vendor: Int, product: Int) = "%04x:%04x".format(vendor, product)
}
