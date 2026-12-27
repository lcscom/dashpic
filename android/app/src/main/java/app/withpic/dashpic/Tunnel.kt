package app.withpic.dashpic

import android.net.Network
import android.os.SystemClock
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONArray
import org.json.JSONObject
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 서버와의 상시 연결(WebSocket over LTE).
 *  - 텍스트 프레임: JSON 텔레메트리/GPS/클립 알림(폰→서버), 원격 명령(서버→폰)
 *  - 바이너리 프레임: TCP 다중화 터널. 서버가 "카메라 554(RTSP)/80(HTTP) 열어줘"라고 하면
 *    폰이 카메라 Wi-Fi 소켓을 열고 바이트를 그대로 중계한다. → 서버의 MediaMTX가 카메라 RTSP를 직접 당겨
 *    HLS로 변환하므로, 폰은 디코딩 없이 파이프 역할만 한다(배터리·발열 최소).
 *  프레임: [type:1][id:4 BE][payload]  type 1=OPEN(payload=포트) 2=DATA 3=CLOSE 4=OPEN_OK 5=OPEN_FAIL
 *
 * 안정성:
 *  - 연결 시도마다 Conn 객체를 새로 만든다(콜백이 newWebSocket 반환보다 먼저 와도 상태가 꼬이지 않음).
 *  - 재연결은 지수 백오프+지터(최대 60초). 60초 이상 유지된 연결이 끊겼을 때만 백오프를 초기화.
 *  - 생존 확인: OkHttp ping 20초(Links.cellWs), 연결 시도 20초 초과 시 포기, LTE 망이 바뀌면 옛 연결을 끊고 새 망으로.
 *  - 터널 스트림: 카메라 쓰기는 스트림별 쓰기 스레드(WebSocket 수신 스레드를 막지 않음), 읽기 무응답 2분이면 닫음,
 *    어느 쪽이 닫혀도 한 번만 정리하고 상대에게 CLOSE를 알린다. 대시캠 Wi-Fi가 바뀌면 그 망의 스트림은 모두 닫는다.
 *  - 오프라인 버퍼는 개수·크기 상한, 재전송은 작은 묶음 + 송신 대기열 역압(OkHttp는 16MB를 넘으면 연결을 끊는다).
 */
