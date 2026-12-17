package app.withpic.dashpic

import android.content.Context
import java.io.File
import java.io.PrintWriter
import java.io.StringWriter

/** 앱이 죽으면 스택을 파일로 남기고, 다음 서버 연결 때 관리 UI로 보고한다. */
object CrashLog {
    @Volatile private var installed = false

    fun dir(ctx: Context) = File(ctx.filesDir, "crash").apply { mkdirs() }

    fun install(ctx: Context) {
        if (installed) return
        installed = true
        val app = ctx.applicationContext
        val prev = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { t, e ->
            runCatching {
                val sw = StringWriter(); e.printStackTrace(PrintWriter(sw))
                File(dir(app), "${System.currentTimeMillis()}.txt").writeText("v${BuildInfo.VERSION} (${BuildInfo.CODE}) · 스레드 ${t.name}\n$sw")
            }
            prev?.uncaughtException(t, e)
        }
    }

    /** 쌓인 오류 보고를 꺼내고 지운다 */
    fun drain(ctx: Context): List<Pair<Long, String>> =
        (dir(ctx).listFiles() ?: emptyArray()).sortedBy { it.name }.take(10).mapNotNull { f ->
            val ts = f.nameWithoutExtension.toLongOrNull() ?: 0L
            val text = runCatching { f.readText().take(8000) }.getOrNull()
            f.delete()
            text?.let { ts to it }
        }
}
