package app.withpic.dashpic

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.media.MediaMetadataRetriever
import com.google.mediapipe.framework.image.BitmapImageBuilder
import com.google.mediapipe.tasks.core.BaseOptions
import com.google.mediapipe.tasks.vision.core.RunningMode
import com.google.mediapipe.tasks.vision.objectdetector.ObjectDetector
import java.io.File

/**
 * 사람 감지(폰 안에서, 인터넷 없이).
 * 모델: MediaPipe EfficientDet-Lite0(COCO 80종, 'person' 포함) — CI가 빌드할 때 assets에 받아 넣는다.
 * 모델이 없거나 초기화가 실패하면 감지만 꺼지고 나머지 기능은 그대로 동작한다.
 */
class PersonDetector(private val ctx: Context) {
    /** label: person | car | truck | bus | motorcycle | bicycle */
    data class Hit(val box: RectF, val score: Float, val label: String) {
        val isPerson get() = label == "person"
        val kor get() = when (label) { "person" -> "사람"; "motorcycle", "bicycle" -> "이륜차"; else -> "차량" }
    }

    @Volatile private var det: ObjectDetector? = null
    @Volatile var status: String = "준비 전"; private set
    private val lock = Any()

    companion object {
        const val MODEL = "efficientdet_lite0.tflite"
        val LABELS = listOf("person", "car", "truck", "bus", "motorcycle", "bicycle")
    }

    private fun detector(): ObjectDetector? {
        det?.let { return it }
        synchronized(lock) {
            det?.let { return it }
            val has = runCatching { ctx.assets.open(MODEL).close(); true }.getOrDefault(false)
            if (!has) { status = "모델 파일 없음(빌드에 포함되지 않음)"; return null }
            return runCatching {
                ObjectDetector.createFromOptions(ctx, ObjectDetector.ObjectDetectorOptions.builder()
                    .setBaseOptions(BaseOptions.builder().setModelAssetPath(MODEL).build())
                    .setRunningMode(RunningMode.IMAGE)
                    .setMaxResults(10)
                    .setScoreThreshold(0.3f)
                    .setCategoryAllowlist(LABELS)
                    .build())
            }.onSuccess { det = it; status = "사용 가능(EfficientDet-Lite0)" }
                .onFailure { status = "초기화 실패: ${it.message}"; Bus.log("사람 감지 모델 초기화 실패: ${it.message}") }
                .getOrNull()
        }
    }

    /** 사람·차량·이륜차 상자 목록(확신도 minScore 이상) */
    fun detect(bmp: Bitmap, minScore: Float): List<Hit> {
        val d = detector() ?: return emptyList()
        val argb = if (bmp.config == Bitmap.Config.ARGB_8888) bmp else bmp.copy(Bitmap.Config.ARGB_8888, false)
        val r = synchronized(lock) { runCatching { d.detect(BitmapImageBuilder(argb).build()) }.getOrNull() } ?: return emptyList()
        return r.detections().mapNotNull { x ->
            val c = x.categories().firstOrNull() ?: return@mapNotNull null
            val l = c.categoryName().lowercase()
            if (l !in LABELS || c.score() < minScore) null else Hit(RectF(x.boundingBox()), c.score(), l)
        }
    }

    /** 영상 파일에서 몇 장면을 뽑아 감지 → keep으로 고른 대상이 가장 많은 장면(없으면 null) */
    fun scanVideo(f: File, minScore: Float, points: Int = 4, keep: (Hit, Int, Int) -> Boolean = { h, _, _ -> h.isPerson }): Pair<Bitmap, List<Hit>>? {
        val mmr = MediaMetadataRetriever()
        try {
            mmr.setDataSource(f.absolutePath)
            val durMs = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: return null
            var best: Pair<Bitmap, List<Hit>>? = null
            for (i in 0 until points) {
                val t = durMs * (i + 1) / (points + 1)
                val frame = runCatching { mmr.getScaledFrameAtTime(t * 1000, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, 1280, 720) }.getOrNull() ?: continue
                val hits = detect(frame, minScore).filter { keep(it, frame.width, frame.height) }
                if (hits.isNotEmpty() && hits.size > (best?.second?.size ?: 0)) { best?.first?.recycle(); best = frame to hits }
                else frame.recycle()
            }
            return best
        } catch (e: Exception) {
            Bus.log("영상 프레임 추출 실패 ${f.name}: ${e.message}")
            return null
        } finally { runCatching { mmr.release() } }
    }

    /** 사람 상자를 그린 사본 */
    fun annotate(src: Bitmap, hits: List<Hit>): Bitmap {
        val out = src.copy(Bitmap.Config.ARGB_8888, true)
        val cv = Canvas(out)
        val w = (out.width / 320f).coerceAtLeast(2f)
        val box = Paint().apply { style = Paint.Style.STROKE; strokeWidth = w * 1.5f; isAntiAlias = true }
        val bg = Paint().apply { color = Color.argb(200, 0, 0, 0) }
        val tx = Paint().apply { color = Color.WHITE; textSize = w * 9; isAntiAlias = true }
        for (h in hits) {
            box.color = if (h.isPerson) Color.rgb(255, 196, 0) else Color.rgb(61, 139, 255)
            cv.drawRect(h.box, box)
            val label = "${h.kor} ${(h.score * 100).toInt()}%"
            val tw = tx.measureText(label)
            cv.drawRect(h.box.left, h.box.top - tx.textSize - w * 2, h.box.left + tw + w * 4, h.box.top, bg)
            cv.drawText(label, h.box.left + w * 2, h.box.top - w * 2, tx)
        }
        return out
    }
}
