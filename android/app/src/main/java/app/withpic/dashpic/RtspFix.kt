package app.withpic.dashpic

import java.io.ByteArrayOutputStream
import java.io.OutputStream

/**
 * A810(Novatek) RTSP 보정.
 *
 * 실기기(2026-12-18) 확인: DESCRIBE 응답의 Content-Base가 매번 새로 발급되는 세션 주소(예: rtsp://192.168.0.1/0000001D/)이고,
 * PLAY는 반드시 그 주소로 보내야 한다. 원래 주소(/livestream/12)로 PLAY하면 "404 Stream Not Found".
 * ExoPlayer는 PLAY를 원래 주소로 보내므로 그대로는 재생이 안 된다 → 폰이 중간에서 요청 주소를 고쳐 준다.
 *
 * - 대시캠 → 상대: 응답에서 Content-Base를 읽어 둔다(sniff)
 * - 상대 → 대시캠: 요청줄의 주소를 고친다(wrap). PLAY·PAUSE·TEARDOWN·OPTIONS·GET/SET_PARAMETER는 Content-Base로,
 *   그 밖(DESCRIBE·SETUP)은 호스트만 대시캠 주소로. 끼워 보내는 RTP/RTCP($ 프레임)는 그대로 통과.
 * 폰 미리보기(로컬 프록시)와 서버 라이브(터널)가 같은 보정을 쓴다.
 */
class RtspFix(private val camHost: String) {
    @Volatile var contentBase: String? = null
        private set

    private val sniffBuf = StringBuilder()

    /** 대시캠이 보낸 바이트에서 Content-Base 헤더를 찾는다(조각에 걸쳐 와도 되게 끝부분을 이어 붙여 본다) */
    fun sniff(buf: ByteArray, off: Int, len: Int) {
        synchronized(sniffBuf) {
            sniffBuf.append(String(buf, off, len, Charsets.ISO_8859_1))
            CB_RE.findAll(sniffBuf).lastOrNull()?.let { contentBase = it.groupValues[1] }
            if (sniffBuf.length > 512) sniffBuf.delete(0, sniffBuf.length - 512)
        }
    }

    /** 요청줄 하나를 고친다 */
    fun rewriteRequestLine(line: String): String {
        val parts = line.split(' ')
        if (parts.size != 3 || !parts[1].startsWith("rtsp://", ignoreCase = true)) return line
        val method = parts[0].uppercase()
        val cb = contentBase
        val url = if (cb != null && method in SESSION_METHODS) cb else {
            val rest = parts[1].substring(7)
            val slash = rest.indexOf('/')
            "rtsp://" + camHost + (if (slash >= 0) rest.substring(slash) else "/")
        }
        return "${parts[0]} $url ${parts[2]}"
    }

    /** 상대 → 대시캠 방향 출력 스트림에 씌운다 */
    fun wrap(down: OutputStream): OutputStream = object : OutputStream() {
        private val pending = ByteArrayOutputStream()

        override fun write(b: Int) = write(byteArrayOf(b.toByte()), 0, 1)

        override fun write(b: ByteArray, off: Int, len: Int) {
            synchronized(pending) {
                pending.write(b, off, len)
                drain()
            }
        }

        override fun flush() = down.flush()
        override fun close() = down.close()

        private fun drain() {
            var buf = pending.toByteArray()
            var pos = 0
            while (pos < buf.size) {
                if (buf[pos] == '$'.code.toByte()) {
                    if (buf.size - pos < 4) break
                    val n = ((buf[pos + 2].toInt() and 0xFF) shl 8) or (buf[pos + 3].toInt() and 0xFF)
                    if (buf.size - pos < 4 + n) break
                    down.write(buf, pos, 4 + n)
                    pos += 4 + n
                    continue
                }
                val end = indexOf(buf, HEAD_END, pos)
                if (end < 0) {
                    // 머리가 아직 다 안 왔다. 비정상적으로 길면(64KB) 고치지 않고 흘려보낸다
                    if (buf.size - pos > 65536) { down.write(buf, pos, buf.size - pos); pos = buf.size }
                    break
                }
                val head = String(buf, pos, end - pos, Charsets.ISO_8859_1)
                val clen = CL_RE.find(head)?.groupValues?.get(1)?.toIntOrNull() ?: 0
                val total = end + 4 - pos + clen
                if (buf.size - pos < total) break
                val nl = head.indexOf("\r\n")
                val first = if (nl >= 0) head.substring(0, nl) else head
                val fixed = rewriteRequestLine(first) + (if (nl >= 0) head.substring(nl) else "") + "\r\n\r\n"
                down.write(fixed.toByteArray(Charsets.ISO_8859_1))
                if (clen > 0) down.write(buf, end + 4, clen)
                pos += total
            }
            pending.reset()
            if (pos < buf.size) pending.write(buf, pos, buf.size - pos)
            buf = ByteArray(0)
        }
    }

