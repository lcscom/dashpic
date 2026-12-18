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

/** 폰 저장소(앱 전용 Movies/DashPic) 클립 목록·업로드 표시. 구조: DashPic/YYYYMMDD/이름 (+ 같은 폴더의 .이름.up 표시 파일) */
object ClipStore {
    private val re = Regex("^(NO|PA|EV)(\\d{4})(\\d{2})(\\d{2})-(\\d{2})(\\d{2})(\\d{2})-\\d{6}([FR])\\.MP4$")

    /** 외부 앱 저장소가 잠시 없을 때(getExternalFilesDir == null) 상대 경로 "DashPic"(= 루트 /)에 쓰지 않도록 내부 저장소로 대신한다 */
    fun root(ctx: Context): File = File(ctx.getExternalFilesDir("Movies") ?: File(ctx.filesDir, "Movies"), "DashPic")
    fun markerOf(f: File) = File(f.parentFile, ".${f.name}.up")
    fun markUploaded(f: File) { runCatching { if (f.exists()) markerOf(f).createNewFile() } }

    /** 날짜 폴더별로 한 번씩만 목록을 읽는다(파일마다 exists() 호출 없이 업로드 표시 확인) */
    private class Raw(val file: File, val uploaded: Boolean)

    private fun scan(ctx: Context): List<Raw> {
        val out = ArrayList<Raw>()
        val days = root(ctx).listFiles(java.io.FileFilter { it.isDirectory }) ?: return out
        for (d in days) {
            val names = d.list() ?: continue
            val set = names.toHashSet()
            for (n in names) if (re.matches(n)) out += Raw(File(d, n), ".$n.up" in set)
        }
        return out
    }

    /** 최신 순 목록. 파일 크기는 잘라낸 limit개에 대해서만 읽는다. 메인 스레드에서 부르지 말 것. */
    fun list(ctx: Context, limit: Int = 500): List<LocalClip> =
        scan(ctx).sortedByDescending { ServiceLogic.clipSortKey(it.file.name) }
            .asSequence().take(limit)
            .mapNotNull { r ->
                val m = re.matchEntire(r.file.name) ?: return@mapNotNull null
                val g = m.groupValues
                LocalClip(r.file, g[1], g[8], "${g[2]}-${g[3]}-${g[4]}", "${g[5]}:${g[6]}:${g[7]}", r.file.length(), r.uploaded)
            }
            .toList()

    /** 공간 정리용 전체 목록(이름·크기·업로드 여부) */
    fun entries(ctx: Context): List<Pair<File, ServiceLogic.Entry>> =
        scan(ctx).map { it.file to ServiceLogic.Entry(it.file.name, it.file.length(), it.uploaded) }

    fun totalBytes(ctx: Context): Long =
        (root(ctx).listFiles(java.io.FileFilter { it.isDirectory }) ?: emptyArray()).sumOf { d ->
            (d.listFiles(java.io.FileFilter { it.isFile && it.name.endsWith(".MP4") }) ?: emptyArray()).sumOf { it.length() }
        }
}
