package app.withpic.dashpic

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONObject

class RelayService : Service() {

    companion object {
        fun start(ctx: Context) = ctx.startForegroundService(Intent(ctx, RelayService::class.java))
        fun stop(ctx: Context) = ctx.stopService(Intent(ctx, RelayService::class.java))
        @Volatile var instance: RelayService? = null
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private lateinit var prefs: Prefs
    lateinit var links: Links; private set
    lateinit var api: CamApi; private set
    private lateinit var gps: GpsTail
    lateinit var clips: ClipSync; private set
    private lateinit var tunnel: Tunnel
    private lateinit var meter: DataMeter
    @Volatile private var lastCam: Boolean? = null
    private var wake: PowerManager.WakeLock? = null
    private var locCb: LocationCallback? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        CrashLog.install(this)
        instance = this
        prefs = Prefs(this)
        links = Links(this, prefs)
        api = CamApi(prefs) { links.camHttp }
        gps = GpsTail(api)
        meter = DataMeter(this)
        tunnel = Tunnel(prefs, links, meter, ::onCmd)
        clips = ClipSync(this, prefs, api, links, meter) { tunnel.send(it) }
        // 서버에 연결될 때마다: 지난번 앱 오류 보고
        tunnel.onConnected = { ws ->
            for ((ts, text) in CrashLog.drain(this)) ws.send(JSONObject().put("t", "crash").put("ts", ts / 1000).put("text", text).toString())
            runCatching { ws.send(clips.inventory().toString()) }   // 폰에만 있는 클립을 서버 목록에 표시
        }
        // 대시캠 Wi-Fi 연결/해제 = 대시캠 전원 켜짐/꺼짐 → 서버가 주차 위치를 고정한다
        links.onChange = {
            val cam = links.cam != null
            if (cam != lastCam && (lastCam != null || cam)) {
                lastCam = cam
                tunnel.send(JSONObject().put("t", "cam").put("online", cam).put("ts", System.currentTimeMillis() / 1000))
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (Bus.state.value.running) return START_STICKY
        val hasLoc = checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        // connectedDevice: 대시캠(외부 기기)과 계속 통신 — dataSync는 Android 15에서 하루 6시간 제한이 있어 쓰지 않는다.
        // 재부팅 직후처럼 백그라운드에서 시작되면 위치 유형이 거부될 수 있다 → 그때는 위치 없이 시작(대시캠 GPS는 그대로 받음)
        var locOk = hasLoc
        try {
            startForeground(1, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE or (if (hasLoc) ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION else 0))
        } catch (e: Exception) {
            locOk = false
            startForeground(1, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE)
            Bus.log("폰 GPS 없이 시작(백그라운드 시작) — 앱을 한 번 열면 폰 GPS도 켜집니다")
        }
        wake = (getSystemService(POWER_SERVICE) as PowerManager)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "dashpic:relay").apply { acquire() }
        Bus.set { it.copy(running = true, paired = prefs.camToken.isNotEmpty()) }
        Bus.log("중계 시작")

        links.start()
        scope.launch { tunnel.run() }
        scope.launch { clips.downloadLoop() }
        scope.launch { clips.uploadLoop() }
        scope.launch { keepAliveLoop() }
        scope.launch { gpsLoop() }
        scope.launch { telemetryLoop() }
        scope.launch { statusLoop() }
        scope.launch { autoPairLoop() }
        scope.launch { updateLoop() }
        scope.launch { logLoop() }
        if (locOk && prefs.phoneGps) startPhoneGps()
        scope.launch { runCatching { clips.resumeBacklog() } }
        return START_STICKY
    }

    override fun onDestroy() {
        Bus.set { it.copy(running = false, camLinked = false, cellLinked = false, tunnel = "끊김") }
        Bus.log("중계 중지")
        locCb?.let { LocationServices.getFusedLocationProviderClient(this).removeLocationUpdates(it) }
        meter.persist()
        tunnel.stop()
        links.stop()
        scope.cancel()
        wake?.let { if (it.isHeld) it.release() }
        instance = null
        super.onDestroy()
    }

    /** 공식 앱처럼 연결 유지 신호를 보내야 카메라가 앱 연결 상태를 유지한다. */
    private suspend fun keepAliveLoop() {
        while (scope.isActive) {
            if (links.camHttp != null) runCatching { api.register(links.camLocalIp) }
            delay(5000)
        }
    }

    private suspend fun gpsLoop() {
        var lastSent = 0L
        while (scope.isActive) {
            if (links.camHttp != null) {
                val r = runCatching { gps.poll() }.getOrNull()
                if (r != null) {
                    r.finished.forEach { Bus.log("클립 완료 감지: $it"); clips.onClipFinished(it) }
                    r.last?.let { fix ->
                        Bus.set { it.copy(camGps = fix, recordingClip = gps.currentClip) }
                        if (fix.ts != lastSent) { lastSent = fix.ts; tunnel.send(gpsJson(fix)) }
                    }
                }
            }
            delay(prefs.gpsPollMs)
        }
    }

    private suspend fun telemetryLoop() {
        var n = 0
        while (scope.isActive) {
            if (links.camHttp != null) {
                val data = JSONObject()
                val short = linkedMapOf<String, String>()
                // 페어링 전에는 대시캠이 모든 상태 요청을 -6677로 거부한다(A810 실측) → 인증 확인용 1건만 보낸다
                val list = if (prefs.camToken.isEmpty()) listOf("getdeviceattr.cgi")
                           else CamApi.TELEMETRY + if (n % 6 == 0) CamApi.SLOW else emptyList()
                for (cgi in list) {
                    val body = runCatching { api.call(cgi) }.getOrNull() ?: continue
                    val j = CamApi.json(body)
                    if (j != null && j.optString("ResultCode") == "-4444") continue   // 이 모델에 없는 명령
                    if (CamApi.needsAuth(body)) continue                              // 인증 필요 → 페어링 루프가 처리
                    data.put(cgi.removeSuffix(".cgi"), j ?: body.take(2000))
                    short[cgi.removeSuffix(".cgi")] = (j?.opt("Result") ?: body).toString().take(160)
                }
                if (data.length() > 0) {
                    tunnel.send(JSONObject().put("t", "telemetry").put("ts", System.currentTimeMillis() / 1000).put("data", data))
                    Bus.set { it.copy(telemetry = short) }
                }
                runCatching { clips.sweepWithList() }
                n++
            }
            delay(prefs.telemetrySec * 1000)
        }
    }

    /** 폰 로그를 5초마다 서버로(관리 UI의 '폰 로그'에서 실시간으로 봄) */
    private suspend fun logLoop() {
        while (scope.isActive) {
            delay(5000)
            val lines = generateSequence { Bus.outbox.poll() }.take(300).toList()
            if (lines.isNotEmpty()) tunnel.send(JSONObject().put("t", "logs").put("lines", org.json.JSONArray(lines)))
        }
    }

    /** 진단 실행(폰 화면 버튼·관리 UI 원격 요청 공통). 결과는 서버로도 보낸다. */
    fun runDiag(source: String): List<DiagItem> {
        Bus.set { it.copy(probing = true) }
        val r = runCatching { Diag.run(prefs, links, api) }.getOrElse { listOf(DiagItem(false, "진단 오류", it.message ?: "")) }
        Bus.set { it.copy(probe = r, probing = false) }
        Bus.log("진단 완료($source): 문제 ${r.count { it.ok == false }}건")
        val items = org.json.JSONArray(r.map { JSONObject().put("ok", it.ok ?: JSONObject.NULL).put("title", it.title).put("detail", it.detail) })
        val live = r.any { it.title == "실시간 영상(RTSP)" && it.ok == true }
        tunnel.send(JSONObject().put("t", "diag").put("ts", System.currentTimeMillis() / 1000).put("source", source).put("items", items)
            .put("paired", prefs.camToken.isNotEmpty()).put("livePath", if (live) prefs.livePath else JSONObject.NULL))
        return r
    }

    /** 서버에 새 앱 버전이 있는지 6시간마다 확인(서버 연결 직후에도 한 번) → 알림 */
    private suspend fun updateLoop() {
        delay(20_000)
        var notified = 0
        while (scope.isActive) {
            val u = runCatching { Updater.check(prefs) }.getOrNull()
            if (u != null && u.versionCode != notified) {
                notified = u.versionCode
                val nm = getSystemService(NotificationManager::class.java)
                nm.createNotificationChannel(NotificationChannel("update", "앱 업데이트", NotificationManager.IMPORTANCE_DEFAULT))
                nm.notify(2, Notification.Builder(this, "update")
                    .setContentTitle("대시픽 새 버전 v${u.versionName}")
                    .setContentText("눌러서 업데이트하세요")
                    .setSmallIcon(android.R.drawable.stat_sys_download_done)
                    .setContentIntent(PendingIntent.getActivity(this, 1, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE))
                    .setAutoCancel(true).build())
            }
            delay(6 * 3600_000L)
        }
    }

    /** 수동(버튼)·자동 페어링이 겹치지 않게 하나만 실행 */
    private val pairLock = kotlinx.coroutines.sync.Mutex()
    suspend fun pairNow(source: String): Boolean {
        if (!pairLock.tryLock()) return false
        return try {
            Bus.log("페어링 시작($source)")
            Bus.set { it.copy(pairing = "대시캠에 연결 승인 요청 중…") }
            api.pair { Bus.log(it) }.also { if (it) tunnel.send(JSONObject().put("t", "hello").put("paired", true).put("app", BuildInfo.VERSION)) }
        } finally { Bus.set { it.copy(pairing = null) }; pairLock.unlock() }
    }

    /**
     * 대시캠이 인증을 요구하면(-6677) 정차 중일 때 자동으로 페어링을 건다.
     * 대시캠이 승인 안내를 띄우면 운전자가 버튼을 눌러야 하므로 주행 중(5 km/h 이상)에는 시작하지 않는다.
     * 실패하면 5분 뒤 다시 시도하고, 대시캠 Wi-Fi가 새로 연결되면 바로 다시 시도한다.
     */
    private suspend fun autoPairLoop() {
        var lastTry = 0L
        var lastCamNet: android.net.Network? = null
        while (scope.isActive) {
            val st = Bus.state.value
            if (links.cam != lastCamNet) { lastCamNet = links.cam; lastTry = 0 }
            val speed = st.phoneGps?.takeIf { System.currentTimeMillis() / 1000 - it.ts < 30 }?.speedKmh
                ?: st.camGps?.takeIf { it.fix }?.speedKmh
            val stopped = speed == null || speed < 5
            if (links.camHttp != null && prefs.camToken.isEmpty() && st.needPair && st.pairing == null &&
                stopped && System.currentTimeMillis() - lastTry > 5 * 60_000) {
                lastTry = System.currentTimeMillis()
                pairNow("자동")
            }
            delay(5000)
        }
    }

    /** 폰 상태(배터리·충전·데이터 사용량·큐)를 30초마다 보고 */
    private suspend fun statusLoop() {
        val bm = getSystemService(BATTERY_SERVICE) as android.os.BatteryManager
        while (scope.isActive) {
            meter.persist()
            val s = Bus.state.value
            tunnel.send(JSONObject().put("t", "status").put("ts", System.currentTimeMillis() / 1000)
                .put("battery", bm.getIntProperty(android.os.BatteryManager.BATTERY_PROPERTY_CAPACITY))
                .put("charging", bm.isCharging)
                .put("upBytesToday", meter.uploadToday).put("tunnelBytesToday", meter.tunnelToday)
                .put("capMb", prefs.dailyCapMb).put("capReached", clips.capReached)
                .put("downloaded", s.downloaded).put("uploaded", s.uploaded).put("queue", s.queue).put("upQueue", clips.uploadPending)
                .put("buffered", tunnel.buffered).put("camLinked", s.camLinked).put("app", BuildInfo.VERSION))
            delay(30_000)
        }
    }

    @SuppressLint("MissingPermission")
    private fun startPhoneGps() {
        val req = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, 1000).setMinUpdateIntervalMillis(1000).build()
        val cb = object : LocationCallback() {
            override fun onLocationResult(res: LocationResult) {
                val l = res.lastLocation ?: return
                val fix = GpsFix("phone", l.time / 1000, true, l.latitude, l.longitude,
                    if (l.hasSpeed()) l.speed * 3.6 else null)
                Bus.set { it.copy(phoneGps = fix) }
                tunnel.send(gpsJson(fix).put("acc", l.accuracy).put("bearing", if (l.hasBearing()) l.bearing else JSONObject.NULL)
                    .put("alt", if (l.hasAltitude()) l.altitude else JSONObject.NULL))
            }
        }
        locCb = cb
        LocationServices.getFusedLocationProviderClient(this).requestLocationUpdates(req, cb, Looper.getMainLooper())
    }

