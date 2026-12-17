package app.withpic.dashpic

import android.content.Context
import java.io.File

/** 폰에 받은 클립 한 개 */
data class LocalClip(
    val file: File,
    val kind: String,        // NO | EV | PA
    val cam: String,         // F | R
    val date: String,        // 2026-12-18
    val time: String,        // 08:01:00
    val size: Long,
    val uploaded: Boolean,
) {
    val kindLabel get() = when (kind) { "EV" -> "충격"; "PA" -> "주차"; else -> "주행" }
    val camLabel get() = if (cam == "F") "전방" else "후방"
}

/** 폰 저장소(앱 전용 Movies/DashPic) 클립 목록·업로드 표시 */
object ClipStore {
    private val re = Regex("^(NO|PA|EV)(\\d{4})(\\d{2})(\\d{2})-(\\d{2})(\\d{2})(\\d{2})-\\d{6}([FR])\\.MP4$")

    fun root(ctx: Context) = File(ctx.getExternalFilesDir("Movies"), "DashPic")
    fun markerOf(f: File) = File(f.parentFile, ".${f.name}.up")
    fun markUploaded(f: File) { runCatching { markerOf(f).createNewFile() } }

    fun list(ctx: Context, limit: Int = 500): List<LocalClip> =
        root(ctx).walkTopDown().filter { it.isFile && re.matches(it.name) }
            .mapNotNull { f ->
                val m = re.matchEntire(f.name) ?: return@mapNotNull null
                val g = m.groupValues
                LocalClip(f, g[1], g[8], "${g[2]}-${g[3]}-${g[4]}", "${g[5]}:${g[6]}:${g[7]}", f.length(), markerOf(f).exists())
            }
            .sortedWith(compareByDescending<LocalClip> { it.date + it.time }.thenBy { it.cam })
            .take(limit)
            .toList()

    fun totalBytes(ctx: Context): Long = root(ctx).walkTopDown().filter { it.isFile && it.name.endsWith(".MP4") }.sumOf { it.length() }
}
