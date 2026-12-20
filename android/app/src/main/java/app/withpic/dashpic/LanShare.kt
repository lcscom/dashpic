package app.withpic.dashpic

import java.io.ByteArrayOutputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket

/**
 * 차 안 내부망 공유: 같은 핫스팟·와이파이(또는 이 폰의 다른 앱)가 폰에서 바로 대시캠 라이브를 RTSP 로 가져감 — 서버·LTE 안 거침, 변환 없음.
 *   rtsp://dashpic:<키>@<폰 IP>:<포트>/front   (전방, 관리 → 라이브 경로 = 서버와 같음)
 *   rtsp://dashpic:<키>@<폰 IP>:<포트>/rear    (후방)
 *   rtsp://<폰 IP>:<포트>/<키>/front           (비밀번호를 못 넣는 앱용)
 * 켜기·포트·키는 서버 관리 → 외부 앱 연동에서 (폰은 설정을 받아 따름).
 * 지키는 것: 사설·링크로컬·이 폰 주소에서 온 연결만, 키가 맞기 전엔 대시캠으로 한 바이트도 보내지 않음(401), 동시 연결 4개까지.
 * A810 은 한 번에 한 화면만 내보내므로 전방·후방을 동시에 열면 한쪽이 끊길 수 있음.
 */
object LanShare {
    @Volatile private var server: ServerSocket? = null
    @Volatile private var port = 0
    @Volatile private var prefs: Prefs? = null
    private val cnt = java.util.concurrent.atomic.AtomicInteger()
    val clients: Int get() = cnt.get()
    private var watcher: Thread? = null

    /** RelayService 가 켤 때 부름 — 3초마다 설정을 보고 열고 닫음 */
    @Synchronized
    fun start(p: Prefs) {
        prefs = p
        if (watcher?.isAlive == true) return
        watcher = Thread({
            while (!Thread.currentThread().isInterrupted) {
                runCatching { tick() }
                try { Thread.sleep(3000) } catch (_: InterruptedException) { break }
            }
            close()
        }, "lan-share").apply { isDaemon = true; start() }
    }

    @Synchronized
    fun stop() { watcher?.interrupt(); watcher = null; close() }

    @Synchronized
    private fun close() { runCatching { server?.close() }; server = null; port = 0 }

    @Synchronized
    private fun tick() {
        val p = prefs ?: return
        val want = p.lanShare && p.lanKey.length >= 16
        val wantPort = p.lanPort.toInt().coerceIn(1024, 65535)
        if (!want || (server != null && port != wantPort)) close()
        if (!want || server != null) return
        val ss = runCatching { ServerSocket().apply { reuseAddress = true; bind(InetSocketAddress(InetAddress.getByName("0.0.0.0"), wantPort), 16) } }.getOrNull()
        if (ss == null) { Bus.log("내부망 공유: 포트 $wantPort 을 열지 못함(다른 앱이 쓰는 중?)"); return }
        server = ss; port = wantPort
        Bus.log("내부망 공유 켜짐: 포트 $wantPort")
        Thread({
            while (!ss.isClosed) {
                val c = runCatching { ss.accept() }.getOrNull() ?: break
                if (!allowed(c.inetAddress) || clients >= 4) { runCatching { c.close() }; continue }
                Thread({ serve(c) }, "lan-share-c").apply { isDaemon = true }.start()
            }
        }, "lan-share-accept").apply { isDaemon = true }.start()
    }

    /** 사설(10·172.16·192.168)·링크로컬·이 폰·IPv6 ULA 만 (LTE 쪽에서 들어온 연결은 거절) */
    fun allowed(a: InetAddress): Boolean {
        if (a.isLoopbackAddress || a.isSiteLocalAddress || a.isLinkLocalAddress) return true
        val b = a.address
        return b.size == 16 && (b[0].toInt() and 0xfe) == 0xfc
    }

    /** 다른 기기에 보여 줄 이 폰의 내부망 주소들 */
    fun localAddrs(): List<String> = runCatching {
        NetworkInterface.getNetworkInterfaces().toList().filter { it.isUp && !it.isLoopback }
            .flatMap { it.inetAddresses.toList() }
            .filter { it is java.net.Inet4Address && it.isSiteLocalAddress }
            .map { it.hostAddress ?: "" }.filter { it.isNotEmpty() }.distinct()
    }.getOrDefault(emptyList())