class Tunnel(
    private val prefs: Prefs,
    private val links: Links,
    private val meter: DataMeter,
    private val onCmd: (JSONObject) -> JSONObject,
) {
    companion object {
        /** OkHttp 송신 대기열이 이보다 크면 텍스트는 버퍼에 쌓는다(16MB에서 OkHttp가 연결을 닫음) */
        private const val SEND_QUEUE_MAX = 8L shl 20
        /** 터널 읽기 역압 기준 */
        private const val TUNNEL_BACKPRESSURE = 4L shl 20
        private const val FLUSH_QUEUE_MAX = 1L shl 20
        private const val BATCH_MAX_CHARS = 256 * 1024
        private const val MAX_STREAMS = 16
        private const val STREAM_IDLE_MS = 120_000
        private const val CONNECT_TIMEOUT_MS = 20_000L
        private const val STABLE_MS = 60_000L
    }

    /** LTE가 끊긴 동안(터널·지하주차장) 위치·클립·카메라 상태를 쌓아 두었다가 재연결 시 batch로 보낸다. */
    private val buffer = ArrayDeque<String>()
    private var bufferChars = 0L
    private val bufferMax = 20_000
    private val bufferMaxChars = 8L shl 20
    private val bufferTypes = setOf("gps", "clip", "cam", "logs", "diag", "crash")
    /** 연결될 때마다 실행(쌓인 오류 보고·최근 로그 전송 등) */
    var onConnected: (WebSocket) -> Unit = {}
    /** 서버의 소리 안내(글, 급함) */
    var onSay: (String, Boolean) -> Unit = { _, _ -> }
    val buffered: Int get() = synchronized(buffer) { buffer.size }

    private val allowedPorts = setOf(80, 554)
    @Volatile private var conn: Conn? = null
    private val streams = ConcurrentHashMap<Int, Stream>()
    private val flushing = AtomicBoolean(false)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO + CoroutineExceptionHandler { _, e ->
        Bus.log("터널 작업 오류: ${e.javaClass.simpleName} ${e.message ?: ""}")
    })

    /** 지금 보낼 수 있는(열린) WebSocket */
    private val openWs: WebSocket? get() = conn?.takeIf { it.open && !it.dead }?.ws

    fun send(o: JSONObject) {
        val text = o.toString()
        val w = openWs
        if (w != null && w.queueSize() < SEND_QUEUE_MAX && w.send(text)) return
        if (o.optString("t") !in bufferTypes) return
        synchronized(buffer) {
            buffer.addLast(text); bufferChars += text.length
            while (buffer.isNotEmpty() && (buffer.size > bufferMax || bufferChars > bufferMaxChars)) {
                bufferChars -= buffer.removeFirst().length   // 가장 오래된 것부터 버림
            }
        }
    }

    /** 쌓인 메시지를 작은 묶음으로 보낸다. 송신 대기열이 차 있으면 기다린다. 동시에 하나만 실행. */
    private suspend fun flush(c: Conn) {
        if (!flushing.compareAndSet(false, true)) return
        var sent = 0
        try {
            while (c.open && !c.dead) {
                val w = c.ws ?: break
                if (w.queueSize() > FLUSH_QUEUE_MAX) { delay(200); continue }
                val chunk = synchronized(buffer) {
                    val l = ArrayList<String>()
                    var chars = 0
                    while (buffer.isNotEmpty() && l.size < 300 && (l.isEmpty() || chars + buffer.first().length <= BATCH_MAX_CHARS)) {
                        val s = buffer.removeFirst()
                        bufferChars -= s.length; chars += s.length; l += s
                    }
                    l
                }
                if (chunk.isEmpty()) break
                val batch = JSONArray()
                chunk.forEach { s -> runCatching { JSONObject(s) }.getOrNull()?.let { batch.put(it) } }
                if (!w.send(JSONObject().put("t", "batch").put("items", batch).toString())) {
                    synchronized(buffer) { chunk.asReversed().forEach { buffer.addFirst(it); bufferChars += it.length } }
                    break
                }
                sent += chunk.size
            }
        } finally {
            flushing.set(false)
        }
        if (sent > 0) Bus.log("오프라인 동안 쌓인 ${sent}건 전송")
    }

    fun stop() {
        val c = conn
        conn = null
        c?.let { it.dead = true; it.open = false; it.ws?.close(1000, "stop") }
        closeStreams { true }
        scope.cancel()
    }

    suspend fun run() {
        var attempt = 0
        while (scope.isActive) {
            val c = conn
            if (c != null && !c.dead) {
                val now = SystemClock.elapsedRealtime()
                when {
                    // LTE 망이 바뀌었거나 사라짐 → 옛 망의 연결은 버린다(새 망으로 다시 연결)
                    c.net != links.cell -> c.kill("LTE 망 변경")
                    // 연결 시도가 응답 없이 오래 걸림
                    !c.open && now - c.startedAt > CONNECT_TIMEOUT_MS -> c.kill("연결 시간 초과")
                    else -> {
                        if (c.open && now - c.openedAt > STABLE_MS) attempt = 0
                        if (c.open && buffered > 0 && !flushing.get()) scope.launch { flush(c) }
                    }
                }
                closeStreams { it.net != links.cam }   // 대시캠 Wi-Fi가 끊기거나 바뀐 스트림 정리
                delay(2000)
                continue
            }
            val http = links.cellWs
            val token = prefs.agentToken
            if (http == null || token.isEmpty()) { delay(3000); continue }
            if (attempt > 0) {
                delay(Proto.backoffMs(attempt - 1, 2_000, 60_000, Math.random()))
                if (links.cellWs !== http) continue   // 기다리는 동안 망이 바뀜
            }
            attempt++
            val url = prefs.serverUrl.trimEnd('/').replaceFirst("http", "ws") + "/agent"
            val req = runCatching { Request.Builder().url(url).header("Authorization", "Bearer $token").build() }.getOrNull()
            if (req == null) {
                Bus.log("서버 주소가 올바르지 않음: $url")
                delay(30_000)
                continue
            }
            val nc = Conn(links.cell)
            conn = nc
            Bus.set { it.copy(tunnel = "연결 중") }
            val w = runCatching { http.newWebSocket(req, nc) }.getOrNull()
            if (w == null) { nc.dead = true; conn = null; continue }
            if (nc.ws == null) nc.ws = w
        }
    }

    private fun frame(type: Int, id: Int, payload: ByteArray = ByteArray(0), off: Int = 0, len: Int = payload.size): ByteString =
        Proto.frame(type, id, payload, off, len).toByteString()

    /** 관리 UI의 '폰 동작' 설정을 적용(서버가 연결 시·변경 시 보냄) */
    private fun applyConfig(o: JSONObject) {
        val before = listOf(prefs.uploadPolicy, prefs.dailyCapMb, prefs.uploadRearOnNormal, prefs.downloadNormal, prefs.maxLocalGb, prefs.phoneGps, prefs.telemetrySec, prefs.syncLatest, prefs.syncOriginal, prefs.syncRear, prefs.syncFront)
        o.optString("uploadPolicy").takeIf { it in setOf("events", "all", "none") }?.let { prefs.uploadPolicy = it }
        if (o.has("dailyCapMb")) prefs.dailyCapMb = o.optLong("dailyCapMb", prefs.dailyCapMb).coerceAtLeast(0)
        if (o.has("uploadRearOnNormal")) prefs.uploadRearOnNormal = o.optBoolean("uploadRearOnNormal")
        if (o.has("downloadNormal")) prefs.downloadNormal = o.optBoolean("downloadNormal")
        if (o.has("syncLatest")) prefs.syncLatest = o.optBoolean("syncLatest")
        if (o.has("syncOriginal")) prefs.syncOriginal = o.optBoolean("syncOriginal")
        if (o.has("syncRear")) prefs.syncRear = o.optBoolean("syncRear")
        prefs.syncFront = o.optBoolean("syncFront", true)
        if (o.has("syncBacklogHours")) prefs.syncBacklogHours = o.optLong("syncBacklogHours", 3).coerceIn(0, 48)
        if (o.has("maxLocalGb")) prefs.maxLocalGb = o.optLong("maxLocalGb", prefs.maxLocalGb).coerceAtLeast(1)
        if (o.has("phoneGps")) prefs.phoneGps = o.optBoolean("phoneGps")
        if (o.has("telemetrySec")) prefs.telemetrySec = o.optLong("telemetrySec", prefs.telemetrySec).coerceIn(3, 600)
        if (o.has("monthBudgetMb")) prefs.monthBudgetMb = o.optLong("monthBudgetMb", 0).coerceIn(0, 10_000_000)
        // 3 서버 장애 감시: 서버가 닿지 않으면 폰이 직접 알릴 곳
        if (o.has("watchNtfy")) prefs.watchNtfy = o.optString("watchNtfy").take(300).takeIf { it.isEmpty() || it.startsWith("https://") || it.startsWith("http://") } ?: ""
        if (o.has("watchNtfyToken")) prefs.watchNtfyToken = o.optString("watchNtfyToken").take(200)
        if (o.has("watchAfterMin")) prefs.watchAfterMin = o.optLong("watchAfterMin", 10).coerceIn(3, 240)
        if (o.has("bleWake")) prefs.bleWake = o.optBoolean("bleWake", true)
        if (o.has("bleWakeSteps")) o.optString("bleWakeSteps").take(4000).let { s -> if (s.isBlank() || BleLogic.parseOrNull(s) != null) { if (s != prefs.bleWakeSteps) Bus.log("블루투스 Wi-Fi 켜는 명령 갱신(${BleLogic.parseOrNull(s)?.size ?: 0}단계)"); prefs.bleWakeSteps = s } }
        if (o.has("bleName")) prefs.bleName = o.optString("bleName").take(200)
        // 차 안 내부망 공유 (키는 서버 관리 → 외부 앱 연동의 공유 키)
        if (o.has("lanShare")) prefs.lanShare = o.optBoolean("lanShare")
        if (o.has("lanPort")) prefs.lanPort = o.optLong("lanPort", 8554).coerceIn(1024, 65535)
        if (o.has("lanKey")) o.optString("lanKey").let { k -> if (k.isEmpty() || Regex("^[A-Za-z0-9_-]{16,80}$").matches(k)) prefs.lanKey = k }
        o.optString("livePath").takeIf { Regex("^/[\\w./-]{0,99}$").matches(it) }?.let { prefs.lanFront = it } // 공유 주소 /front → 대시캠 경로 (서버의 전방·후방 경로와 같게)
        o.optString("livePath2").takeIf { Regex("^/[\\w./-]{0,99}$").matches(it) }?.let { prefs.lanRear = it }
        o.optJSONObject("features")?.let { applyFeatures(it) }
        prefs.managed = true
        val after = listOf(prefs.uploadPolicy, prefs.dailyCapMb, prefs.uploadRearOnNormal, prefs.downloadNormal, prefs.maxLocalGb, prefs.phoneGps, prefs.telemetrySec, prefs.syncLatest, prefs.syncOriginal, prefs.syncRear, prefs.syncFront)
        if (before != after) { Bus.log("서버 설정 적용: 업로드 ${prefs.uploadPolicy}, 한도 ${prefs.dailyCapMb}MB"); Bus.set { it.copy(toast = "관리자 설정이 적용되었습니다") } }
    }

    /** 기능 설정(서버 관리 UI → 폰 동작 → 기능) */
    private fun applyFeatures(f: JSONObject) {
        fun b(k: String, set: (Boolean) -> Unit) { if (f.has(k)) set(f.optBoolean(k)) }
        fun l(k: String, lo: Long, hi: Long, set: (Long) -> Unit) { if (f.has(k)) set(f.optLong(k).coerceIn(lo, hi)) }
        fun s(k: String, set: (String) -> Unit) { if (f.has(k)) set(f.optString(k).take(2000)) }
        b("autoTime") { prefs.fAutoTime = it }
        b("adasAuto") { prefs.fAdasAuto = it }
        l("adasHighKmh", 40, 200) { prefs.fAdasHighKmh = it }
        l("adasCityKmh", 10, 120) { prefs.fAdasCityKmh = it }
        s("peopleAdas") { prefs.fPeopleAdas = if (it in setOf("on", "off")) it else "" }
        b("quiet") { prefs.fQuiet = it }
        l("quietStart", 0, 23) { prefs.fQuietStart = it }
        l("quietEnd", 0, 23) { prefs.fQuietEnd = it }
        s("quietZones") { prefs.fQuietZones = it }
        b("parkGuard") { prefs.fParkGuard = it }
        s("parkSens") { prefs.fParkSens = it.filter(Char::isLetterOrDigit).take(8) }
        s("parkVoltage") { prefs.fParkVoltage = it.filter { c -> c.isDigit() || c == '.' }.take(8) }
        l("tpmsLow", 0, 1000) { prefs.fTpmsLow = it }
        l("tpmsHigh", 0, 1000) { prefs.fTpmsHigh = it }
        l("tpmsTemp", 0, 200) { prefs.fTpmsTemp = it }
        b("personClips") { prefs.fPersonClips = it }
        l("personSnapSec", 0, 3600) { prefs.fPersonSnapSec = it }
        l("personScore", 20, 95) { prefs.fPersonScore = it }
        b("recHealth") { prefs.fRecHealth = it }
        b("approachVehicles") { prefs.fApproachVehicles = it }
        l("parkMaxHours", 0, 168) { prefs.fParkMaxHours = it }
        s("lowVolt") { prefs.fLowVolt = it.filter { c -> c.isDigit() || c == '.' }.take(5) }
        b("camGps") { prefs.fCamGps = it }
        b("cfgWatch") { prefs.fCfgWatch = it }
        b("parkSpot") { prefs.fParkSpot = it }
        b("parkCheck") { prefs.fParkCheck = it }
        b("parkImpactSnap") { prefs.fParkImpactSnap = it }
        b("motion") { prefs.fMotion = it }
        l("motionSec", 15, 600) { prefs.fMotionSec = it }
        l("motionPct", 1, 50) { prefs.fMotionPct = it }
        s("motionRoi") { prefs.fMotionRoi = if (it in setOf("all", "bottom", "center", "left", "right")) it else "bottom" }
        l("loiterSec", 20, 600) { prefs.fLoiterSec = it }
        b("motionClips") { prefs.fMotionClips = it }
        b("mediaKeys") { prefs.fMediaKeys = it }
        b("liteUpload") { prefs.fLiteUpload = it }
        b("homeBackup") { prefs.fHomeBackup = it }
        b("sos") { prefs.fSos = it }
        l("sosMinKmh", 10, 120) { prefs.fSosMinKmh = it }
        l("sosStopSec", 60, 900) { prefs.fSosStopSec = it }
        b("timelapseAuto") { prefs.fTimelapseAuto = it }
        l("tlEverySec", 2, 60) { prefs.fTlEverySec = it }
        if (f.has("profiles")) prefs.fProfiles = f.optString("profiles").take(20_000)
        s("homeZones") { prefs.fHomeZones = it }
    }

    private fun closeStreams(pred: (Stream) -> Boolean) {
        streams.values.filter(pred).forEach { it.finish(notify = true) }
    }

    /** 서버 연결 한 번(시도마다 새로 만든다) */
    private inner class Conn(val net: Network?) : WebSocketListener() {
        @Volatile var ws: WebSocket? = null
        @Volatile var open = false
        @Volatile var dead = false
        val startedAt = SystemClock.elapsedRealtime()
        @Volatile var openedAt = 0L

        fun kill(why: String) {
            ws?.cancel()
            gone(why)
        }

        override fun onOpen(webSocket: WebSocket, response: Response) {
            if (dead || conn !== this) { webSocket.cancel(); return }
            ws = webSocket
            openedAt = SystemClock.elapsedRealtime()
            open = true
            Bus.log("서버 연결됨"); Bus.set { it.copy(tunnel = "연결됨") }
            webSocket.send(JSONObject().put("t", "hello").put("ssid", prefs.ssid).put("paired", prefs.camToken.isNotEmpty())
                .put("livePath", prefs.livePath).put("app", BuildInfo.VERSION).toString())
            scope.launch {
                runCatching { onConnected(webSocket) }
                flush(this@Conn)
            }
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            if (dead) return
            val o = runCatching { JSONObject(text) }.getOrNull() ?: return
            when (o.optString("t")) {
                "config" -> runCatching { applyConfig(o) }
                "srvrec" -> Bus.set { it.copy(srv = ServiceLogic.SrvRec(o.optBoolean("on"), o.optBoolean("rear"), o.optInt("rec", -1), o.optInt("shot", -1), if (o.isNull("why")) "" else o.optString("why"), System.currentTimeMillis())) }
                "say" -> runCatching { onSay(o.optString("text"), o.optBoolean("urgent")) }
                "token" -> {   // 서버가 토큰을 교체: 저장하고 알린다 → 서버가 이전 토큰을 폐기하고 끊으면 새 토큰으로 다시 붙음(QR 다시 안 찍어도 됨)
                    val nt = o.optString("token")
                    if (Proto.validToken(nt)) {
                        prefs.agentToken = nt
                        Bus.log("서버가 폰 토큰을 교체함 — 새 토큰 저장")
                        webSocket.send(JSONObject().put("t", "tokenAck").put("token", nt).toString())
                    }
                }
                "cmd" -> scope.launch {
                    val res = runCatching { onCmd(o) }.getOrElse { JSONObject().put("ok", false).put("error", it.message ?: it.javaClass.simpleName) }
                    webSocket.send(res.put("t", "cmdres").put("id", o.optString("id")).toString())
                }
            }
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            if (dead) return
            val f = Proto.unframe(bytes.toByteArray()) ?: return
            when (f.type) {
                1 -> scope.launch { open(this@Conn, webSocket, f.id, String(f.payload).trim().toIntOrNull() ?: -1) }
                2 -> {
                    val st = streams[f.id]
                    if (st == null || st.conn !== this) webSocket.send(frame(3, f.id))   // 이미 닫힌 스트림 → 서버도 닫게
                    else if (!st.enqueue(f.payload)) st.finish(notify = true)            // 카메라가 못 받아 줌 → 닫음
                }
                3 -> streams[f.id]?.takeIf { it.conn === this }?.finish(notify = false)
            }
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            runCatching { webSocket.close(1000, null) }   // 서버의 종료 요청에 응답(안 하면 반쯤 닫힌 채로 남음)
            gone("닫힘 $code $reason")
        }
        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = gone("닫힘 $code")
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
            gone((t.message ?: t.javaClass.simpleName) + (response?.let { " (HTTP ${it.code})" } ?: ""))

        private fun gone(why: String) {
            synchronized(this) { if (dead) return; dead = true }
            open = false
            val current = conn === this
            if (current) conn = null
            closeStreams { it.conn === this }
            if (current) { Bus.log("서버 연결 끊김: $why"); Bus.set { it.copy(tunnel = "끊김") } }
        }
    }

    private fun open(c: Conn, w: WebSocket, id: Int, port: Int) {
        val net = links.cam
        if (port !in allowedPorts || net == null || c.dead || streams.size >= MAX_STREAMS) { w.send(frame(5, id)); return }
        streams[id]?.finish(notify = false)   // 같은 id 재사용 → 이전 스트림 정리
        val sock = try { net.socketFactory.createSocket() } catch (_: Exception) { w.send(frame(5, id)); return }
        try {
            sock.tcpNoDelay = true
            sock.keepAlive = true
            sock.soTimeout = STREAM_IDLE_MS
            sock.connect(InetSocketAddress(prefs.camHost, port), 5000)
        } catch (_: Exception) {
            runCatching { sock.close() }
            w.send(frame(5, id)); return
        }
        val st = Stream(id, c, w, sock, net, if (port == 554) RtspFix(prefs.camHost) else null)
        streams[id] = st
        if (c.dead) { st.finish(notify = false); return }
        w.send(frame(4, id))
        st.start()
    }

    /** 터널 스트림 하나: 카메라 소켓 ↔ WebSocket */
    private inner class Stream(val id: Int, val conn: Conn, val ws: WebSocket, val sock: Socket, val net: Network, val rtsp: RtspFix?) {
        private val q = LinkedBlockingQueue<ByteArray>(256)
        @Volatile private var closed = false

        fun enqueue(b: ByteArray): Boolean = !closed && q.offer(b)

        fun start() {
            Thread({ readLoop() }, "tun-r-$id").apply { isDaemon = true }.start()
            Thread({ writeLoop() }, "tun-w-$id").apply { isDaemon = true }.start()
        }

        /** 서버 → 카메라 */
        private fun writeLoop() {
            try {
                // RTSP(554)면 서버(mediamtx)의 요청 주소를 대시캠 세션 주소로 고쳐 보낸다(A810은 PLAY를 Content-Base로만 받음)
                val out = sock.getOutputStream().let { raw -> rtsp?.wrap(raw) ?: raw }
                while (!closed) {
                    val b = q.poll(1, TimeUnit.SECONDS) ?: continue
                    if (b.isEmpty()) break
                    out.write(b)
                    out.flush()
                }
            } catch (_: Exception) { }
            finish(notify = true)
        }

        /** 카메라 → 서버 (LTE 업링크 역압) */
        private fun readLoop() {
            val buf = ByteArray(32 * 1024)
            try {
                val inp = sock.getInputStream()
                while (!closed) {
                    val n = inp.read(buf)
                    if (n < 0) break
                    if (n == 0) continue
                    meter.addTunnel(n.toLong())
                    rtsp?.sniff(buf, 0, n)
                    while (!closed && !conn.dead && ws.queueSize() > TUNNEL_BACKPRESSURE) Thread.sleep(15)
                    if (closed || conn.dead) break
                    if (!ws.send(frame(2, id, buf, 0, n))) break
                }
            } catch (_: Exception) { }
            finish(notify = true)
        }

        /** 어느 쪽이 닫혀도 한 번만 정리. notify=true면 서버에 CLOSE를 알린다. */
        fun finish(notify: Boolean) {
            synchronized(this) { if (closed) return; closed = true }
            streams.remove(id, this)
            runCatching { sock.close() }
            q.clear(); q.offer(ByteArray(0))
            if (notify && !conn.dead) ws.send(frame(3, id))
        }
    }
}
