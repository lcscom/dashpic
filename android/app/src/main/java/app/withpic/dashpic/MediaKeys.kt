package app.withpic.dashpic

import android.content.Context
import android.content.Intent
import android.media.VolumeProvider
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.SystemClock
import android.view.KeyEvent

/**
 * 4차 1: 블루투스 셔터 리모컨·핸들 미디어 버튼·볼륨 키로 지금 보존.
 *  - 미디어 버튼(재생/일시정지·다음 곡 등): 두 번 = 지금 보존, 길게(0.8초) = 스냅샷
 *  - 볼륨 키(셔터 리모컨 대부분이 볼륨 올림을 보냄): 1.5초 안 두 번 = 지금 보존, 세 번 = 스냅샷
 * 원격 볼륨 세션으로 키를 받으므로, 켜 두면 음악이 재생되지 않을 때 폰 볼륨 버튼이 대시픽 버튼으로 쓰인다.
 * 다른 앱이 음악을 재생하면 그 앱이 키를 먼저 받는다.
 */
class MediaKeys(ctx: Context, private val onPreserve: () -> Unit, private val onSnap: () -> Unit) {
    private val session = MediaSession(ctx, "dashpic-keys")
    private var presses = 0
    private var firstAt = 0L
    private var downAt = 0L
    private val handler = android.os.Handler(android.os.Looper.getMainLooper())
    private val flush = Runnable { decide() }

    init {
        session.setCallback(object : MediaSession.Callback() {
            override fun onMediaButtonEvent(i: Intent): Boolean {
                val ev = if (android.os.Build.VERSION.SDK_INT >= 33) i.getParcelableExtra(Intent.EXTRA_KEY_EVENT, KeyEvent::class.java)
                         else @Suppress("DEPRECATION") i.getParcelableExtra(Intent.EXTRA_KEY_EVENT)
                ev ?: return false
                when (ev.action) {
                    KeyEvent.ACTION_DOWN -> if (ev.repeatCount == 0) downAt = SystemClock.elapsedRealtime()
                    KeyEvent.ACTION_UP -> {
                        if (SystemClock.elapsedRealtime() - downAt >= 800) { reset(); Bus.log("미디어 버튼 길게 → 스냅샷"); onSnap() }
                        else press()
                    }
                }
                return true
            }
        })
        session.setPlaybackToRemote(object : VolumeProvider(VOLUME_CONTROL_RELATIVE, 100, 50) {
            override fun onAdjustVolume(direction: Int) { if (direction != 0) handler.post { press() } }
        })
        session.setPlaybackState(PlaybackState.Builder()
            .setActions(PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_SKIP_TO_NEXT)
            .setState(PlaybackState.STATE_PLAYING, 0, 1f).build())
    }

    private fun reset() { presses = 0; handler.removeCallbacks(flush) }
    private fun press() {
        val now = SystemClock.elapsedRealtime()
        if (presses == 0 || now - firstAt > 1500) { presses = 0; firstAt = now }
        presses++
        handler.removeCallbacks(flush)
        handler.postDelayed(flush, 700)   // 마지막 누름 뒤 0.7초 기다려 횟수 확정
    }
    private fun decide() {
        val n = presses; presses = 0
        when {
            n >= 3 -> { Bus.log("버튼 세 번 → 스냅샷"); onSnap() }
            n == 2 -> { Bus.log("버튼 두 번 → 지금 보존"); onPreserve() }
        }
    }

    var active: Boolean
        get() = session.isActive
        set(v) { if (session.isActive != v) session.isActive = v }

    fun release() { runCatching { session.isActive = false; session.release() } }
}
