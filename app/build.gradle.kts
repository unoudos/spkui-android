plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "dev.spork.spkui"
    compileSdk = 35

    defaultConfig {
        applicationId = "dev.spork.spkui"
        minSdk = 26
        targetSdk = 35
        versionCode = 2
        versionName = "0.3.2-beta.1"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("org.nanohttpd:nanohttpd:2.3.1")   // servidor local (equivale a start_asset_server de spkui)
    implementation("com.github.mik3y:usb-serial-for-android:3.8.1")   // serial(): USB-serie (CDC-ACM, CH340, CP210x, FTDI)
    implementation("com.squareup.okhttp3:okhttp:4.12.0") // fetch nativo sin CORS y /proxy
}