    private fun gpsJson(f: GpsFix) = JSONObject().put("t", "gps").put("src", f.src).put("ts", f.ts).put("fix", f.fix)
        .put("lat", f.lat).put("lon", f.lon).put("kmh", f.speedKmh ?: JSONObject.NULL)
        .put("clip", f.clip ?: JSONObject.NULL).put("raw", f.raw ?: JSONObject.NULL)

    /** 서버에서 온 원격 명령. 허용 목록 밖은 거부. */
    private fun onCmd(o: JSONObject): JSONObject {
        when (o.optString("op")) {
            "diag" -> {
                if (links.camHttp == null) return JSONObject().put("ok", false).put("error", "대시캠 Wi-Fi 미연결")
                val r = runDiag("원격")
                return JSONObject().put("ok", true).put("items", r.size)
            }
            "logs" -> return JSONObject().put("ok", true).put("lines", org.json.JSONArray(Bus.logs.value.take(300)))
            "upload" -> {
                val a = o.optJSONArray("names") ?: org.json.JSONArray()
                val n = clips.requestUpload((0 until a.length()).map { a.getString(it) })
                return JSONObject().put("ok", n > 0).put("queued", n).apply { if (n == 0) put("error", "폰에 해당 클립이 없습니다(공간 정리로 삭제됐을 수 있음)") }
            }
            "inventory" -> { tunnel.send(clips.inventory()); return JSONObject().put("ok", true) }
        }
        val cgi = o.optString("cgi")
        if (cgi !in CamApi.REMOTE_ALLOW) return JSONObject().put("ok", false).put("error", "허용되지 않은 명령: $cgi")
        if (links.camHttp == null) return JSONObject().put("ok", false).put("error", "대시캠 Wi-Fi 미연결")
        val p = o.optJSONObject("params")
        val params = p?.keys()?.asSequence()?.map { it to p.getString(it) }?.toList() ?: emptyList()
        val body = api.call(cgi, params)
        return JSONObject().put("ok", body != null).put("body", CamApi.json(body) ?: body ?: JSONObject.NULL)
    }

    private fun notification(): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel("relay", "대시캠 중계", NotificationManager.IMPORTANCE_LOW))
        val pi = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, "relay")
            .setContentTitle("대시픽 중계 중")
            .setContentText("대시캠 → 폰 → 서버")
            .setSmallIcon(android.R.drawable.presence_video_online)
            .setContentIntent(pi)
            .setOngoing(true)
            .build()
    }
}
