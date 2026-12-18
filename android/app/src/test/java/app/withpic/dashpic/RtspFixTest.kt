package app.withpic.dashpic

import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.ByteArrayOutputStream

class RtspFixTest {
    private fun send(fix: RtspFix, out: java.io.OutputStream, s: String) = out.write(s.toByteArray(Charsets.ISO_8859_1))

    @Test fun rewritesPlayToSessionContentBase() {
        val fix = RtspFix("192.168.0.1")
        val sink = ByteArrayOutputStream()
        val out = fix.wrap(sink)
        send(fix, out, "DESCRIBE rtsp://127.0.0.1:5555/livestream/12 RTSP/1.0\r\nCSeq: 1\r\n\r\n")
        val resp = "RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Base: rtsp://192.168.0.1/0000001D/\r\nContent-Length: 0\r\n\r\n".toByteArray()
        fix.sniff(resp, 0, 20); fix.sniff(resp, 20, resp.size - 20)   // 조각으로 와도
        // 쓰기가 쪼개져 와도 한 요청으로 모아 고친다
        send(fix, out, "PLAY rtsp://127.0.0.1:5555/livest")
        send(fix, out, "ream/12 RTSP/1.0\r\nCSeq: 3\r\nSession: 1234\r\n\r\n")
        val text = sink.toString(Charsets.ISO_8859_1.name())
        assertEquals(
            "DESCRIBE rtsp://192.168.0.1/livestream/12 RTSP/1.0\r\nCSeq: 1\r\n\r\n" +
                "PLAY rtsp://192.168.0.1/0000001D/ RTSP/1.0\r\nCSeq: 3\r\nSession: 1234\r\n\r\n",
            text,
        )
    }

    @Test fun interleavedFramesPassUntouched() {
        val fix = RtspFix("192.168.0.1")
        val sink = ByteArrayOutputStream()
        val out = fix.wrap(sink)
        val frame = byteArrayOf('$'.code.toByte(), 1, 0, 3, 0x0D, 0x0A, 0x0D)   // RTCP 3바이트(줄바꿈과 같은 값 포함)
        out.write(frame, 0, 2); out.write(frame, 2, frame.size - 2)
        send(fix, out, "OPTIONS rtsp://hub:18554/livestream/12 RTSP/1.0\r\nCSeq: 5\r\n\r\n")
        val got = sink.toByteArray()
        assertEquals(frame.toList(), got.take(frame.size))
        assertEquals("OPTIONS rtsp://192.168.0.1/livestream/12 RTSP/1.0\r\nCSeq: 5\r\n\r\n",
            String(got, frame.size, got.size - frame.size, Charsets.ISO_8859_1))
    }

    @Test fun bodyIsKept() {
        val fix = RtspFix("192.168.0.1")
        val sink = ByteArrayOutputStream()
        fix.wrap(sink).write("SET_PARAMETER rtsp://x/a RTSP/1.0\r\nContent-Length: 4\r\n\r\nabcd".toByteArray())
        assertEquals("SET_PARAMETER rtsp://192.168.0.1/a RTSP/1.0\r\nContent-Length: 4\r\n\r\nabcd", sink.toString("ISO-8859-1"))
    }
}
