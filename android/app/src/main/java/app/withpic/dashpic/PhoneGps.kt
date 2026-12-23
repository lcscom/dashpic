package app.withpic.dashpic

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Bundle
import android.os.Looper
import android.os.SystemClock
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority

/** 폰 GPS가 왜 안 나오는지 한 줄로(안드로이드 없이 시험 가능한 순수 판단) */
object GpsLogic {
    enum class State { OK, OFF_BY_SETTING, NO_PERMISSION, COARSE_ONLY, LOCATION_OFF, BACKGROUND_BLOCKED, WAITING, LOST }

    /** 위치가 이만큼 안 오면 다시 요청하고 GPS 칩에 직접 묻는다 */
    const val STALL_SEC = 20L

    fun state(enabled: Boolean, fine: Boolean, coarse: Boolean, locationOn: Boolean, foregroundAllowed: Boolean, ageSec: Long?): State = when {
        !enabled -> State.OFF_BY_SETTING
        !fine && !coarse -> State.NO_PERMISSION
        !fine -> State.COARSE_ONLY
        !locationOn -> State.LOCATION_OFF
        ageSec != null && ageSec < STALL_SEC -> State.OK      // 실제로 들어오고 있으면 그게 답
        !foregroundAllowed -> State.BACKGROUND_BLOCKED
        ageSec == null -> State.WAITING
        else -> State.LOST
    }

    fun text(s: State, ageSec: Long?): String = when (s) {
        State.OK -> "수신 중"
        State.OFF_BY_SETTING -> "폰 GPS 전송이 꺼져 있음 — 서버 관리 → 폰 설정에서 켜세요"
        State.NO_PERMISSION -> "위치 권한이 없음"
        State.COARSE_ONLY -> "'대략적인 위치'만 허용됨 — '정확한 위치'를 켜세요"
        State.LOCATION_OFF -> "폰의 위치(GPS)가 꺼져 있음"
        State.BACKGROUND_BLOCKED -> "백그라운드에서 켜져 GPS가 막힘 — 위치를 '항상 허용'으로 바꾸면 해결"
        State.WAITING -> "위성 신호 찾는 중"
        State.LOST -> "GPS 신호 끊김 ${ageSec ?: 0}초째 — 다시 찾는 중"
    }

    /** 다시 요청할 때인가: 멈춘 지 [STALL_SEC]초가 넘고, 마지막 재요청에서도 그만큼 지났을 때 */
    fun shouldRetry(s: State, sinceFixOrStart: Long, sinceRetry: Long): Boolean =
        (s == State.WAITING || s == State.LOST) && sinceFixOrStart >= STALL_SEC && sinceRetry >= 30
}

/**
 * 폰 GPS 수신기.
 *  - 평소: 구글 위치 서비스(1초, 고정밀)
 *  - 20초 넘게 안 오면: 요청을 새로 걸고, 폰의 GPS 칩에도 직접 요청한다(구글 위치 서비스가 멈춘 폰에서도 나오게).
 *    구글 쪽이 다시 오면 직접 요청은 끈다.
 */
class PhoneGps(private val ctx: Context, private val onFix: (Location) -> Unit) {
    private val lm = ctx.getSystemService(LocationManager::class.java)
    private val fused by lazy { LocationServices.getFusedLocationProviderClient(ctx) }
    private var cb: LocationCallback? = null
    private var direct: LocationListener? = null
    @Volatile private var startedAt = 0L
    @Volatile private var lastFix = 0L        // 켜진 뒤 흐른 시간 기준(시계가 바뀌어도 안전)
    @Volatile private var lastFused = 0L
    private var lastRetry = 0L
    private var lastState: GpsLogic.State? = null

    val running get() = cb != null
    private fun nowSec() = SystemClock.elapsedRealtime() / 1000
    private fun has(p: String) = ctx.checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED

    @Synchronized fun start() {
        if (cb != null) return
        startedAt = nowSec(); lastFix = 0; lastFused = 0; lastRetry = nowSec()
        requestFused()
    }

    @Synchronized fun stop() {
        cb?.let { c -> runCatching { fused.removeLocationUpdates(c) } }; cb = null
        stopDirect()
    }

    /** 앱을 다시 열었을 때처럼 권한 상태가 바뀐 뒤: 지금 안 나오고 있으면 바로 새로 건다 */
    @Synchronized fun kick() {
        if (cb == null || lastFix > 0 && nowSec() - lastFix < 5) return
        restart()
    }

    private fun restart() {
        cb?.let { c -> runCatching { fused.removeLocationUpdates(c) } }; cb = null
        requestFused()
    }

    @SuppressLint("MissingPermission")
    private fun requestFused() {
        val req = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, 1000).setMinUpdateIntervalMillis(1000).build()
        val c = object : LocationCallback() {
            override fun onLocationResult(res: LocationResult) {
                val l = res.lastLocation ?: return
                lastFused = nowSec(); lastFix = lastFused
                if (direct != null) stopDirect()
                runCatching { onFix(l) }
            }
        }
        cb = c
        // 권한이 도중에 회수되면 SecurityException. 구글 서비스 쪽 실패는 나중에 Task로 온다 → 둘 다 기록
        runCatching {
            fused.requestLocationUpdates(req, c, Looper.getMainLooper())
                .addOnFailureListener { Bus.log("폰 GPS(구글) 요청 거부: ${it.message}") }
        }.onFailure { Bus.log("폰 GPS 시작 실패: ${it.message}") }
    }

    @SuppressLint("MissingPermission")
    private fun startDirect() {
        if (direct != null) return
        val m = lm ?: return
        val l = object : LocationListener {
            override fun onLocationChanged(loc: Location) {
                if (lastFused > 0 && nowSec() - lastFused < 5) return
                lastFix = nowSec()
                runCatching { onFix(loc) }
            }
            override fun onProviderEnabled(provider: String) {}
            override fun onProviderDisabled(provider: String) {}
            @Deprecated("안드로이드 10에서 부르는 옛 콜백") override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
        }
        runCatching {
            if (LocationManager.GPS_PROVIDER in m.allProviders) {
                m.requestLocationUpdates(LocationManager.GPS_PROVIDER, 1000L, 0f, l, Looper.getMainLooper())
                direct = l
                Bus.log("폰 GPS: 구글 위치가 안 와서 GPS 칩에 직접 요청")
            }
        }.onFailure { Bus.log("폰 GPS 직접 요청 실패: ${it.message}") }
    }

    private fun stopDirect() {
        direct?.let { l -> runCatching { lm?.removeUpdates(l) } }; direct = null
    }

    /** 몇 초마다 부른다: 상태를 판단하고 멈췄으면 되살린다 */
    @Synchronized fun tick(enabled: Boolean, foregroundAllowed: Boolean): Pair<GpsLogic.State, String> {
        val now = nowSec()
        val age = if (lastFix > 0) now - lastFix else null
        val s = GpsLogic.state(enabled, has(Manifest.permission.ACCESS_FINE_LOCATION), has(Manifest.permission.ACCESS_COARSE_LOCATION),
            lm?.isLocationEnabled ?: true, foregroundAllowed, age)
        if (cb != null && GpsLogic.shouldRetry(s, age ?: (now - startedAt), now - lastRetry)) {
            lastRetry = now
            restart(); startDirect()
        }
        if (s != lastState) { lastState = s; Bus.log("폰 GPS: ${GpsLogic.text(s, age)}") }
        return s to GpsLogic.text(s, age)
    }
}
