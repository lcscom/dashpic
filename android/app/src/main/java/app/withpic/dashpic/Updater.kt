package app.withpic.dashpic

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * 앱 자동 업데이트(다른 withpic 프로젝트와 같은 방식):
 *  GitHub Actions 빌드 → 서버 에이전트가 최신 APK를 받아 /app 에 둠 → 앱이 /api/app/latest 로 확인
 *  → 새 버전이면 홈에 안내 + 알림 → 사용자가 누르면 받아서 설치 화면을 연다(안드로이드는 설치 확인을 사용자에게 받는다).
 */
object Updater {
    private val http = OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(120, TimeUnit.SECONDS).build()

    suspend fun check(prefs: Prefs): AppUpdate? = withContext(Dispatchers.IO) {
        val base = prefs.serverUrl.trimEnd('/')
        if (!base.startsWith("https://") && !base.startsWith("http://")) return@withContext null
        val o = runCatching {
            http.newCall(Request.Builder().url("$base/api/app/latest").build()).execute().use { r ->
                if (r.isSuccessful) JSONObject(r.body!!.string()) else null
            }
        }.getOrNull() ?: return@withContext null
        val code = o.optInt("versionCode", 0)
        val u = if (code > BuildInfo.CODE) AppUpdate(o.optString("versionName"), code, base + o.optString("url", "/app/dashpic.apk"), o.optLong("size")) else null
        Bus.set { it.copy(update = u) }
        u
    }

    suspend fun install(ctx: Context, u: AppUpdate) {
        if (Build.VERSION.SDK_INT >= 26 && !ctx.packageManager.canRequestPackageInstalls()) {
            Bus.set { it.copy(toast = "대시픽의 '앱 설치 허용'을 켠 뒤 다시 누르세요") }
            ctx.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${ctx.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            return
        }
        val dir = File(ctx.cacheDir, "updates").apply { mkdirs(); listFiles()?.forEach { it.delete() } }
        val f = File(dir, "dashpic-${u.versionCode}.apk")
        val ok = withContext(Dispatchers.IO) {
            runCatching {
                http.newCall(Request.Builder().url(u.url).build()).execute().use { r ->
                    if (!r.isSuccessful) error("HTTP ${r.code}")
                    val body = r.body!!
                    val total = body.contentLength().takeIf { it > 0 } ?: u.size
                    body.byteStream().use { inp ->
                        f.outputStream().use { out ->
                            val buf = ByteArray(64 * 1024); var got = 0L; var lastPct = -1
                            while (true) {
                                val n = inp.read(buf); if (n < 0) break
                                out.write(buf, 0, n); got += n
                                val pct = if (total > 0) (got * 100 / total).toInt() else -1
                                if (pct != lastPct) { lastPct = pct; Bus.set { it.copy(updating = "받는 중 ${if (pct >= 0) "$pct%" else ""}") } }
                            }
                        }
                    }
                }
                true
            }.getOrElse { Bus.set { s -> s.copy(updating = null, toast = "업데이트 받기 실패: ${it.message}") }; false }
        }
        if (!ok) return
        Bus.set { it.copy(updating = null) }
        val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.files", f)
        ctx.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK))
    }
}
