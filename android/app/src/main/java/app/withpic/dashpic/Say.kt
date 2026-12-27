package app.withpic.dashpic

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import java.util.Locale

/**
 * 서버가 보낸 주행 안내(단속·구간·경로·비서)를 폰이 소리로 읽는다. 말하는 동안만 음악을 줄이고 끝나면 돌려놓는다.
 * TTS는 처음 쓸 때 켜고, 급한 말은 앞의 말을 끊는다. 모든 상태는 메인 스레드에서만 만진다.
 */
object Say {
    private const val READY_WAIT_MS = 8_000L
    private val main = Handler(Looper.getMainLooper())
    private var tts: TextToSpeech? = null
    private var ready = false
    private var pending: Pair<String, Boolean>? = null
    private var pendingAt = 0L
    private var seq = 0
    private var lastId = ""
    private var focus: AudioFocusRequest? = null
    private val attrs: AudioAttributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()

    fun speak(ctx: Context, text: String, urgent: Boolean) {
        val t = text.trim().take(600)
        if (t.isEmpty()) return
        val app = ctx.applicationContext
        main.post {
            if (ready) say(app, t, urgent)
            else {
                pending = t to urgent; pendingAt = System.currentTimeMillis()
                if (tts == null) start(app)
            }
        }
    }

    private fun start(app: Context) {
        tts = TextToSpeech(app) { status ->
            main.post {
                val e = tts ?: return@post
                val ok = status == TextToSpeech.SUCCESS && e.setLanguage(Locale.KOREAN) >= TextToSpeech.LANG_AVAILABLE
                if (!ok) {
                    Bus.log("소리 안내: 폰에 한국어 음성(TTS)이 없습니다. 설정 → 텍스트 음성 변환에서 받아 주세요")
                    runCatching { e.shutdown() }; tts = null; pending = null
                    return@post
                }
                e.setAudioAttributes(attrs)
                e.setSpeechRate(1.1f)
                e.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(id: String?) {}
                    override fun onDone(id: String?) = finished(app, id)
                    @Deprecated("Deprecated in Java")
                    override fun onError(id: String?) = finished(app, id)
                    override fun onError(id: String?, errorCode: Int) = finished(app, id)
                })
                ready = true
                pending?.let { (t, u) -> if (System.currentTimeMillis() - pendingAt < READY_WAIT_MS) say(app, t, u) }
                pending = null
            }
        }
    }

    private fun say(app: Context, text: String, urgent: Boolean) {
        val e = tts ?: return
        val am = app.getSystemService(AudioManager::class.java)
        if (focus == null) {
            val f = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK).setAudioAttributes(attrs).build()
            // 통화 중이면 초점을 못 얻는다 → 말하지 않음
            if (am.requestAudioFocus(f) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) return
            focus = f
        }
        val id = "dp${++seq}"
        lastId = id
        if (e.speak(text, if (urgent) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD, Bundle(), id) != TextToSpeech.SUCCESS) {
            finished(app, id)
            runCatching { e.shutdown() }; tts = null; ready = false   // 엔진이 죽음 → 다음 말에서 다시 켠다
        }
    }

    /** 마지막 말이 끝났을 때만 음악 소리를 되돌린다 */
    private fun finished(app: Context, id: String?) {
        main.post {
            if (id != lastId) return@post
            focus?.let { f -> app.getSystemService(AudioManager::class.java).abandonAudioFocusRequest(f) }
            focus = null
        }
    }

    fun stop(ctx: Context) {
        val app = ctx.applicationContext
        main.post {
            finished(app, lastId)
            runCatching { tts?.stop(); tts?.shutdown() }
            tts = null; ready = false; pending = null
        }
    }
}
