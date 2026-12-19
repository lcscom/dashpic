plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "app.withpic.dashpic"
    compileSdk = 35
    defaultConfig {
        applicationId = "app.withpic.dashpic"
        minSdk = 29          // WifiNetworkSpecifier(카메라 Wi-Fi 로컬 연결) 최소 API
        targetSdk = 35
        versionCode = (System.getenv("VERSION_CODE") ?: "27").toInt()   // CI가 빌드 번호로 채움
        versionName = "0.22.0"
        // 사람 감지 라이브러리(MediaPipe)가 ABI마다 10~20MB → 실제 폰(64비트 ARM)용만 넣는다
        // 에뮬레이터 전 구간 테스트(5차 7)는 -PdashpicAbis=x86_64 로 x86_64만 넣어 빌드
        ndk { abiFilters += ((project.findProperty("dashpicAbis") as String?) ?: "arm64-v8a").split(",") }
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    // 고정 서명 키: CI가 GitHub 비밀값(DASHPIC_KEYSTORE_B64/PASS)을 파일로 풀어 경로를 넘긴다.
    // 같은 키로 서명해야 새 버전을 덮어 설치(자동 업데이트)할 수 있다. 없으면 기본 디버그 키.
    val ks = System.getenv("DASHPIC_KEYSTORE")?.let { file(it) }?.takeIf { it.exists() }
    signingConfigs {
        if (ks != null) create("dashpic") {
            storeFile = ks
            storePassword = System.getenv("DASHPIC_KEYSTORE_PASS")
            keyAlias = "dashpic"
            keyPassword = System.getenv("DASHPIC_KEYSTORE_PASS")
        }
    }
    buildTypes {
        debug { if (ks != null) signingConfig = signingConfigs.getByName("dashpic") }
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName(if (ks != null) "dashpic" else "debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures { compose = true; buildConfig = true }
    testOptions { unitTests.isReturnDefaultValues = true }
    // 사람 감지 모델(assets/efficientdet_lite0.tflite)을 압축하지 않아야 MediaPipe가 바로 매핑해 읽는다
    androidResources { noCompress += "tflite" }
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2024.12.01")
    implementation(composeBom)
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-core")
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")   // 미리보기: 앱 복귀 시 다시 연결
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("androidx.media3:media3-exoplayer:1.5.1")
    implementation("androidx.media3:media3-exoplayer-rtsp:1.5.1")
    implementation("androidx.media3:media3-ui:1.5.1")
    implementation("androidx.media3:media3-datasource-okhttp:1.5.1")
    implementation("androidx.media3:media3-transformer:1.5.1")   // 4차 2: 충격 클립 720p 경량본(하드웨어 인코더)
    implementation("androidx.media3:media3-effect:1.5.1")
    implementation("com.google.android.gms:play-services-location:21.3.0")
    implementation("com.google.mediapipe:tasks-vision:0.10.14")   // 사람 감지(EfficientDet-Lite0, 폰 안에서)
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("androidx.test:core-ktx:1.6.1")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
}
