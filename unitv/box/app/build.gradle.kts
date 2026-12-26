plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Release builds are signed with the keystore named by these variables (the
// GitHub workflow fills them from repository secrets). Without them the APK
// is signed with the machine's debug key, which works but means the next
// install with a different key needs an uninstall first.
val keystorePath: String? = System.getenv("UNITV_KEYSTORE")

// A password pasted into a secret often carries a trailing newline.
fun secret(name: String): String? = System.getenv(name)?.trim()?.takeIf { it.isNotEmpty() }

android {
    namespace = "io.github.marianovale.unitv"
    compileSdk = 35

    defaultConfig {
        applicationId = "io.github.marianovale.unitv"
        // The UniTV V10 runs Android 10.
        minSdk = 29
        targetSdk = 35
        // CI numbers each build, so the in-app updater can tell which is newer.
        // Local builds fall back to the last hand-set number.
        val build = System.getenv("UNITV_BUILD")?.toIntOrNull()
        versionCode = if (build != null) 100 + build else 8
        versionName = providers.gradleProperty("unitvVersion").get() + (build?.let { " ($it)" } ?: "")
    }

    signingConfigs {
        create("release") {
            if (keystorePath != null) {
                storeFile = file(keystorePath)
                storePassword = secret("UNITV_KEYSTORE_PASSWORD")
                keyAlias = secret("UNITV_KEY_ALIAS") ?: "unitv"
                keyPassword = secret("UNITV_KEY_PASSWORD") ?: secret("UNITV_KEYSTORE_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName(if (keystorePath != null) "release" else "debug")
        }
    }

    // One copy of the phone page, shared with the Node server.
    sourceSets["main"].assets.srcDir("../../remote/public")

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        // Sideloaded on one box; Play Store checks do not apply.
        disable += setOf("ExpiredTargetSdkVersion", "OldTargetApi")
    }
}

kotlin {
    jvmToolchain(17)
}

dependencies {
    implementation("dev.mobile:dadb:2.0.0")
    implementation("com.google.zxing:core:3.5.3")
    implementation("org.jsoup:jsoup:1.24.1")

    testImplementation("org.jetbrains.kotlin:kotlin-test-junit")
    // Android's org.json is a stub in local unit tests.
    testImplementation("org.json:json:20250517")
}
