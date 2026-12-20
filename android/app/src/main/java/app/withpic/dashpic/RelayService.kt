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
import android.os.Build
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

class RelayService : Service() {

    companion object {
        /** 백그라운드 시작 제한(Android 12+) 등으로 거부되면 앱을 죽이지 않고 false */
        fun start(ctx: Context): Boolean = try {
            ctx.startForegroundService(Intent(ctx, RelayService::class.java)); true
        } catch (e: Exception) {
            Bus.log("중계 시작 거부됨(${e.javaClass.simpleName}) — 앱을 열어 다시 켜 주세요"); false
        }
        fun stop(ctx: Context) = ctx.stopService(Intent(ctx, RelayService::class.java))
        @Volatile var instance: RelayService? = null; private set
        private const val NOTIF_ID = 1
        const val ACTION_PRESERVE = "app.withpic.dashpic.PRESERVE"
        const val ACTION_SOS_OK = "app.withpic.dashpic.SOS_OK"
        private const val WAKE_MS = 30 * 60_000L
    }

    /** 루프 밖으로 새어 나온 예외도 앱을 죽이지 않고 기록만 한다 */
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO + CoroutineExceptionHandler { _, e ->
        Bus.log("중계 작업 오류: ${e.javaClass.simpleName} ${e.message ?: ""}")
        CrashLog.record("코루틴", e)
    })
    private lateinit var prefs: Prefs
    lateinit var links: Links; private set
    private lateinit var ble: BleWake
    lateinit var api: CamApi; private set
    private lateinit var gps: GpsTail
    lateinit var clips: ClipSync; private set
    lateinit var features: Features; private set
    private lateinit var tunnel: Tunnel
    private lateinit var meter: DataMeter
    @Volatile private var lastCam: Boolean? = null
    private var wake: PowerManager.WakeLock? = null
    @Volatile private var locCb: LocationCallback? = null
    /** 위치 유형으로 포그라운드가 허용됐는지(재부팅 직후 백그라운드 시작이면 false) */
    @Volatile private var locAllowed = false
    /** onStartCommand는 여러 번 불릴 수 있다(앱 열기·QR·재부팅) → 루프는 한 번만 띄운다. 메인 스레드에서만 접근 */
    private var started = false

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
        LanShare.start(prefs) // 차 안 내부망 공유 (서버 설정이 켜면 열림)
        tunnel = Tunnel(prefs, links, meter, ::onCmd)
        clips = ClipSync(this, prefs, api, links, meter) { tunnel.send(it) }
        features = Features(this, prefs, api, links, { clips }) { tunnel.send(it) }
        ble = BleWake(this, prefs, { links.cam != null }, { how -> Bus.log("블루투스로 Wi-Fi 켜기($how) → 대시캠 Wi-Fi 다시 찾기"); links.kick() }) { tunnel.send(it) }
        clips.onDownloaded = { f -> scope.launch { runCatching { features.onClipDownloaded(f) }.onFailure { Bus.log("사람 감지 오류: ${it.message}") } } }
        runCatching {
            getSystemService(NotificationManager::class.java)
                .createNotificationChannel(NotificationChannel("relay", "대시캠 중계", NotificationManager.IMPORTANCE_LOW))
        }
        // 서버에 연결될 때마다: 지난번 앱 오류 보고(보낸 것만 지움) + 폰 보유 클립 목록. 파일을 훑으므로 웹소켓 스레드를 막지 않게 따로 실행
        tunnel.onConnected = { ws ->
            // 서버가 재시작되면 '대시캠 연결' 상태를 잃으므로 붙을 때마다 지금 상태를 다시 알린다(서버 녹화 시작 조건)
            runCatching { ws.send(JSONObject().put("t", "cam").put("online", links.cam != null).put("ts", System.currentTimeMillis() / 1000).toString()) }
            scope.launch {
                CrashLog.drain(this@RelayService) { ts, text ->
                    ws.send(JSONObject().put("t", "crash").put("ts", ts / 1000).put("text", text).toString())
                }
                runCatching { ws.send(clips.inventory().toString()) }   // 폰에만 있는 클립을 서버 목록에 표시
            }
        }
        // 대시캠 Wi-Fi 연결/해제 = 대시캠 전원 켜짐/꺼짐 → 서버가 주차 위치를 고정한다
        links.onChange = {
            val cam = links.cam != null
            if (cam != lastCam && (lastCam != null || cam)) {
                lastCam = cam
                tunnel.send(JSONObject().put("t", "cam").put("online", cam).put("ts", System.currentTimeMillis() / 1000))
            }
            if (cam) runCatching { ble.camLinked() }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // 알림의 '지금 보존'(운전 중 한 번 누르기). 이미 실행 중일 때만
        if (intent?.action == ACTION_SOS_OK) {
            if (started) runCatching { features.sosOk() }
            return START_STICKY
        }
        if (intent?.action == ACTION_PRESERVE) {
            if (started) scope.launch { runCatching { features.preserve("알림") }.onFailure { Bus.log("지금 보존 오류: ${it.message}") } }
            else stopSelf()
            return START_STICKY
        }
        // startForegroundService()로 불렸으면 이미 실행 중이어도 startForeground를 다시 불러야 한다(안 부르면 시스템이 앱을 종료).
        // 앱을 연 뒤의 재호출이면 위치 유형도 허용되므로, 재부팅 직후 위치 없이 시작했던 경우 여기서 폰 GPS가 켜진다.
        val loc = goForeground()
        if (loc == null) {
            if (!started) { stopSelf(); return START_NOT_STICKY }
            return START_STICKY
        }
        if (started) {
            if (loc && prefs.phoneGps && locCb == null) startPhoneGps()
            else if (!loc && locCb != null) stopPhoneGps()      // 위치 유형을 잃었으면 폰 GPS 중지
            return START_STICKY
        }
        started = true
        holdWake()
        Bus.set { it.copy(running = true, paired = prefs.camToken.isNotEmpty()) }
        Bus.log(if (intent == null) "중계 시작(시스템 재시작)" else "중계 시작")

        links.start()
        runCatching { ble.start() }.onFailure { Bus.log("블루투스 시작 오류: ${it.message}") }
        keep("터널") { tunnel.run() }
        keep("다운로드") { clips.downloadLoop() }
        keep("업로드") { clips.uploadLoop() }
        keep("연결 유지") { keepAliveLoop() }
        keep("GPS") { gpsLoop() }
        keep("상태값") { telemetryLoop() }
        keep("상태 보고") { statusLoop() }
        keep("서버 장애 감시") { watchLoop() }
        keep("자동 페어링") { autoPairLoop() }
        keep("업데이트 확인") { updateLoop() }
        keep("로그 전송") { logLoop() }
        keep("알림") { notifyLoop() }
        keep("기능") { features.loop() }
        keep("경량본·타임랩스 업로드") { clips.sideLoop() }
        syncMediaKeys()
        if (loc && prefs.phoneGps) startPhoneGps()
        scope.launch { runCatching { clips.resumeBacklog() }.onFailure { Bus.log("업로드 대기열 복구 오류: ${it.message}") } }
        return START_STICKY
    }

    /**
     * 포그라운드 전환. true = 위치 포함, false = connectedDevice만, null = 전환 실패(백그라운드 시작 금지 등).
     * connectedDevice: 대시캠(외부 기기)과 계속 통신 — dataSync는 Android 15에서 하루 6시간 제한이 있어 쓰지 않는다.
     * 재부팅 직후처럼 백그라운드에서 시작되면 위치 유형이 거부될 수 있다 → 그때는 위치 없이 시작(대시캠 GPS는 그대로 받음)
     */
    private fun goForeground(): Boolean? {
        val hasLoc = checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val n = notification(statusTitle(), statusText())
        if (hasLoc) {
            try {
                startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE or ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
                locAllowed = true
                return true
            } catch (_: Exception) { }
        }
        return try {
            startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE)
            if (hasLoc && !locAllowed) Bus.log("폰 GPS 없이 시작(백그라운드 시작) — 앱을 한 번 열면 폰 GPS도 켜집니다")
            locAllowed = false
            false
        } catch (e: Exception) {
            Bus.log("포그라운드 전환 실패: ${e.javaClass.simpleName} ${e.message ?: ""}")
            CrashLog.record("startForeground", e)
            null
        }
    }

    /** 영구 웨이크락 대신 30분 제한으로 잡고 상태 보고(30초)마다 갱신 — 루프가 멈추거나 비정상 종료돼도 배터리를 계속 붙잡지 않음 */
    private fun holdWake() {
        runCatching {
            val w = wake ?: (getSystemService(POWER_SERVICE) as PowerManager)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "dashpic:relay").apply { setReferenceCounted(false) }.also { wake = it }
            w.acquire(WAKE_MS)
        }
    }

    /** 루프 하나가 예외로 죽어도 다른 루프·서비스는 계속 — 기록하고 잠시 뒤 그 루프만 다시 시작 */
    private fun keep(name: String, body: suspend () -> Unit) = scope.launch {
        var backoff = 2000L
        while (isActive) {
            try { body(); break }
            catch (e: CancellationException) { throw e }
            catch (e: Throwable) {
                Bus.log("$name 루프 오류 — ${backoff / 1000}초 뒤 다시 시작: ${e.javaClass.simpleName} ${e.message ?: ""}")
                CrashLog.record("$name 루프", e)
                delay(backoff); backoff = minOf(backoff * 2, 60_000L)
            }
        }
    }

    /** Android 15: 시간 제한이 있는 유형으로 실행된 경우 시스템이 부른다(connectedDevice엔 없음). 몇 초 안에 멈추지 않으면 앱이 종료되므로 정리. */
    override fun onTimeout(startId: Int, fgsType: Int) {
        Bus.log("포그라운드 시간 제한 도달(유형 $fgsType) — 중계 중지")
        stopSelf()
    }

    // ---------- 4차 1: 블루투스 리모컨·미디어 버튼 ----------
    private var keys: MediaKeys? = null
    private fun beep() = runCatching { android.media.ToneGenerator(android.media.AudioManager.STREAM_NOTIFICATION, 90).startTone(android.media.ToneGenerator.TONE_PROP_ACK, 250) }
    /** 설정에 맞춰 켜고 끈다(메인 스레드) */
    private fun syncMediaKeys() {
        android.os.Handler(mainLooper).post {
            if (prefs.fMediaKeys && keys == null) {
                keys = runCatching { MediaKeys(this, { beep(); scope.launch { features.preserve("버튼") } }, { beep(); scope.launch { features.snapshot("버튼") } }).also { it.active = true } }
                    .onFailure { Bus.log("미디어 버튼 세션 실패: ${it.message}") }.getOrNull()
            } else if (!prefs.fMediaKeys && keys != null) { keys?.release(); keys = null }
        }
    }

    override fun onDestroy() {
        LanShare.stop()
        keys?.release(); keys = null
        if (started) Bus.set { it.copy(running = false, camLinked = false, cellLinked = false, tunnel = "끊김") }
        started = false
        Bus.log("중계 중지")
        stopPhoneGps()
        runCatching { meter.persist() }
        runCatching { tunnel.stop() }
        runCatching { ble.stop() }
        runCatching { links.stop() }
        scope.cancel()
        wake?.let { w -> runCatching { if (w.isHeld) w.release() } }
        wake = null
        if (instance === this) instance = null
        super.onDestroy()
    }

    /** 공식 앱처럼 연결 유지 신호를 보내야 카메라가 앱 연결 상태를 유지한다. */
    private suspend fun keepAliveLoop() {
        var n = 0
        var liveOnFor: String? = null
        while (scope.isActive) {
            if (links.camHttp != null) {
                runCatching { api.register(links.camLocalIp) }
                // 페어링된 상태면 대시캠의 원격 라이브(RTSP /livestream/12·13)를 켜 둔다 — 토큰이 바뀌면 즉시, 아니면 1분마다
                val tok = prefs.camToken
                if (tok.isNotEmpty() && (liveOnFor != tok || n % 12 == 0)) {
                    val r = runCatching { api.enableLive(true) }.getOrNull()
                    if (liveOnFor != tok) Bus.log("원격 라이브 켜기: ${r?.take(120) ?: "응답 없음"}")
                    liveOnFor = tok
                }
                n++
            } else liveOnFor = null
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
                val full = linkedMapOf<String, String>()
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
                    full[cgi.removeSuffix(".cgi")] = (j?.opt("Result") ?: body).toString().take(4000)
                }
                if (data.length() > 0) {
                    tunnel.send(JSONObject().put("t", "telemetry").put("ts", System.currentTimeMillis() / 1000).put("data", data))
                    Bus.set { it.copy(telemetry = short, telemetryFull = it.telemetryFull + full) }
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
            .put("paired", prefs.camToken.isNotEmpty()).put("livePath", if (live) prefs.livePath else JSONObject.NULL)
            .put("livePath2", if (live && prefs.livePathRear.isNotEmpty()) prefs.livePathRear else JSONObject.NULL))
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

    /**
     * 5차 3 서버 장애 감시: VM이 죽으면 서버는 알림을 못 보낸다 → 폰이 LTE로 서버를 확인하고 ntfy로 직접 알린다.
     * 폰의 LTE 자체가 안 되면(ntfy도 못 보냄) 조용히 기다린다.
     */
    private suspend fun watchLoop() {
        var downSince: Long? = null
        while (scope.isActive) {
            delay(60_000)
            val now = System.currentTimeMillis()
            val up = Bus.state.value.tunnel == "연결됨"
            if (up) downSince = null else if (downSince == null) downSince = now
            val target = prefs.watchNtfy
            val http = links.cellHttp
            if (target.isEmpty() || http == null || prefs.serverUrl.isEmpty()) continue
            // 터널이 살아 있으면 서버도 산 것. 끊겼을 때만 /healthz로 확인
            val health: Boolean? = if (up) true else if (downSince != null && now - downSince >= prefs.watchAfterMin * 60_000) withContext(Dispatchers.IO) {
                runCatching {
                    http.newCall(okhttp3.Request.Builder().url(prefs.serverUrl.trimEnd('/') + "/healthz").build()).execute().use { it.isSuccessful }
                }.getOrDefault(false)
            } else null
            when (ServiceLogic.watchStep(downSince, now, prefs.watchAfterMin, health, prefs.watchAlerted)) {
                "alert" -> {
                    val mins = (now - (downSince ?: now)) / 60_000
                    if (ntfy(http, target, "대시픽 서버 응답 없음", "폰이 ${mins}분째 서버(${prefs.serverUrl})에 닿지 못합니다. VM·인터넷·Cloudflare 터널을 확인하세요. 대시캠 녹화와 폰 저장은 계속됩니다.", "5", "rotating_light")) {
                        prefs.watchAlerted = now; Bus.log("서버 불통 ${mins}분 — 폰이 직접 알림 보냄")
                    }
                }
                "recovered" -> {
                    if (ntfy(http, target, "대시픽 서버 복구", "서버에 다시 연결되었습니다.", "3", "white_check_mark")) prefs.watchAlerted = 0
                    else prefs.watchAlerted = 0
                }
            }
        }
    }

    private suspend fun ntfy(http: okhttp3.OkHttpClient, url: String, title: String, body: String, prio: String, tags: String): Boolean = withContext(Dispatchers.IO) {
        runCatching {
            // 한글 제목은 헤더 대신 쿼리 매개변수로(ntfy가 지원, 헤더는 ASCII만)
            val q = "title=" + java.net.URLEncoder.encode(title, "UTF-8") + "&priority=$prio&tags=$tags"
            val b = okhttp3.Request.Builder().url(url + (if ('?' in url) "&" else "?") + q).post(body.toByteArray().toRequestBody(null))
            if (prefs.watchNtfyToken.isNotEmpty()) b.header("Authorization", "Bearer ${prefs.watchNtfyToken}")
            http.newCall(b.build()).execute().use { it.isSuccessful }
        }.getOrDefault(false)
    }

    /** 폰 상태(배터리·충전·데이터 사용량·큐)를 30초마다 보고 */
    private suspend fun statusLoop() {
        val bm = getSystemService(BATTERY_SERVICE) as android.os.BatteryManager
        while (scope.isActive) {
            meter.persist()
            holdWake()   // 웨이크락 제한 시간 갱신
            syncMediaKeys()
            // 서버 설정(phoneGps)이 바뀌면 다시 시작하지 않아도 반영
            if (prefs.phoneGps && locAllowed && locCb == null) startPhoneGps()
            else if (!prefs.phoneGps && locCb != null) stopPhoneGps()
            // 5차 2 월 데이터 예산
            meter.refreshOs()
            val month = meter.monthTotal
            val stage = ServiceLogic.dataStage(month, prefs.monthBudgetMb)
            if (stage != prefs.dataStage) {
                val prev = prefs.dataStage
                prefs.dataStage = stage
                clips.onStageChanged(stage)
                val title = "데이터 예산: ${ServiceLogic.stageText(stage)}"
                Bus.log("$title (이번 달 ${month / 1_000_000}MB / ${prefs.monthBudgetMb}MB, 이전 $prev)")
                tunnel.send(JSONObject().put("t", "feature").put("kind", "data").put("title", title)
                    .put("detail", "이번 달 ${month / 1_000_000}MB / 예산 ${prefs.monthBudgetMb}MB").put("level", if (stage == "normal") "info" else "warn")
                    .put("silent", stage == "normal").put("ts", System.currentTimeMillis() / 1000))
            }
            Bus.set { it.copy(feat = it.feat.copy(data = "이번 달 ${month / 1_000_000}MB" + (if (prefs.monthBudgetMb > 0) " / ${prefs.monthBudgetMb}MB · ${ServiceLogic.stageText(stage)}" else ""))) }
            val s = Bus.state.value
            tunnel.send(JSONObject().put("t", "status").put("ts", System.currentTimeMillis() / 1000)
                .put("monthUp", meter.uploadMonth).put("monthTun", meter.tunnelMonth).put("monthOs", meter.osMonth).put("monthBytes", month)
                .put("monthBudgetMb", prefs.monthBudgetMb).put("dataStage", stage).put("day", ServiceLogic.kstDay(System.currentTimeMillis()))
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
        if (locCb != null) return
        val req = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, 1000).setMinUpdateIntervalMillis(1000).build()
        val cb = object : LocationCallback() {
            override fun onLocationResult(res: LocationResult) {
                val l = res.lastLocation ?: return
                runCatching {
                    val fix = GpsFix("phone", l.time / 1000, true, l.latitude, l.longitude,
                        if (l.hasSpeed()) l.speed * 3.6 else null)
                    Bus.set { it.copy(phoneGps = fix) }
                    tunnel.send(gpsJson(fix).put("acc", l.accuracy.toDouble()).put("bearing", if (l.hasBearing()) l.bearing.toDouble() else JSONObject.NULL)
                        .put("alt", if (l.hasAltitude()) l.altitude else JSONObject.NULL))
                }
            }
        }
        // 권한이 도중에 회수되면 SecurityException → 앱이 죽지 않게
        runCatching { LocationServices.getFusedLocationProviderClient(this).requestLocationUpdates(req, cb, Looper.getMainLooper()) }
            .onSuccess { locCb = cb }
            .onFailure { Bus.log("폰 GPS 시작 실패: ${it.message}") }
    }

    private fun stopPhoneGps() {
        val cb = locCb ?: return
        locCb = null
        runCatching { LocationServices.getFusedLocationProviderClient(this).removeLocationUpdates(cb) }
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
            "uploadAt" -> {
                if (links.camHttp == null) return JSONObject().put("ok", false).put("error", "대시캠 Wi-Fi 미연결")
                val name = clips.requestAt(o.optLong("ts"), o.optBoolean("rear"), o.optBoolean("lite"))
                return if (name != null) JSONObject().put("ok", true).put("name", name)
                else JSONObject().put("ok", false).put("error", "그 시각 원본이 대시캠에 없습니다(루프 녹화로 지워졌을 수 있음)")
            }
            "cutAt" -> {     // 번호판 다시 읽기: 그 시각 4K 원본 ±1.5초만 잘라 올림
                if (links.camHttp == null) return JSONObject().put("ok", false).put("error", "대시캠 Wi-Fi 미연결")
                val name = clips.requestCut(o.optLong("ts"), o.optBoolean("rear"))
                return if (name != null) JSONObject().put("ok", true).put("name", name)
                else JSONObject().put("ok", false).put("error", "그 시각 원본이 대시캠에 없습니다(루프 녹화로 지워졌을 수 있음)")
            }
            "upload" -> {
                val a = o.optJSONArray("names") ?: org.json.JSONArray()
                val n = clips.requestUpload((0 until a.length()).map { a.getString(it) })
                return JSONObject().put("ok", n > 0).put("queued", n).apply { if (n == 0) put("error", "폰에도 대시캠에도 해당 클립이 없습니다(대시캠 미연결이거나 지워짐)") }
            }
            "inventory" -> { tunnel.send(clips.inventory()); return JSONObject().put("ok", true) }
            "snapshot", "live", "clock", "adas", "parking", "quiet", "preserve", "record", "edog", "restore", "cfgbackup",
            "sostest", "homebackup", "timelapse", "blurscan" ->
                return kotlinx.coroutines.runBlocking { features.onRemote(o.optString("op"), o) } ?: JSONObject().put("ok", false)
        }
        val cgi = o.optString("cgi")
        if (cgi !in CamApi.REMOTE_ALLOW) return JSONObject().put("ok", false).put("error", "허용되지 않은 명령: $cgi")
        if (links.camHttp == null) return JSONObject().put("ok", false).put("error", "대시캠 Wi-Fi 미연결")
        val p = o.optJSONObject("params")
        val params = p?.keys()?.asSequence()?.map { it to p.getString(it) }?.toList() ?: emptyList()
        val body = api.call(cgi, params)
        return JSONObject().put("ok", body != null).put("body", CamApi.json(body) ?: body ?: JSONObject.NULL)
    }

    // ---------- 상시 알림 ----------

    private fun statusTitle(): String {
        val s = Bus.state.value
        return when {
            !s.camLinked -> "대시픽 · 대시캠 찾는 중"
            s.tunnel != "연결됨" -> "대시픽 · 서버 연결 대기"
            clips.capReached -> "대시픽 · 오늘 업로드 한도 도달"
            else -> "대시픽 중계 중"
        }
    }

    private fun statusText(): String {
        val s = Bus.state.value
        return ServiceLogic.statusLine(s.downloaded, s.uploaded, s.queue + clips.uploadPending)
    }

    /** 알림에 실시간 상태(받음·올림·대기)를 표시. 바뀌었을 때만, 최대 10초에 한 번 갱신 */
    private suspend fun notifyLoop() {
        val nm = getSystemService(NotificationManager::class.java)
        var last: String? = null
        var lastAt = 0L
        while (scope.isActive) {
            delay(3000)
            val title = statusTitle()
            val text = statusText()
            val key = title + "\n" + text
            val now = SystemClock.elapsedRealtime()
            if (ServiceLogic.shouldRefresh(last, key, lastAt, now)) {
                last = key; lastAt = now
                runCatching { nm.notify(NOTIF_ID, notification(title, text)) }   // 알림 권한이 없으면 표시되지 않을 뿐 오류 아님
                val f = Bus.state.value.feat
                DashWidget.refresh(this, title.removePrefix("대시픽 · ") + " · " + text + (f.rec?.let { "\n$it" } ?: ""))
            }
        }
    }

    private fun notification(title: String, text: String): Notification {
        val pi = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val b = Notification.Builder(this, "relay")
            .setContentTitle(title)
            .setContentText(text)
            .setSmallIcon(android.R.drawable.presence_video_online)
            .setContentIntent(pi)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_SERVICE)
            .addAction(Notification.Action.Builder(android.graphics.drawable.Icon.createWithResource(this, android.R.drawable.ic_menu_save), "지금 보존",
                PendingIntent.getService(this, 3, Intent(this, RelayService::class.java).setAction(ACTION_PRESERVE), PendingIntent.FLAG_IMMUTABLE)).build())
        if (Build.VERSION.SDK_INT >= 31) b.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        return b.build()
    }
}
