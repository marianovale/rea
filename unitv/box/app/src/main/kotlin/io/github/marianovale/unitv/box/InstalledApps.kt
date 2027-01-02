package io.github.marianovale.unitv.box

import android.Manifest
import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Process
import io.github.marianovale.unitv.checkup.InstalledApp
import io.github.marianovale.unitv.checkup.Power
import java.io.File
import java.security.DigestInputStream
import java.security.MessageDigest

// The apps on the box, as Android knows them.
fun installedApps(context: Context): List<InstalledApp> {
    val packages = context.packageManager
    return packages.getInstalledPackages(PackageManager.GET_PERMISSIONS).mapNotNull { info ->
        val app = info.applicationInfo ?: return@mapNotNull null
        InstalledApp(
            packageName = info.packageName,
            uid = app.uid,
            factory = app.flags and ApplicationInfo.FLAG_SYSTEM != 0,
            enabled = app.enabled,
            apk = app.sourceDir.orEmpty(),
            powers = buildSet {
                if (info.has(Manifest.permission.INTERNET)) add(Power.INTERNET)
                if (info.has(Manifest.permission.RECEIVE_BOOT_COMPLETED)) add(Power.STARTS)
                if (info.has(Manifest.permission.INSTALL_PACKAGES)) add(Power.INSTALLS)
                if (app.uid == Process.SYSTEM_UID) add(Power.SYSTEM)
            },
            label = { app.loadLabel(packages).toString() },
        )
    }
}

private fun PackageInfo.has(permission: String): Boolean {
    val index = requestedPermissions?.indexOf(permission) ?: return false
    return index >= 0 && requestedPermissionsFlags!![index] and PackageInfo.REQUESTED_PERMISSION_GRANTED != 0
}

fun sha1(path: String): String {
    val digest = MessageDigest.getInstance("SHA-1")
    DigestInputStream(File(path).inputStream(), digest).use { input ->
        val buffer = ByteArray(64 * 1024)
        while (input.read(buffer) >= 0) Unit
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
}
