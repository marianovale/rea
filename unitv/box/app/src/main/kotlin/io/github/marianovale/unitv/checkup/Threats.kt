package io.github.marianovale.unitv.checkup

// Malware found on TV boxes, as published by those who analysed it. A file at
// one of these paths is the malware's own. A package name proves less, since
// anyone can use any name; the SHA-1 of its APK, where published, does prove it.
class Threat(
    val name: String,
    val source: String,
    val files: List<String> = emptyList(),
    val packages: List<String> = emptyList(),
    val sha1: Set<String> = emptySet(),
)

val THREATS = listOf(
    Threat(
        name = "Vo1d",
        source = "Doctor Web",
        // https://github.com/DoctorWebLtd/malware-iocs/tree/master/Android.Vo1d
        files = listOf(
            "/system/xbin/vo1d",
            "/system/xbin/wd",
            "/system/bin/debuggerd_real",
            "/data/google/daemon",
        ),
        packages = listOf("com.google.android.services"),
    ),
    Threat(
        name = "Pandora",
        source = "Doctor Web",
        // https://github.com/DoctorWebLtd/malware-iocs/tree/master/Android.Pandora
        files = listOf("/system/bin/pandoraspear", "/system/bin/pandoraspearrk"),
        packages = listOf(
            "com.android.msandroid",
            "com.global.latinotvod",
            "com.global.unitviptv",
            "com.spanish.latinomobile",
            "com.world.youcinetv",
        ),
        sha1 = setOf(
            "38505df840791e49797cb16e895fecc400e9e57f",
            "533770922093f567ba6f976308c847cc313786a6",
            "59c9f06b3ff2abceb7116ffc9f4566d2466ae4c4",
            "79759135952f88403fe38f242fea42c191412484",
            "864b477f97ce8640c8fbf60d73fbc5552883b20f",
            "952d9d39bccd3c0de975aca2d2ec577f8dac9934",
            "9c3b326f38118dd6bcde52c78b39e7665bf56f22",
            "a4d2b8bf7f166e99aa0db4336939cbbb8938603a",
            "adaa93cf60ba47bb48892d7067156a1d4d03ed52",
            "bdeee172f31cd4500bc10de3673bd48c65fd7e89",
            "c9a681d3406301ed24f3d27f480cc213862c2bc4",
            "e4b4cc3bc9c7d8da00010dba040b7d500e4afce8",
            "e7f67afe8ed036cb583c4a13319001e27179ce3b",
        ),
    ),
    Threat(
        name = "CoreJava",
        source = "DesktopECHO e Malwarebytes",
        // https://github.com/DesktopECHO/T95-H616-Malware
        files = listOf("/data/system/Corejava", "/data/system/shared_prefs/open_preference.xml"),
        packages = listOf("com.adups.fota", "com.swe.dgbluancher"),
    ),
    Threat(
        name = "x.cpe",
        source = "Google e Malwarebytes",
        // https://www.malwarebytes.com/blog/mobile/2026/11/a-hidden-backdoor-put-1-3-million-tv-boxes-to-work-for-criminals
        packages = listOf("com.oemservice", "x.cpe"),
    ),
)
