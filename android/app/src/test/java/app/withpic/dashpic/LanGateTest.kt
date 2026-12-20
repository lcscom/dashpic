package app.withpic.dashpic

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream

class LanGateTest {
    private val key = "k".repeat(32)
    private fun w(o: java.io.OutputStream, s: String) = o.write(s.toByteArray(Charsets.ISO_8859_1))
    private fun basic(p: String) = java.util.Base64.getEncoder().encodeToString("dashpic:$p".toByteArray())

    @Test fun noKeyGets401AndNothingReachesCam() {
        val cam = ByteArrayOutputStream(); val reply = ByteArrayOutputStream()
        val g = LanGate(key, "/livestream/12", "/livestream/13")
        val up = g.wrap(cam, reply)
        w(up, "OPTIONS rtsp://192.168.43.1:8554/front RTSP/1.0\r\nCSeq: 1\r\n\r\n")
        w(up, "DESCRIBE rtsp://192.168.43.1:8554/front RTSP/1.0\r\nCSeq: 2\r\nAuthorization: Basic ${basic("nope")}\r\n\r\n")
        up.write(byteArrayOf('$'.code.toByte(), 0, 0, 2, 1, 2), 0, 6) // 인증 전 RTP 는 버림
        assertEquals(0, cam.size())
        val r = reply.toString(Charsets.ISO_8859_1.name())
        assertTrue(r.contains("RTSP/1.0 401 Unauthorized\r\nCSeq: 1\r\nWWW-Authenticate: Basic realm=\"dashpic\""))
        assertTrue(r.contains("CSeq: 2"))
        assertFalse(g.authed); assertEquals(2, g.denied)
    }

    @Test fun basicAuthMapsFrontRearAndStripsAuthorization() {
        val cam = ByteArrayOutputStream(); val reply = ByteArrayOutputStream()
        val g = LanGate(key, "/livestream/12", "/livestream/13")
        val up = g.wrap(cam, reply)
        // 쪼개져 와도 한 요청으로
        val req = "DESCRIBE rtsp://192.168.43.1:8554/rear RTSP/1.0\r\nCSeq: 2\r\nAuthorization: Basic ${basic(key)}\r\nAccept: application/sdp\r\n\r\n"
        w(up, req.substring(0, 20)); w(up, req.substring(20))
        w(up, "SETUP rtsp://192.168.43.1:8554/rear/trackID=0 RTSP/1.0\r\nCSeq: 3\r\nTransport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n\r\n")
        val frame = byteArrayOf('$'.code.toByte(), 0, 0, 3, 0x0D, 0x0A, 0x0D)
        up.write(frame, 0, frame.size)
        val t = cam.toByteArray()
        val text = String(t, 0, t.size - frame.size, Charsets.ISO_8859_1)
        assertEquals("DESCRIBE rtsp://192.168.43.1:8554/livestream/13 RTSP/1.0\r\nCSeq: 2\r\nAccept: application/sdp\r\n\r\n" +
            "SETUP rtsp://192.168.43.1:8554/livestream/13/trackID=0 RTSP/1.0\r\nCSeq: 3\r\nTransport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n\r\n", text)
        assertEquals(frame.toList(), t.takeLast(frame.size))
        assertEquals(0, reply.size())
    }

    @Test fun keyInPathForAppsWithoutPassword() {
        val cam = ByteArrayOutputStream(); val reply = ByteArrayOutputStream()
        val g = LanGate(key, "/livestream/12", "/livestream/13")
        val up = g.wrap(cam, reply)
        w(up, "DESCRIBE rtsp://10.0.0.5:8554/$key/front RTSP/1.0\r\nCSeq: 1\r\n\r\n")
        assertTrue(g.authed)
        assertEquals("DESCRIBE rtsp://10.0.0.5:8554/livestream/12 RTSP/1.0\r\nCSeq: 1\r\n\r\n", cam.toString(Charsets.ISO_8859_1.name()))
    }

    @Test fun udpSetupIsRefusedSoClientsSwitchToTcp() {
        val cam = ByteArrayOutputStream(); val reply = ByteArrayOutputStream()
        val up = LanGate(key, "/livestream/12", "/livestream/13").wrap(cam, reply)
        w(up, "SETUP rtsp://10.0.0.5:8554/$key/front/trackID=0 RTSP/1.0\r\nCSeq: 3\r\nTransport: RTP/AVP;unicast;client_port=5000-5001\r\n\r\n")
        assertEquals("RTSP/1.0 461 Unsupported Transport\r\nCSeq: 3\r\n\r\n", reply.toString(Charsets.ISO_8859_1.name()))
        assertEquals(0, cam.size())
    }

    @Test fun onlyPrivateAddresses() {
        assertTrue(LanShare.allowed(java.net.InetAddress.getByName("192.168.43.20")))
        assertTrue(LanShare.allowed(java.net.InetAddress.getByName("127.0.0.1")))
        assertTrue(LanShare.allowed(java.net.InetAddress.getByName("fd00::5")))
        assertFalse(LanShare.allowed(java.net.InetAddress.getByName("8.8.8.8")))
        assertFalse(LanShare.allowed(java.net.InetAddress.getByName("2001:db8::1")))
    }
}
