package app.withpic.dashpic

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.SigningInfo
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

    suspend fun check(ctx: Context, prefs: Prefs): AppUpdate? = withContext(Dispatchers.IO) {
        val base = prefs.serverUrl.trimEnd('/')
        if (!base.startsWith("https://") && !base.startsWith("http://")) return@withContext null
        val o = runCatching {
            http.newCall(Request.Builder().url("$base/api/app/latest").build()).execute().use { r ->
                if (r.isSuccessful) JSONObject(r.body!!.string()) else null
            }
        }.getOrNull() ?: return@withContext null
        val code = o.optInt("versionCode", 0)
        val path = o.optString("url", "/app/dashpic.apk").ifBlank { "/app/dashpic.apk" }
        val url = if (path.startsWith("https://") || path.startsWith("http://")) path else base + (if (path.startsWith("/")) path else "/$path")
        // 서버가 알려 준 새 APK의 서명(인증서 sha256)이 지금 앱과 다르면 받기 전에 안다
        val signer = o.optString("signer").lowercase()
        val mine = mySigners(ctx)
        val re = signer.length == 64 && mine.isNotEmpty() && signer !in mine
        val u = if (code > BuildInfo.CODE) AppUpdate(o.optString("versionName"), code, url, o.optLong("size"), re) else null
        Bus.set { it.copy(update = u) }
        u
    }

    /** 받기·설치가 겹치지 않게(버튼 연타·알림에서 다시 누름) */
    private val busy = java.util.concurrent.atomic.AtomicBoolean(false)

    /** 설치된 앱의 서명 인증서 sha256(서버 version.json의 signer와 같은 계산) */
    @Suppress("DEPRECATION")
    private fun mySigners(ctx: Context): Set<String> = runCatching {
        val si = ctx.packageManager.getPackageInfo(ctx.packageName, PackageManager.GET_SIGNING_CERTIFICATES).signingInfo
        (si?.apkContentsSigners ?: emptyArray()).map { s ->
            java.security.MessageDigest.getInstance("SHA-256").digest(s.toByteArray()).joinToString("") { "%02x".format(it) }
        }.toSet()
    }.getOrDefault(emptySet())

    /** 서명이 바뀐 경우: 서버의 설치 안내 화면을 브라우저로 연다(앱을 지운 뒤에도 브라우저에 남아 있어 바로 받을 수 있음) */
    fun openReinstall(ctx: Context, prefs: Prefs) {
        runCatching {
            ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(prefs.serverUrl.trimEnd('/') + "/app?re=1")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }.onFailure { Bus.set { s -> s.copy(toast = "브라우저를 열 수 없습니다: ${it.message}") } }
    }

    suspend fun install(ctx: Context, u: AppUpdate) {
        if (Build.VERSION.SDK_INT >= 26 && !ctx.packageManager.canRequestPackageInstalls()) {
            Bus.set { it.copy(toast = "대시픽의 '앱 설치 허용'을 켠 뒤 다시 누르세요") }
            runCatching {
                ctx.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${ctx.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
            return
        }
        if (!busy.compareAndSet(false, true)) return
        try {
            Bus.set { it.copy(updating = "받는 중") }
            val f = withContext(Dispatchers.IO) {
                runCatching { download(ctx, u) }.getOrElse { Bus.set { s -> s.copy(toast = "업데이트 받기 실패: ${it.message}") }; null }
            }
            Bus.set { it.copy(updating = null) }
            if (f == null) return
            val bad = withContext(Dispatchers.IO) { runCatching { verify(ctx, f, u) }.getOrElse { "APK 확인 실패: ${it.message}" } }
            if (bad != null) {
                f.delete()
                Bus.log("업데이트 중단: $bad")
                Bus.set { it.copy(toast = bad) }
                return
            }
            val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.files", f)
            runCatching {
                ctx.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK))
            }.onFailure { Bus.set { s -> s.copy(toast = "설치 화면을 열 수 없습니다: ${it.message}") } }
        } finally {
            busy.set(false)
        }
    }

    /** .part로 받고 크기가 맞을 때만 이름을 바꾼다(끊긴 다운로드를 설치 화면에 넘기지 않음) */
    private fun download(ctx: Context, u: AppUpdate): File {
        val dir = File(ctx.cacheDir, "updates").apply { mkdirs(); listFiles()?.forEach { it.delete() } }
        val f = File(dir, "dashpic-${u.versionCode}.apk")
        val part = File(dir, f.name + ".part")
        http.newCall(Request.Builder().url(u.url).build()).execute().use { r ->
            if (!r.isSuccessful) error("HTTP ${r.code}")
            val body = r.body ?: error("빈 응답")
            val total = body.contentLength().takeIf { it > 0 } ?: u.size
            var got = 0L
            body.byteStream().use { inp ->
                part.outputStream().use { out ->
                    val buf = ByteArray(64 * 1024); var lastPct = -1
                    while (true) {
                        val n = inp.read(buf); if (n < 0) break
                        out.write(buf, 0, n); got += n
                        val pct = if (total > 0) (got * 100 / total).toInt() else -1
                        if (pct != lastPct) { lastPct = pct; Bus.set { it.copy(updating = "받는 중 ${if (pct >= 0) "${pct}%" else ""}") } }
                    }
                }
            }
            if (total > 0 && got != total) error("크기 불일치(${got} / ${total})")
        }
        if (!part.renameTo(f)) error("파일 저장 실패")
        return f
    }

    /**
     * 설치 전에 받은 APK가 이 앱의 새 버전인지 확인한다. 문제 있으면 안내 문구, 괜찮으면 null.
     *  - 패키지 이름이 같아야 하고, 버전 코드가 지금보다 커야 한다
     *  - 서명 키가 다르면 덮어 설치가 안 된다(안드로이드가 "앱이 설치되지 않음"만 보여 줌) → 미리 이유를 알린다
     */
    @Suppress("DEPRECATION")
    private fun verify(ctx: Context, f: File, u: AppUpdate): String? {
        val pm = ctx.packageManager
        val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
        val info = pm.getPackageArchiveInfo(f.path, flags) ?: return "받은 파일이 올바른 APK가 아닙니다(손상됐을 수 있음). 잠시 뒤 다시 시도하세요"
        if (info.packageName != ctx.packageName) return "다른 앱의 APK입니다(${info.packageName}) — 설치하지 않습니다"
        val code = if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()
        if (code <= BuildInfo.CODE) return "받은 APK 버전(${code})이 현재(${BuildInfo.CODE})보다 높지 않습니다"
        if (code != u.versionCode.toLong()) Bus.log("업데이트: 안내 버전 ${u.versionCode}, 실제 APK ${code}")
        if (Build.VERSION.SDK_INT >= 28) {
            val mine = signers(pm.getPackageInfo(ctx.packageName, PackageManager.GET_SIGNING_CERTIFICATES).signingInfo)
            val theirs = signers(info.signingInfo)
            // 보관 파일 서명 정보를 못 읽는 기기도 있다 → 둘 다 읽혔을 때만 판단
            if (mine.isNotEmpty() && theirs.isNotEmpty() && mine.intersect(theirs).isEmpty())
                return "새 버전의 서명 키가 지금 설치된 앱과 달라 덮어 설치할 수 없습니다. 기존 앱을 삭제한 뒤 ${u.url.removeSuffix("/dashpic.apk")} 에서 새로 설치하세요(폰 설정은 다시 해야 함)"
        }
        return null
    }

    private fun signers(si: SigningInfo?): Set<String> {
        if (si == null || Build.VERSION.SDK_INT < 28) return emptySet()
        val arr = (if (si.hasMultipleSigners()) si.apkContentsSigners else si.signingCertificateHistory) ?: return emptySet()
        return arr.map { Proto.md5(it.toCharsString()) }.toSet()
    }
}
