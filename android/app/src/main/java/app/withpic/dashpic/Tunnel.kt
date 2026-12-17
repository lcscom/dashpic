package app.withpic.dashpic

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.net.InetSocketAddress
import java.net.Socket
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap

/**
 * 서버와의 상시 연결(WebSocket over LTE).
 *  - 텍스트 프레임: JSON 텔레메트리/GPS/클립 알림(폰→서버), 원격 명령(서버→폰)
 *  - 바이너리 프레임: TCP 다중화 터널. 서버가 "카메라 554(RTSP)/80(HTTP) 열어줘"라고 하면
 *    폰이 카메라 Wi-Fi 소켓을 열고 바이트를 그대로 중계한다. → 서버의 MediaMTX가 카메라 RTSP를 직접 당겨
 *    HLS로 변환하므로, 폰은 디코딩 없이 파이프 역할만 한다(배터리·발열 최소).
 *  프레임: [type:1][id:4 BE][payload]  type 1=OPEN(payload=포트) 2=DATA 3=CLOSE 4=OPEN_OK 5=OPEN_FAIL
 */
class Tunnel(
    private val prefs: Prefs,
    private val links: Links,
    private val meter: DataMeter,
    private val onCmd: (JSONObject) -> JSONObject,
) {
    /** LTE가 끊긴 동안(터널·지하주차장) 위치·클립·카메라 상태를 쌓아 두었다가 재연결 시 batch로 보낸다. */
    private val buffer = ArrayDeque<String>()
    private val bufferMax = 20_000
    private val bufferTypes = setOf("gps", "clip", "cam")
    val buffered: Int get() = synchronized(buffer) { buffer.size }

    private val allowedPorts = setOf(80, 554)
    @Volatile private var ws: WebSocket? = null
    private val socks = ConcurrentHashMap<Int, Socket>()
    private val scope = CoroutineScope(Dispatchers.IO)

    fun send(o: JSONObject) {
        val text = o.toString()
        val w = ws
        if (w != null && w.send(text)) return
        if (o.optString("t") !in bufferTypes) return
        synchronized(buffer) {
            buffer.addLast(text)
            while (buffer.size > bufferMax) buffer.removeFirst()   // 가장 오래된 것부터 버림
        }
    }

    private fun flush(w: WebSocket) {
        while (true) {
            val chunk = synchronized(buffer) {
                if (buffer.isEmpty()) return
                List(minOf(300, buffer.size)) { buffer.removeFirst() }
            }
            val batch = org.json.JSONArray()
            chunk.forEach { batch.put(JSONObject(it)) }
            if (!w.send(JSONObject().put("t", "batch").put("items", batch).toString())) {
                synchronized(buffer) { chunk.asReversed().forEach { buffer.addFirst(it) } }
                return
            }
        }
    }

    fun stop() { ws?.close(1000, "stop"); ws = null; closeAll() }

    suspend fun run() {
        var backoff = 2000L
        while (scope.isActive) {
            val http = links.cellHttp
            if (http == null || prefs.agentToken.isEmpty()) { delay(3000); continue }
            if (ws == null) {
                val url = prefs.serverUrl.trimEnd('/').replaceFirst("http", "ws") + "/agent"
                Bus.set { it.copy(tunnel = "연결 중") }
                ws = http.newWebSocket(Request.Builder().url(url).header("Authorization", "Bearer ${prefs.agentToken}").build(), listener)
                delay(backoff); backoff = minOf(backoff * 2, 30_000)
            } else { backoff = 2000L; delay(2000) }
        }
    }

    private fun frame(type: Int, id: Int, payload: ByteArray = ByteArray(0), off: Int = 0, len: Int = payload.size): ByteString {
        val b = ByteBuffer.allocate(5 + len)
        b.put(type.toByte()); b.putInt(id); b.put(payload, off, len)
        return b.array().toByteString()
    }

    /** 관리 UI의 '폰 동작' 설정을 적용(서버가 연결 시·변경 시 보냄) */
    private fun applyConfig(o: JSONObject) {
        val before = listOf(prefs.uploadPolicy, prefs.dailyCapMb, prefs.uploadRearOnNormal, prefs.downloadNormal, prefs.maxLocalGb, prefs.phoneGps, prefs.telemetrySec)
        o.optString("uploadPolicy").takeIf { it in setOf("events", "all", "none") }?.let { prefs.uploadPolicy = it }
        if (o.has("dailyCapMb")) prefs.dailyCapMb = o.optLong("dailyCapMb", prefs.dailyCapMb)
        if (o.has("uploadRearOnNormal")) prefs.uploadRearOnNormal = o.optBoolean("uploadRearOnNormal")
        if (o.has("downloadNormal")) prefs.downloadNormal = o.optBoolean("downloadNormal")
        if (o.has("maxLocalGb")) prefs.maxLocalGb = o.optLong("maxLocalGb", prefs.maxLocalGb).coerceAtLeast(1)
        if (o.has("phoneGps")) prefs.phoneGps = o.optBoolean("phoneGps")
        if (o.has("telemetrySec")) prefs.telemetrySec = o.optLong("telemetrySec", prefs.telemetrySec).coerceIn(3, 600)
        prefs.managed = true
        val after = listOf(prefs.uploadPolicy, prefs.dailyCapMb, prefs.uploadRearOnNormal, prefs.downloadNormal, prefs.maxLocalGb, prefs.phoneGps, prefs.telemetrySec)
        if (before != after) { Bus.log("서버 설정 적용: 업로드 ${prefs.uploadPolicy}, 한도 ${prefs.dailyCapMb}MB"); Bus.set { it.copy(toast = "관리자 설정이 적용되었습니다") } }
    }

    private fun closeAll() { socks.values.forEach { runCatching { it.close() } }; socks.clear() }

    private val listener = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            Bus.log("서버 연결됨"); Bus.set { it.copy(tunnel = "연결됨") }
            webSocket.send(JSONObject().put("t", "hello").put("ssid", prefs.ssid).put("paired", prefs.camToken.isNotEmpty())
                .put("livePath", prefs.livePath).put("app", BuildInfo.VERSION).toString())
            val n = buffered
            flush(webSocket)
            if (n > 0) Bus.log("오프라인 동안 쌓인 ${n}건 전송")
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            val o = runCatching { JSONObject(text) }.getOrNull() ?: return
            if (o.optString("t") == "config") { applyConfig(o); return }
            if (o.optString("t") == "cmd") scope.launch {
                val res = runCatching { onCmd(o) }.getOrElse { JSONObject().put("ok", false).put("error", it.message) }
                webSocket.send(res.put("t", "cmdres").put("id", o.optString("id")).toString())
            }
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            if (bytes.size < 5) return
            val bb = bytes.asByteBuffer()
            val type = bb.get().toInt(); val id = bb.getInt()
            val payload = ByteArray(bb.remaining()).also { bb.get(it) }
            when (type) {
                1 -> scope.launch { open(webSocket, id, String(payload).toIntOrNull() ?: -1) }
                2 -> socks[id]?.let { s -> runCatching { s.getOutputStream().write(payload) }.onFailure { close(webSocket, id) } }
                3 -> socks.remove(id)?.let { runCatching { it.close() } }
            }
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = gone(webSocket, "닫힘 $code")
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = gone(webSocket, t.message ?: "오류")

        private fun gone(w: WebSocket, why: String) {
            if (ws === w) { ws = null; closeAll() }
            Bus.log("서버 연결 끊김: $why"); Bus.set { it.copy(tunnel = "끊김") }
        }
    }

    private fun close(w: WebSocket, id: Int) {
        socks.remove(id)?.let { runCatching { it.close() } }
        w.send(frame(3, id))
    }

    private fun open(w: WebSocket, id: Int, port: Int) {
        val net = links.cam
        if (port !in allowedPorts || net == null) { w.send(frame(5, id)); return }
        val s = runCatching {
            net.socketFactory.createSocket().apply { tcpNoDelay = true; connect(InetSocketAddress(prefs.camHost, port), 5000) }
        }.getOrElse { w.send(frame(5, id)); return }
        socks[id] = s
        w.send(frame(4, id))
        Thread({
            val buf = ByteArray(32 * 1024)
            try {
                val inp = s.getInputStream()
                while (true) {
                    val n = inp.read(buf); if (n < 0) break
                    meter.addTunnel(n.toLong())
                    while (w.queueSize() > 4L shl 20) Thread.sleep(15)   // LTE 업링크 역압
                    if (!w.send(frame(2, id, buf, 0, n))) break
                }
            } catch (_: Exception) { }
            if (socks.remove(id) != null) { runCatching { s.close() }; w.send(frame(3, id)) }
        }, "tun-$id").start()
    }
}
