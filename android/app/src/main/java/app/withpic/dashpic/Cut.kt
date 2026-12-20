package app.withpic.dashpic

import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import java.io.File
import java.nio.ByteBuffer

/**
 * 4K 원본에서 몇 초만 다시 인코딩 없이 잘라 낸다(번호판 다시 읽기용).
 * 원본 1분(수백 MB) 대신 약 3초(수십 MB 이하)만 올리면 서버가 4K 화질로 번호판을 읽는다.
 * 영상 트랙만, 시작은 그 앞 키프레임부터(디코딩 가능하게). 반환: 실제 시작 위치(ms) 또는 null
 */
object Cut {
    /** 자를 범위(ms): 가운데 ± half, 0 아래로는 안 감 */
    fun range(centerMs: Long, halfMs: Long = 1500): Pair<Long, Long> = maxOf(0L, centerMs - halfMs) to centerMs + halfMs

    /** 올릴 이름: <원본 이름에서 .MP4 뺀 것>~<시작 ms>.mp4 — 서버가 이름으로 시각·전후방을 안다 */
    fun nameOf(clip: String, startMs: Long) = clip.removeSuffix(".MP4") + "~" + startMs + ".mp4"

    fun cut(src: File, dst: File, fromMs: Long, toMs: Long): Long? {
        val ex = MediaExtractor()
        var mux: MediaMuxer? = null
        try {
            ex.setDataSource(src.path)
            val vt = (0 until ex.trackCount).firstOrNull { ex.getTrackFormat(it).getString(MediaFormat.KEY_MIME)?.startsWith("video/") == true } ?: return null
            ex.selectTrack(vt)
            val fmt = ex.getTrackFormat(vt)
            dst.parentFile?.mkdirs(); dst.delete()
            mux = MediaMuxer(dst.path, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
            val track = mux.addTrack(fmt)
            mux.start()
            ex.seekTo(fromMs * 1000, MediaExtractor.SEEK_TO_PREVIOUS_SYNC)
            val cap = if (fmt.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE)) fmt.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE).coerceAtLeast(1 shl 20) else 16 shl 20
            val buf = ByteBuffer.allocate(cap)
            val info = MediaCodec.BufferInfo()
            var first = -1L; var n = 0
            while (true) {
                val size = ex.readSampleData(buf, 0)
                if (size < 0) break
                val pt = ex.sampleTime
                if (pt > toMs * 1000) break
                if (first < 0) first = pt
                val key = ex.sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC != 0
                info.set(0, size, maxOf(0L, pt - first), if (key) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0)
                mux.writeSampleData(track, buf, info)
                n++
                if (!ex.advance()) break
            }
            mux.stop()
            return if (n > 0 && first >= 0) first / 1000 else null
        } catch (e: Exception) {
            Bus.log("원본 자르기 실패 ${src.name}: ${e.message}")
            dst.delete(); return null
        } finally {
            runCatching { mux?.release() }
            runCatching { ex.release() }
        }
    }
}