    private fun serve(c: Socket) {
        val p = prefs ?: run { runCatching { c.close() }; return }
        val n = RelayService.instance?.links?.cam
        cnt.incrementAndGet()
        try {
            if (n == null) { // 대시캠에 안 붙어 있음
                runCatching { c.getOutputStream().write("RTSP/1.0 503 Service Unavailable\r\nCSeq: 1\r\n\r\n".toByteArray()); c.close() }
                return
            }
            c.tcpNoDelay = true
            val host = p.camHost
            val gate = LanGate(p.lanKey, p.lanFront, p.lanRear)
            var cam: Socket? = null
            val fix = RtspFix(host)
            val closeBoth = { runCatching { c.close() }; runCatching { cam?.close() }; Unit }
            // 키가 맞을 때까지는 대시캠에 붙지 않음 (401 만 답함)
            val camOut = object : OutputStream() {
                private var down: OutputStream? = null
                private fun open(): OutputStream {
                    down?.let { return it }
                    val s = n.socketFactory.createSocket().apply { tcpNoDelay = true; connect(InetSocketAddress(host, 554), 3000) }
                    cam = s
                    Thread({ // 대시캠 → 받는 앱
                        try { val i = s.getInputStream(); val o = c.getOutputStream(); val b = ByteArray(65536); while (true) { val k = i.read(b); if (k < 0) break; fix.sniff(b, 0, k); o.write(b, 0, k) } } catch (_: Exception) { }
                        closeBoth()
                    }, "lan-share-down").apply { isDaemon = true }.start()
                    return fix.wrap(s.getOutputStream()).also { down = it }
                }
                override fun write(b: Int) = write(byteArrayOf(b.toByte()), 0, 1)
                override fun write(b: ByteArray, off: Int, len: Int) { open().write(b, off, len) }
                override fun flush() { down?.flush() }
            }
            val up = gate.wrap(camOut, c.getOutputStream())
            try { val i = c.getInputStream(); val b = ByteArray(16384); while (true) { val k = i.read(b); if (k < 0) break; up.write(b, 0, k); up.flush() } } catch (_: Exception) { }
            closeBoth()
        } finally { cnt.decrementAndGet(); runCatching { c.close() } }
    }
}

/**
 * RTSP 문지기 (받는 앱 → 대시캠 방향): 요청 머리를 읽어
 *  · 키 확인: Authorization: Basic (아무 사용자:키) 또는 주소 /<키>/… — 맞기 전엔 401 로 답하고 대시캠에 보내지 않음
 *  · 주소 바꾸기: /front → 전방 경로, /rear → 후방 경로 (/<키>/ 앞부분은 뗌). 대시캠 세션 주소(Content-Base) 요청은 그대로 → RtspFix 가 처리
 *  · 끼워 보내는 RTP/RTCP($ 프레임)는 인증된 뒤에만 그대로 통과
 */
class LanGate(private val key: String, private val front: String, private val rear: String) {
    @Volatile var authed = false
        private set
    @Volatile var denied = 0
        private set

    fun wrap(down: OutputStream, reply: OutputStream): OutputStream = object : OutputStream() {
        private val pending = ByteArrayOutputStream()
        override fun write(b: Int) = write(byteArrayOf(b.toByte()), 0, 1)
        override fun write(b: ByteArray, off: Int, len: Int) { synchronized(pending) { pending.write(b, off, len); drain() } }
        override fun flush() { runCatching { down.flush() } }
        private fun drain() {
            val buf = pending.toByteArray(); var pos = 0
            while (pos < buf.size) {
                if (buf[pos] == '$'.code.toByte()) {
                    if (buf.size - pos < 4) break
                    val n = ((buf[pos + 2].toInt() and 0xFF) shl 8) or (buf[pos + 3].toInt() and 0xFF)
                    if (buf.size - pos < 4 + n) break
                    if (authed) down.write(buf, pos, 4 + n)
                    pos += 4 + n; continue
                }
                val end = indexOf(buf, pos)
                if (end < 0) { if (buf.size - pos > 16384) { pos = buf.size; throw java.io.IOException("RTSP 머리가 너무 김") }; break }
                val head = String(buf, pos, end + 4 - pos, Charsets.ISO_8859_1)
                pos = end + 4
                // 본문(Content-Length)이 있으면 함께 (보통 GET/SET_PARAMETER)
                val cl = Regex("(?im)^content-length:\\s*(\\d+)").find(head)?.groupValues?.get(1)?.toIntOrNull() ?: 0
                if (buf.size - pos < cl) { pos -= head.length; break }
                val bodyBytes = buf.copyOfRange(pos, pos + cl); pos += cl
                handle(head, bodyBytes, down, reply)
            }
            pending.reset(); if (pos < buf.size) pending.write(buf, pos, buf.size - pos)
        }
    }

