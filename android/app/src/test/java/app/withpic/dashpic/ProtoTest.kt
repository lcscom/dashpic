package app.withpic.dashpic

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProtoTest {
    // 근거: alu.dog "Reverse engineering the 70mai app" 캡처 로그
    //   BindByBanya.cgi?&-usr=1935132&-signkey=b2426fa07ce70ff41695914749e2aa98
    //   UserconfirmByBanya.cgi?&-timestamp=1609430587&-signkey=6a75e5041f9c63626c7df138aa20cdfd
    @Test fun pairingKeysMatchCapturedTraffic() {
        assertEquals("b2426fa07ce70ff41695914749e2aa98", Proto.pairKey("1935132"))
        assertEquals("6a75e5041f9c63626c7df138aa20cdfd", Proto.pairKey("1609430587"))
    }

    // 근거: A810 공식 앱 디컴파일 기반 구현(ClanSlum_Kino dashcamApi.ts computeAuthSignkey·registerClient):
    //   앞에 '&' 없음, -source=wifi가 항상 마지막, signkey = md5("<cgi>?<params>&-timestamp=<ts>" + token)
    @Test fun signedQueryHashesCgiQueryAndToken() {
        val q = Proto.signedQuery("client.cgi", listOf("operation" to "register", "ip" to "192.168.0.20"), 1638893029, "TOKEN")
        val expect = "-operation=register&-ip=192.168.0.20&-source=wifi&-timestamp=1638893029"
        assertEquals("?$expect&-signkey=" + Proto.md5("client.cgi?${expect}TOKEN"), q)
        val bare = Proto.signedQuery("getwifi.cgi", emptyList(), 1, "T")
        assertEquals("?-source=wifi&-timestamp=1&-signkey=" + Proto.md5("getwifi.cgi?-source=wifi&-timestamp=1T"), bare)
        // 키에 '-'가 이미 붙어 있거나 source를 따로 넘겨도 한 번만
        assertEquals("-enable=1&-source=wifi", Proto.paramStr(listOf("-enable" to "1", "source" to "x")))
    }

    // 근거: Mapillary 포럼의 A810 계열 GPSData000001.txt 샘플, GPXSee·dashcam-gpx-converter의 [5]=0.01 m/s 해석
    @Test fun parsesGpsLine() {
        val g = Proto.parseGpsLine("1739607152,A,-34.913266,-56.175650,34700,138,-2,84,46,0,0,0,0")!!
        assertEquals(1739607152L, g.ts)
        assertTrue(g.fix)
        assertEquals(-34.913266, g.lat, 1e-9)
        assertEquals(-56.175650, g.lon, 1e-9)
        assertEquals(4.968, g.speedKmh!!, 1e-9)
        assertNull(g.clip)
    }

    // 근거: davewins/70mai-dashcam-sync README의 A800SE 줄 형식(줄 끝에 녹화 중 클립 이름)
    @Test fun parsesClipNameAndNoFix() {
        val g = Proto.parseGpsLine("1790845997,A,51.98,-2.14,0,500,0,0,0,NO20261001-181229-008817F.MP4,0,0,0")!!
        assertEquals("NO20261001-181229-008817F.MP4", g.clip)
        assertFalse(Proto.parseGpsLine("1790845997,V,0.000000,0.000000,0,0,0,0,0,0,0,0,0")!!.fix)
        assertNull(Proto.parseGpsLine("\$V02"))
        assertNull(Proto.parseGpsLine("garbage"))
        assertNull(Proto.parseGpsLine(""))
    }

    @Test fun clipFileNames() {
        val m = Proto.FILE_RE.matchEntire("EV20261218-080100-000110R.MP4")!!
        assertEquals("EV", m.groupValues[1]); assertEquals("R", m.groupValues[5])
        assertNull(Proto.FILE_RE.matchEntire("../etc/passwd"))
    }

    @Test fun tunnelFrameRoundTrip() {
        val payload = "554".toByteArray()
        val f = Proto.unframe(Proto.frame(1, 0x7fff_fff0, payload))!!
        assertEquals(1, f.type); assertEquals(0x7fff_fff0, f.id); assertArrayEquals(payload, f.payload)
        val d = Proto.unframe(Proto.frame(2, 7, ByteArray(10) { it.toByte() }, 2, 5))!!
        assertArrayEquals(byteArrayOf(2, 3, 4, 5, 6), d.payload)
        assertNull(Proto.unframe(byteArrayOf(1, 2)))
        // 서버(Node) 쪽 형식과 동일: [type:1][id:4 big-endian]
        assertArrayEquals(byteArrayOf(3, 0, 0, 1, 0), Proto.frame(3, 256))
    }

    @Test fun uploadOrderEventsFirstThenRequestedThenOldest() {
        val ev = "EV20261218-090000-000200F.MP4"
        val noOld = "NO20261218-080000-000100F.MP4"
        val noNew = "NO20261218-085900-000190F.MP4"
        val sorted = listOf(noNew to false, noOld to false, ev to false, noNew to true).sortedBy { Proto.uploadOrder(it.first, it.second) }
        assertEquals(listOf(ev to false, noNew to true, noOld to false, noNew to false), sorted)
    }

    @Test fun pruneKeepsUnuploadedEventsLast() {
        val items = listOf("EV20261210-090000-000001F.MP4" to false, "NO20261217-080000-000002F.MP4" to false,
            "EV20261201-090000-000003F.MP4" to true, "NO20261218-080000-000004F.MP4" to true)
        val order = items.sortedBy { Proto.pruneOrder(it.first, it.second) }.map { it.first.substring(18, 24) }
        assertEquals(listOf("000004", "000002", "000003", "000001"), order)
    }

    @Test fun thumbnailUrlLikeOfficialAlbum() {
        val f = Proto.CamFile("NO20260304-210826-000196F.MP4", "//mnt/sd/Normal/Front", 1L, "4", "", false)
        assertEquals("//mnt/sd/Normal/.s_Front/NO20260304-210826-000196F.THM", Proto.thumbUrl(f))
    }

    @Test fun rearMatchedByNearestTimeNotName() {
        val fronts = listOf("NO20261218-165016-054150F.MP4", "NO20261218-165116-054151F.MP4", "EV20261218-165020-000010F.MP4")
        val rears = listOf("NO20261218-165017-054170R.MP4", "NO20261218-165118-054171R.MP4", "NO20261218-170000-054200R.MP4")
        val m = Proto.matchRear(fronts, rears)
        assertEquals("NO20261218-165017-054170R.MP4", m["NO20261218-165016-054150F.MP4"])
        assertEquals("NO20261218-165118-054171R.MP4", m["NO20261218-165116-054151F.MP4"])
        assertEquals(null, m["EV20261218-165020-000010F.MP4"])   // 종류가 다르면 짝 안 함
    }

    @Test fun tokenHandoffValidation() {
        assertTrue(Proto.validToken("0123456789abcdef0123456789abcdef0123456789abcdef"))
        assertFalse(Proto.validToken(""))
        assertFalse(Proto.validToken("short"))
        assertFalse(Proto.validToken("0123456789ABCDEF0123456789abcdef0123456789abcdef"))   // 대문자·다른 문자는 거절
        assertFalse(Proto.validToken("../../0123456789abcdef0123456789abcdef0123456789"))
    }
}