    companion object {
        private val CB_RE = Regex("(?i)content-base:\\s*(rtsp://\\S+)")
        private val CL_RE = Regex("(?i)content-length:\\s*(\\d+)")
        private val HEAD_END = "\r\n\r\n".toByteArray()
        private val SESSION_METHODS = setOf("PLAY", "PAUSE", "TEARDOWN", "OPTIONS", "GET_PARAMETER", "SET_PARAMETER")

        private fun indexOf(a: ByteArray, p: ByteArray, from: Int): Int {
            outer@ for (i in from..a.size - p.size) {
                for (j in p.indices) if (a[i + j] != p[j]) continue@outer
                return i
            }
            return -1
        }
    }
}

/**
 * 폰 미리보기용 로컬 RTSP 프록시: ExoPlayer → 127.0.0.1:포트 → (대시캠 Wi-Fi 소켓) → 대시캠:554, 요청 주소는 RtspFix로 고친다.
 * ExoPlayer가 대시캠 Wi-Fi 네트워크에 직접 묶이지 않아도 되므로 LTE와 동시에 써도 안전하다.
 */
object LiveProxy {
    @Volatile private var server: java.net.ServerSocket? = null
    @Volatile private var net: android.net.Network? = null
    @Volatile private var host = "192.168.0.1"

    @Synchronized
    fun port(n: android.net.Network, camHost: String): Int {
        net = n; host = camHost
        server?.takeIf { !it.isClosed }?.let { return it.localPort }
        val ss = java.net.ServerSocket(0, 8, java.net.InetAddress.getByName("127.0.0.1"))
        server = ss
        Thread({
            while (!ss.isClosed) {
                val c = runCatching { ss.accept() }.getOrNull() ?: break
                Thread({ serve(c) }, "rtsp-proxy").apply { isDaemon = true }.start()
            }
        }, "rtsp-proxy-accept").apply { isDaemon = true }.start()
        return ss.localPort
    }

    private fun serve(c: java.net.Socket) {
        val n = net
        val h = host
        val cam = runCatching {
            n!!.socketFactory.createSocket().apply { tcpNoDelay = true; connect(java.net.InetSocketAddress(h, 554), 3000) }
        }.getOrNull()
        if (cam == null) { runCatching { c.close() }; Bus.log("미리보기 프록시: 대시캠 RTSP 연결 실패"); return }
        val fix = RtspFix(h)
        val closeBoth = { runCatching { c.close() }; runCatching { cam.close() }; Unit }
        Thread({
            try {
                val o = fix.wrap(cam.getOutputStream())
                val i = c.getInputStream()
                val b = ByteArray(16384)
                while (true) { val k = i.read(b); if (k < 0) break; o.write(b, 0, k); o.flush() }
            } catch (_: Exception) { }
            closeBoth()
        }, "rtsp-proxy-up").apply { isDaemon = true }.start()
        try {
            val i = cam.getInputStream()
            val o = c.getOutputStream()
            val b = ByteArray(65536)
            while (true) { val k = i.read(b); if (k < 0) break; fix.sniff(b, 0, k); o.write(b, 0, k) }
        } catch (_: Exception) { }
        closeBoth()
    }
}
