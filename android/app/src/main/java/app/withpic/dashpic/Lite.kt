package app.withpic.dashpic

import android.content.Context
import android.net.Uri
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.Presentation
import androidx.media3.transformer.Composition
import androidx.media3.transformer.DefaultEncoderFactory
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.Effects
import androidx.media3.transformer.ExportException
import androidx.media3.transformer.ExportResult
import androidx.media3.transformer.Transformer
import androidx.media3.transformer.VideoEncoderSettings
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File
import kotlin.coroutines.resume

/**
 * 4차 2: LTE 경량본. 4K HEVC(1분 약 260MB) → 720p H.264 약 2Mbps(1분 약 15MB).
 * Media3 Transformer(폰 하드웨어 디코더·인코더). Transformer는 만든 스레드의 루퍼에서 돌아야 하므로 메인 루퍼에서 시작한다.
 * 한 번에 하나만(발열·배터리).
 */
@androidx.annotation.OptIn(markerClass = [UnstableApi::class])
object Lite {
    private val one = Mutex()

    suspend fun transcode(ctx: Context, src: File, dst: File): Boolean = one.withLock {
        dst.parentFile?.mkdirs()
        val tmp = File(dst.path + ".tmp.mp4")
        tmp.delete()
        val ok = withContext(Dispatchers.Main) {
            suspendCancellableCoroutine<Boolean> { cont ->
                val t = Transformer.Builder(ctx.applicationContext)
                    .setVideoMimeType(MimeTypes.VIDEO_H264)
                    .setAudioMimeType(MimeTypes.AUDIO_AAC)
                    .setEncoderFactory(DefaultEncoderFactory.Builder(ctx.applicationContext)
                        .setRequestedVideoEncoderSettings(VideoEncoderSettings.Builder().setBitrate(2_000_000).build()).build())
                    .addListener(object : Transformer.Listener {
                        override fun onCompleted(composition: Composition, exportResult: ExportResult) { if (cont.isActive) cont.resume(true) }
                        override fun onError(composition: Composition, exportResult: ExportResult, exportException: ExportException) {
                            Bus.log("경량본 변환 실패 ${src.name}: ${exportException.errorCodeName} ${exportException.message ?: ""}")
                            if (cont.isActive) cont.resume(false)
                        }
                    })
                    .build()
                val item = EditedMediaItem.Builder(MediaItem.fromUri(Uri.fromFile(src)))
                    .setEffects(Effects(emptyList(), listOf(Presentation.createForHeight(720))))
                    .build()
                runCatching { t.start(item, tmp.absolutePath) }.onFailure { Bus.log("경량본 시작 실패: ${it.message}"); if (cont.isActive) cont.resume(false) }
                cont.invokeOnCancellation { runCatching { t.cancel() } }
            }
        }
        if (ok && tmp.length() > 1000 && tmp.renameTo(dst)) true else { tmp.delete(); false }
    }
}