    private fun handle(head: String, body: ByteArray, down: OutputStream, reply: OutputStream) {
        val lines = head.split("\r\n")
        val parts = lines[0].split(' ')
        val cseq = Regex("(?im)^cseq:\\s*(\\S+)").find(head)?.groupValues?.get(1) ?: "1"
        if (parts.size != 3) { reply.write("RTSP/1.0 400 Bad Request\r\nCSeq: $cseq\r\n\r\n".toByteArray()); reply.flush(); return }
        var url = parts[1]
        val pathStart = url.indexOf('/', if (url.startsWith("rtsp://", true)) 7 else 0)
        var path = if (pathStart >= 0) url.substring(pathStart) else "/"
        // 주소 속 키: /<키>/front
        val seg = path.trimStart('/').substringBefore('/')
        val keyInPath = seg.length >= 16 && eq(seg, key)
        if (keyInPath) path = path.substring(1 + seg.length).ifEmpty { "/" }
        if (!authed) {
            val basic = Regex("(?im)^authorization:\\s*basic\\s+(\\S+)").find(head)?.groupValues?.get(1)
            val pass = basic?.let { runCatching { String(java.util.Base64.getDecoder().decode(it), Charsets.UTF_8).substringAfter(':', "") }.getOrNull() }
            if (keyInPath || (pass != null && eq(pass, key))) authed = true
            else {
                denied++
                reply.write("RTSP/1.0 401 Unauthorized\r\nCSeq: $cseq\r\nWWW-Authenticate: Basic realm=\"dashpic\"\r\n\r\n".toByteArray()); reply.flush(); return
            }
        }
        // UDP 로 받겠다는 SETUP 은 바로 461 → 받는 앱이 곧장 TCP 로 (대시캠의 UDP 는 이 폰으로 오므로 받는 앱에 닿지 않음)
        if (parts[0].equals("SETUP", true) && !Regex("(?im)^transport:[^\r\n]*RTP/AVP/TCP").containsMatchIn(head)) {
            reply.write("RTSP/1.0 461 Unsupported Transport\r\nCSeq: $cseq\r\n\r\n".toByteArray()); reply.flush(); return
        }
        // /front · /rear (+ /trackID=…) → 대시캠 경로
        val mapped = when {
            path == "/front" || path.startsWith("/front/") -> front.trimEnd('/') + path.removePrefix("/front")
            path == "/rear" || path.startsWith("/rear/") -> rear.trimEnd('/') + path.removePrefix("/rear")
            path == "/cam" || path.startsWith("/cam/") -> front.trimEnd('/') + path.removePrefix("/cam")
            path == "/cam2" || path.startsWith("/cam2/") -> rear.trimEnd('/') + path.removePrefix("/cam2")
            else -> path
        }
        if (pathStart >= 0) url = url.substring(0, pathStart) + mapped
        val out = StringBuilder("${parts[0]} $url ${parts[2]}\r\n")
        for (l in lines.drop(1)) if (l.isNotEmpty() && !l.startsWith("authorization:", true)) out.append(l).append("\r\n") // 키는 대시캠에 넘기지 않음
        out.append("\r\n")
        down.write(out.toString().toByteArray(Charsets.ISO_8859_1)); if (body.isNotEmpty()) down.write(body); down.flush()
    }

    private fun eq(a: String, b: String) = a.length == b.length && java.security.MessageDigest.isEqual(a.toByteArray(), b.toByteArray())
    private fun indexOf(b: ByteArray, from: Int): Int {
        var i = from
        while (i + 3 < b.size) { if (b[i] == '\r'.code.toByte() && b[i + 1] == '\n'.code.toByte() && b[i + 2] == '\r'.code.toByte() && b[i + 3] == '\n'.code.toByte()) return i; i++ }
        return -1
    }
}
