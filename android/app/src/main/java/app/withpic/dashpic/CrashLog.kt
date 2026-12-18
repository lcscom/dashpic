package app.withpic.dashpic

import android.content.Context
import java.io.File
import java.io.PrintWriter
import java.io.StringWriter

/** 앱이 죽으면 스택을 파일로 남기고, 다음 서버 연결 때 관리 UI로 보고한다. 죽지 않은 루프 오류도 같은 방식으로 남긴다. */
object CrashLog {
    @Volatile private var installed = false
    @Volatile private var app: Context? = null
    private const val MAX_FILES = 30
    private const val MAX_CHARS = 16_000
    /** 같은 오류가 루프 재시작마다 반복 기록되지 않게: 스택 요약 → 마지막 기록 시각 */
    private val recent = HashMap<String, Long>()

    fun dir(ctx: Context) = File(ctx.filesDir, "crash").apply { mkdirs() }

    fun install(ctx: Context) {
        val a = ctx.applicationContext
        app = a
        synchronized(this) {
            if (installed) return
            installed = true
        }
        val prev = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { t, e ->
            runCatching { write(a, "스레드 ${t.name}", e) }
            prev?.uncaughtException(t, e)
        }
    }

    /** 앱은 살아 있지만 기록해 둘 오류(루프 재시작 등). 같은 오류는 10분에 한 번만. */
    fun record(where: String, e: Throwable) {
        val a = app ?: return
        val key = where + "|" + e.javaClass.name + "|" + (e.stackTrace.firstOrNull()?.toString() ?: "")
        val now = System.currentTimeMillis()
        synchronized(recent) {
            val last = recent[key]
            if (last != null && now - last < 10 * 60_000L) return
            recent[key] = now
            if (recent.size > 200) recent.clear()
        }
        runCatching { write(a, "비치명 오류 · $where", e) }
    }

    private fun write(ctx: Context, head: String, e: Throwable) {
        val d = dir(ctx)
        val sw = StringWriter(); e.printStackTrace(PrintWriter(sw))
        File(d, "${System.currentTimeMillis()}.txt").writeText("v${BuildInfo.VERSION} (${BuildInfo.CODE}) · $head\n${sw.toString().take(MAX_CHARS)}")
        // 반복 크래시로 파일이 끝없이 쌓이지 않게 오래된 것부터 정리
        val files = d.listFiles()?.sortedBy { it.name } ?: return
        if (files.size > MAX_FILES) files.take(files.size - MAX_FILES).forEach { it.delete() }
    }

    /** 쌓인 오류 보고를 보내고, 보내기에 성공한 것만 지운다(오래된 것부터 10개씩) */
    fun drain(ctx: Context, send: (Long, String) -> Boolean) {
        val files = (dir(ctx).listFiles() ?: return).sortedBy { it.name }.take(10)
        for (f in files) {
            val ts = f.nameWithoutExtension.toLongOrNull() ?: 0L
            val text = runCatching { f.readText().take(8000) }.getOrNull()
            if (text == null) { f.delete(); continue }
            if (!runCatching { send(ts, text) }.getOrDefault(false)) return
            f.delete()
        }
    }
}
