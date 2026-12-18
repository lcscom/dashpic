package app.withpic.dashpic

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 네트워크·프로토콜 계층 순수 로직(팀 A) */
class TeamAProtoTest {
    @Test fun backoffGrowsWithJitterAndCaps() {
        assertEquals(1000L, Proto.backoffMs(0, 2000, 120_000, 0.0))
        assertEquals(2000L, Proto.backoffMs(0, 2000, 120_000, 1.0))
        assertEquals(8000L, Proto.backoffMs(3, 2000, 120_000, 0.0))
        assertEquals(16000L, Proto.backoffMs(3, 2000, 120_000, 1.0))
        assertEquals(120_000L, Proto.backoffMs(30, 2000, 120_000, 1.0))
        assertEquals(60_000L, Proto.backoffMs(1000, 2000, 120_000, 0.0))
        assertEquals(1000L, Proto.backoffMs(-5, 2000, 120_000, -1.0))
    }

    @Test fun contentRangeParsing() {
        assertEquals(Proto.ContentRange(0, 0, 1234), Proto.parseContentRange("bytes 0-0/1234"))
        assertEquals(Proto.ContentRange(10, 20, null), Proto.parseContentRange("bytes 10-20/*"))
        assertNull(Proto.parseContentRange("bytes 20-10/100"))
        assertNull(Proto.parseContentRange("garbage"))
        assertNull(Proto.parseContentRange(null))
        assertEquals(100L, Proto.rangeLength(0, 99, 1000))
        assertEquals(1000L, Proto.rangeLength(0, null, 1000))
        assertEquals(1000L, Proto.rangeLength(0, 1L shl 40, 1000))
        assertEquals(0L, Proto.rangeLength(10, 5, 1000))
    }

    @Test fun tailResyncCases() {
        assertEquals(0L, Proto.tailResync(100, -1))                 // 처음, 작은 파일
        assertEquals(10_000L - 4096, Proto.tailResync(10_000, -1))  // 처음, 큰 파일 → 끝에서 4KB
        assertEquals(0L, Proto.tailResync(500, 9000))               // 줄어듦(회전) → 다시
        assertNull(Proto.tailResync(9000, 8000))                    // 정상 진행
        assertEquals(1_000_000L - 4096, Proto.tailResync(1_000_000, 1000))   // 많이 밀림 → 건너뜀
    }

    @Test fun splitLinesKeepsCarryAndDropsHugeGarbage() {
        val a = Proto.splitLines("", "l1\nl2\npar")
        assertEquals(listOf("l1", "l2"), a.lines); assertEquals("par", a.carry)
        val b = Proto.splitLines(a.carry, "tial\n")
        assertEquals(listOf("partial"), b.lines); assertEquals("", b.carry)
        val c = Proto.splitLines("", "x".repeat(5000), maxCarry = 4096)
        assertTrue(c.lines.isEmpty()); assertEquals("", c.carry)
    }

    @Test fun gpsLineRejectsTruncatedOrOutOfRange() {
        // 줄 중간부터 읽힌 조각: 시각이 너무 작음
        assertNull(Proto.parseGpsLine("607152,A,-34.913266,-56.175650,34700,138,-2"))
        assertNull(Proto.parseGpsLine("1739607152,A,134.9,-56.17,0,0,0"))
        assertNull(Proto.parseGpsLine("1739607152,A,34.9,-256.17,0,0,0"))
        assertNull(Proto.parseGpsLine("1739607152,A,NaN,1.0,0,0,0"))
        // 터무니없는 속도는 속도만 버림
        assertNull(Proto.parseGpsLine("1739607152,A,34.9,127.1,0,999999,0")!!.speedKmh)
    }

    @Test fun sameHeadComparesCommonPrefix() {
        assertTrue(Proto.sameHead("abc".toByteArray(), "abcdef".toByteArray()))
        assertFalse(Proto.sameHead("abd".toByteArray(), "abcdef".toByteArray()))
        assertTrue(Proto.sameHead(ByteArray(0), "x".toByteArray()))
    }

