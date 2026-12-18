package app.withpic.dashpic

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Rect
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaDataSource
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import android.media.MediaMuxer
import java.io.File
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter

/**
 * 타임랩스: 그날 대시캠 주행 녹화(전방)에서 몇 초마다 한 장씩 뽑아 1280×720 30fps H.264로 만든다.
 *  - 폰에 받아 둔 클립은 파일에서, 없으면 대시캠에서 HTTP Range로 필요한 부분만 읽는다(MediaDataSource)
 *  - 인코더 입력 표면에 그림을 그리고(Canvas), 출력 시각은 프레임 번호로 매긴다
 */
class Timelapse(private val ctx: Context, private val api: CamApi) {

    /** 대시캠 파일을 Range로 읽는 데이터 소스(512KB 블록 8개 캐시) */
    private class CamSource(private val api: CamApi, private val path: String, private val size: Long) : MediaDataSource() {
        private val blk = 512 * 1024
        private val cache = object : LinkedHashMap<Long, ByteArray>(8, .75f, true) {
            override fun removeEldestEntry(e: MutableMap.MutableEntry<Long, ByteArray>?) = size > 8
        }
        var bytes = 0L; private set
        private fun block(i: Long): ByteArray? = cache[i] ?: run {
            val from = i * blk
            val b = api.range(path, from, minOf(size - 1, from + blk - 1)) ?: return null
            bytes += b.size; cache[i] = b; b
        }
        override fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int {
            if (position >= this.size) return -1
            var done = 0
            while (done < size && position + done < this.size) {
                val pos = position + done
                val b = block(pos / blk) ?: return if (done > 0) done else -1
                val o = (pos % blk).toInt()
                val n = minOf(size - done, b.size - o)
                if (n <= 0) break
                System.arraycopy(b, o, buffer, offset + done, n)
                done += n
            }
            return done
        }
        override fun getSize() = size
        override fun close() { cache.clear() }
    }

    private class Encoder(out: File, private val w: Int, private val h: Int, private val fps: Int) {
        private val codec = MediaCodec.createEncoderByType("video/avc")
        private val muxer = MediaMuxer(out.path, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
        private val surface: android.view.Surface
        private var track = -1
        private var started = false
        private var outFrames = 0L
        private val info = MediaCodec.BufferInfo()
        var frames = 0; private set
        init {
            val f = MediaFormat.createVideoFormat("video/avc", w, h).apply {
                setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
                setInteger(MediaFormat.KEY_BIT_RATE, 6_000_000)
                setInteger(MediaFormat.KEY_FRAME_RATE, fps)
                setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
            }
            codec.configure(f, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            surface = codec.createInputSurface()
            codec.start()
        }
        private val paint = Paint(Paint.FILTER_BITMAP_FLAG)
        private val text = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.WHITE; textSize = 30f; setShadowLayer(4f, 0f, 0f, Color.BLACK) }
        fun frame(bmp: Bitmap, label: String) {
            val c = surface.lockHardwareCanvas()   // 인코더 입력 표면은 하드웨어 캔버스로(소프트웨어 lockCanvas는 지원되지 않음)
            try {
                c.drawColor(Color.BLACK)
                val sw = bmp.width.toFloat(); val sh = bmp.height.toFloat()
                val s = minOf(w / sw, h / sh)
                val dw = (sw * s).toInt(); val dh = (sh * s).toInt()
                c.drawBitmap(bmp, null, Rect((w - dw) / 2, (h - dh) / 2, (w + dw) / 2, (h + dh) / 2), paint)
                c.drawText(label, 24f, h - 28f, text)
            } finally { surface.unlockCanvasAndPost(c) }
            frames++
            drain(false)
        }
        private fun drain(end: Boolean) {
            while (true) {
                val i = codec.dequeueOutputBuffer(info, if (end) 10_000 else 0)
                when {
                    i == MediaCodec.INFO_TRY_AGAIN_LATER -> if (!end) return
                    i == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> { track = muxer.addTrack(codec.outputFormat); muxer.start(); started = true }
                    i >= 0 -> {
                        val buf = codec.getOutputBuffer(i)!!
                        if (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0) info.size = 0
                        if (info.size > 0 && started) {
                            info.presentationTimeUs = outFrames * 1_000_000L / fps   // 표면 시각 대신 프레임 번호로
                            outFrames++
                            buf.position(info.offset); buf.limit(info.offset + info.size)
                            muxer.writeSampleData(track, buf, info)
                        }
                        codec.releaseOutputBuffer(i, false)
                        if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) return
                    }
                }
            }
        }
        fun finish() {
            runCatching { codec.signalEndOfInputStream(); drain(true) }
            runCatching { codec.stop() }; runCatching { codec.release() }; runCatching { surface.release() }
            runCatching { if (started) muxer.stop() }; runCatching { muxer.release() }
        }
    }

    data class Source(val name: String, val local: File?, val camPath: String?, val size: Long?)

    /**
     * 클립들(시작 시각 순)로 타임랩스를 만든다. everySec초마다 한 장. 결과 파일(없으면 null).
     * progress(현재, 전체, 설명)
     */
    fun build(clips: List<Source>, everySec: Int, progress: (Int, Int, String) -> Unit): File? {
        if (clips.isEmpty()) return null
        val first = clips.first().name
        val outDir = File(ctx.getExternalFilesDir("Movies") ?: ctx.filesDir, "DashPicTL").apply { mkdirs() }
        val out = File(outDir, "TL" + first.substring(2, 17) + ".mp4")
        val enc = runCatching { Encoder(out, 1280, 720, 30) }.getOrElse { Bus.log("타임랩스 인코더 시작 실패: ${it.message}"); return null }
        val fmt = DateTimeFormatter.ofPattern("MM-dd HH:mm:ss")
        var camBytes = 0L
        try {
            for ((ci, c) in clips.withIndex()) {
                progress(ci, clips.size, c.name)
                val start = runCatching { LocalDateTime.parse(c.name.substring(2, 17), DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss")) }.getOrNull()
                val mmr = MediaMetadataRetriever()
                var src: CamSource? = null
                try {
                    when {
                        c.local != null && c.local.exists() -> mmr.setDataSource(c.local.absolutePath)
                        c.camPath != null -> {
                            val size = c.size ?: api.size(c.camPath) ?: continue
                            src = CamSource(api, c.camPath, size); mmr.setDataSource(src)
                        }
                        else -> continue
                    }
                    val durMs = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 60_000L
                    var t = 0L
                    while (t < durMs) {
                        val bmp = runCatching { mmr.getScaledFrameAtTime(t * 1000, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, 1280, 720) }.getOrNull()
                        if (bmp != null) {
                            enc.frame(bmp, start?.plusNanos(t * 1_000_000)?.format(fmt) ?: c.name)
                            bmp.recycle()
                        }
                        t += everySec * 1000L
                    }
                } catch (e: Exception) {
                    Bus.log("타임랩스: ${c.name} 건너뜀(${e.javaClass.simpleName} ${e.message ?: ""})")
                } finally {
                    runCatching { mmr.release() }
                    src?.let { camBytes += it.bytes; it.close() }
                }
            }
        } finally { enc.finish() }
        Bus.log("타임랩스 ${out.name}: ${enc.frames}장, 대시캠에서 ${camBytes / 1_000_000}MB 읽음, 결과 ${out.length() / 1_000_000}MB")
        return if (enc.frames > 0 && out.length() > 1000) out else { out.delete(); null }
    }
}