    @Test fun camWifiDetection() {
        val ips = setOf("192.168.0.1", "192.168.1.1")
        assertTrue(Proto.looksLikeCam("70mai_A810_1234", "", "", null, false, ips))
        assertTrue(Proto.looksLikeCam(null, "", "", "192.168.0.1", false, ips))
        // 집 공유기(같은 192.168.0.1, SSID를 앎) → 대시캠 아님
        assertFalse(Proto.looksLikeCam("MyHome", "", "", "192.168.0.1", false, ips))
        assertFalse(Proto.looksLikeCam(null, "", "", "192.168.0.1", true, ips))
        assertTrue(Proto.looksLikeCam("MyCam", "MyCam", "", "10.0.0.1", true, ips))
        assertTrue(Proto.looksLikeCam("Renamed", "", "Renamed", "192.168.0.1", false, ips))
        assertFalse(Proto.looksLikeCam("Renamed", "", "Renamed", "192.168.0.1", true, ips))
    }

    @Test fun resultCodesAndPairResponses() {
        assertEquals("-6677", Proto.resultCode("{\"ResultCode\":\"-6677\"}"))
        assertEquals("-6679", Proto.resultCode("{\"ResultCode\": -6679, \"Result\":{}}"))
        assertNull(Proto.resultCode("<html>"))
        assertNull(Proto.resultCode(null))
        assertTrue(Proto.rcText("-6679").contains("-6679"))

        val bindNew = Proto.parsePair("{\"ResultCode\":\"0\",\"Result\":{\"Token\":\"abc123\",\"timestamp\":\"1700000000\"}}")
        assertEquals("abc123", bindNew.token); assertEquals("1700000000", bindNew.ts); assertEquals("0", bindNew.rc)
        val bindOld = Proto.parsePair("{\"ResultCode\":\"0\",\"Result\":{\"timestamp\":1609430587}}")
        assertNull(bindOld.token); assertEquals("1609430587", bindOld.ts)
        val confirm = Proto.parsePair("{\"ResultCode\":\"0\",\"Result\":{\"bindkey\":\"k9\"}}")
        assertEquals("k9", confirm.token)
        val empty = Proto.parsePair("{\"ResultCode\":\"0\",\"Result\":{\"token\":\"\"}}")
        assertNull(empty.token)
    }

    @Test fun userIdIs16Hex() {
        val id = Proto.newUserId()
        assertTrue(Regex("^[0-9a-f]{16}$").matches(id))
    }

    @Test fun fileListParsing() {
        val body = """{"ResultCode":"0","Result":[
            {"name":"NO20261218-080100-000110F.MP4","path":"\/\/mnt\/sd\/Normal\/Front","size":"104857600","type":"4","time":"20261218-080100","rs":"1"},
            {"name":"NO20261218-080100-000110F.THM","path":"//mnt/sd/Normal/.s_Front","size":"1000","type":"4"},
            {"name":"EV20261218-080200-000111F.MP4","path":"//mnt/sd/Event/Front","size":"50","type":"1"},
            {"name":"../x","path":"//mnt/sd","type":"4"}
        ]}"""
        val fl = Proto.parseFileList(body, "4")
        assertEquals("0", fl.rc); assertEquals(4, fl.rawCount)
        assertEquals(1, fl.files.size)
        val f = fl.files[0]
        assertEquals("//mnt/sd/Normal/Front/NO20261218-080100-000110F.MP4", f.url)
        assertEquals(104857600L, f.size); assertTrue(f.rear)
        assertEquals(2, Proto.parseFileList(body, null).files.size)
        assertTrue(Proto.parseFileList("{\"ResultCode\":\"-6677\"}").files.isEmpty())
        assertTrue(Proto.parseFileList("garbage").files.isEmpty())
    }

    @Test fun sdpVideoDetection() {
        val sdp = "v=0\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\nm=audio 0 RTP/AVP 97\r\n"
        assertEquals("H264", Proto.sdpVideo(sdp)); assertEquals(2, Proto.sdpTracks(sdp))
        assertNull(Proto.sdpVideo("v=0\r\nm=audio 0 RTP/AVP 97\r\n"))
        assertEquals("video", Proto.sdpVideo("m=video 0 RTP/AVP 26\r\n"))
    }
}
