package app.withpic.dashpic

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneId

class FeatLogicTest {
    private val kst = ZoneId.of("Asia/Seoul")

    @Test fun camTime() {
        val ms = java.time.LocalDateTime.of(2026, 12, 18, 17, 40, 5).atZone(kst).toInstant().toEpochMilli()
        assertEquals("20261218174005", FeatLogic.camTimeArg(ms, kst))
        assertEquals(ms, FeatLogic.parseCamTime("{\"ResultCode\":\"0\",\"Result\":{\"time\":\"20261218174005\"}}", kst))
        assertEquals(ms, FeatLogic.parseCamTime("{\"Result\":\"2026-12-18 17:40:05\"}", kst))
        assertEquals(1766047205000L, FeatLogic.parseCamTime("{\"Result\":{\"systime\":1766047205}}", kst))
        assertNull(FeatLogic.parseCamTime("{\"ResultCode\":\"-5555\"}", kst))
    }

    @Test fun clockRule() {
        assertFalse(FeatLogic.clockAction(3_000, false))
        assertTrue(FeatLogic.clockAction(60_000, false))
        assertFalse(FeatLogic.clockAction(9 * 3600_000L * 10, false))
        assertTrue(FeatLogic.clockAction(9 * 3600_000L * 10, true))
    }

    @Test fun adas() {
        val cur = FeatLogic.adasSwitches("{\"adas_on\":\"3\",\"adas_lane_departure\":\"0\",\"adas_limber_crash\":\"1\",\"adas_people_crash\":\"0\",\"adas_sens\":\"2\"}")
        assertEquals(mapOf("adas_lane_departure" to "0", "adas_limber_crash" to "1", "adas_people_crash" to "0"), cur)
        assertEquals(mapOf("adas_lane_departure" to "1"), FeatLogic.adasChanges(cur, FeatLogic.HIGHWAY))
        assertEquals(mapOf("adas_lane_departure" to "1", "adas_people_crash" to "1"), FeatLogic.adasChanges(cur, FeatLogic.withPeople(FeatLogic.HIGHWAY, "on")))
        assertEquals(cur, FeatLogic.decodeKv(FeatLogic.encodeKv(cur)))
    }

    @Test fun adasTracker() {
        val t = FeatLogic.AdasTracker({ 80 }, { 50 })
        var now = 0L
        repeat(13) { t.feed(100.0, now); now += 5000 }
        assertEquals("highway", t.profile)
        repeat(30) { t.feed(30.0, now); now += 5000 }
        assertEquals("city", t.profile)
        t.feed(0.0, now)     // 정차는 프로필을 바꾸지 않음
        assertEquals("city", t.profile)
    }

    @Test fun park() {
        val p = FeatLogic.ParkTracker()
        assertNull(p.feed(null, 0))
        assertEquals(0L, p.feed(1.0, 1000))
        assertEquals(200_000L, p.feed(0.0, 201_000))
        assertEquals(0L, p.feed(20.0, 202_000))
    }

    @Test fun quiet() {
        assertTrue(FeatLogic.inHours(23, 23, 6)); assertTrue(FeatLogic.inHours(2, 23, 6)); assertFalse(FeatLogic.inHours(12, 23, 6))
        assertTrue(FeatLogic.inHours(10, 9, 18)); assertFalse(FeatLogic.inHours(10, 5, 5))
        val z = FeatLogic.parseZones("37.5665,126.9780,200;bad;37.4,127.1,50")
        assertEquals(2, z.size)
        assertTrue(FeatLogic.inZones(37.5670, 126.9781, z))
        assertFalse(FeatLogic.inZones(37.60, 126.9780, z))
    }

    @Test fun tpms() {
        assertTrue(FeatLogic.parseTpms("{\"tpms_id_1\":\"0\",\"tpms_id_2\":\"0\",\"press_1\":\"0\"}").isEmpty())
        val t = FeatLogic.parseTpms("{\"tpms_id_1\":\"A1B2\",\"press_1\":\"150\",\"temp_1\":\"30\",\"tpms_id_2\":\"C3D4\",\"press_2\":\"230\",\"temp_2\":\"90\"}")
        assertEquals(2, t.size)
        val w = FeatLogic.tpmsWarn(t, 180, 300, 75)!!
        assertTrue(w.contains("1 공기압 낮음 150"))
        assertTrue(w.contains("2 온도 높음 90"))
    }

    @Test fun counts() {
        val a = FeatLogic.counts("{\"Result\":[{\"type\":\"0\",\"count\":\"10\"},{\"type\":\"1\",\"count\":\"3\"},{\"type\":\"5\",\"count\":\"0\"}]}")
        val b = FeatLogic.counts("{\"Result\":[{\"type\":\"0\",\"count\":\"11\"},{\"type\":\"1\",\"count\":\"3\"},{\"type\":\"5\",\"count\":\"1\"}]}")
        assertEquals(listOf("5"), FeatLogic.grown(a, b))
        assertTrue(FeatLogic.isPhoto("PH20261218-174005-000001F.JPG"))
    }

    @Test fun sd() {
        assertEquals(3000L to 4000L, FeatLogic.sdUsage("{\"sdstate\":\"1\",\"totalspace\":\"4000\",\"freespace\":\"1000\"}"))
        assertNull(FeatLogic.sdUsage("{\"sdstate\":\"1\"}"))
    }

    // ---------- 2차 ----------
    @Test fun clipEpochAndStall() {
        val t = FeatLogic.clipEpoch("NO20261218-174005-000123F.MP4", kst)!!
        assertEquals(java.time.LocalDateTime.of(2026, 12, 18, 17, 40, 5).atZone(kst).toEpochSecond(), t)
        assertNull(FeatLogic.clipEpoch("bad"))
        assertTrue(FeatLogic.recStalled(200, t, t + 200))
        assertFalse(FeatLogic.recStalled(100, t, t + 400))
        assertFalse(FeatLogic.recStalled(400, t, t + 120))
    }

    @Test fun restoreMap() {
        assertEquals("setadasattr.cgi", FeatLogic.restoreCgi("adas_people_crash"))
        assertEquals("setedogattr.cgi", FeatLogic.restoreCgi("edog_on"))
        assertEquals("setparkingsens.cgi", FeatLogic.restoreCgi("collision_detection_sens"))
        assertNull(FeatLogic.restoreCgi("wifikey"))
        assertNull(FeatLogic.restoreCgi("adas_x;reset"))
        assertEquals(mapOf("edog_on" to "1", "edog_photo_enable" to "0"), FeatLogic.switches("edog_", "{\"edog_on\":\"1\",\"edog_photo_enable\":0,\"adas_on\":\"1\"}"))
    }

    @Test fun approach() {
        assertTrue(FeatLogic.nearVehicle(100f, 400f, 700f, 700f, 1280, 720))
        assertFalse(FeatLogic.nearVehicle(100f, 100f, 300f, 300f, 1280, 720))   // 멀리(위쪽·작음)
        val h = listOf(FeatLogic.Seen(1000, .5f, .5f), FeatLogic.Seen(1200, .55f, .52f), FeatLogic.Seen(100, .5f, .5f))
        assertTrue(FeatLogic.isRepeat(h, 1300, .52f, .5f))
        assertFalse(FeatLogic.isRepeat(h, 1300, .9f, .1f))
        assertEquals(0.4f, FeatLogic.nightScore(0.5f, 22), 1e-6f)
        assertEquals(0.5f, FeatLogic.nightScore(0.5f, 12), 1e-6f)
    }

    @Test fun volt() {
        assertEquals(12.4, FeatLogic.voltage("{\"usbsupply\":\"1\",\"voltage\":\"12400\"}")!!, 1e-9)
        assertEquals(11.9, FeatLogic.voltage("{\"car_volt\":11.9}")!!, 1e-9)
        assertNull(FeatLogic.voltage("{\"usbsupply\":\"1\"}"))
    }

    @Test fun nmea() {
        val p = FeatLogic.parseRmc("\$GNRMC,084005.00,A,3733.9900,N,12658.6800,E,27.0,90.5,181226,,,A*6C")!!
        assertEquals(java.time.LocalDateTime.of(2026, 12, 18, 8, 40, 5).atZone(java.time.ZoneOffset.UTC).toEpochSecond(), p.ts)
        assertEquals(37.5665, p.lat, 1e-4); assertEquals(126.978, p.lon, 1e-4); assertEquals(50.0, p.kmh!!, 0.1)
        assertNull(FeatLogic.parseRmc("\$GNRMC,084005.00,V,,,,,,,181226,,,N*00"))
        assertEquals(listOf("/mnt/sd/GPSData/20261218.txt", "//mnt/sd/gps/a.log"),
            FeatLogic.gpsFiles("{\"Result\":[{\"path\":\"\\/mnt\\/sd\\/GPSData\\/20261218.txt\"},{\"p\":\"//mnt/sd/gps/a.log\"}]}"))
    }

    // ---------- 3차 ----------
    @Test fun motion() {
        val w = 64; val h = 36
        val a = IntArray(w * h) { 100 }
        val bright = IntArray(w * h) { 160 }                 // 화면 전체가 밝아짐(조명) → 변화 아님
        assertEquals(0.0, FeatLogic.motionRatio(a, bright, w, h, "all"), 1e-9)
        val obj = a.copyOf(); for (y in 24 until 36) for (x in 10 until 26) obj[y * w + x] = 220   // 아래쪽에 물체
        val rb = FeatLogic.motionRatio(a, obj, w, h, "bottom")
        assertTrue(rb > 0.15)
        assertEquals(0.0, FeatLogic.motionRatio(a, obj, w, h, "right"), 1e-9)      // 오른쪽 절반은 그대로
        assertTrue(FeatLogic.motionRatio(a, obj, w, h, "all") < rb)
        assertEquals(0.0, FeatLogic.motionRatio(a, IntArray(3), w, h, "all"), 1e-9)
        assertTrue(FeatLogic.boxInRoi("bottom", .5f, .8f)); assertFalse(FeatLogic.boxInRoi("bottom", .5f, .2f))
    }

    @Test fun loiter() {
        val t = FeatLogic.LoiterTracker(120)
        assertEquals(0L, t.feed(1000, .5f, .6f))
        assertEquals(60L, t.feed(1060, .52f, .6f))
        assertEquals(0L, t.feed(1070, .9f, .1f))            // 다른 자리 = 다른 사람
        assertEquals(90L, t.feed(1090, .5f, .62f))
        assertEquals(0L, t.feed(1400, .5f, .6f))            // 오래 끊기면 새로
    }

    // ---------- 5차 1 명령 검증표 ----------
    @Test fun readBackVerdicts() {
        val menu = """{"ResultCode":"0","volume_level":"3","volum_mute_enable":"1","speedUnit":0}"""
        assertEquals(FeatLogic.Verdict.VERIFIED, FeatLogic.readBack("volum_mute_enable", "1", listOf(menu)))
        assertEquals(FeatLogic.Verdict.MISMATCH, FeatLogic.readBack("volume_level", "5", listOf(menu)))
        assertEquals(FeatLogic.Verdict.VERIFIED, FeatLogic.readBack("speedUnit", "0", listOf(null, menu)))      // 숫자 값·앞 응답 없음
        assertEquals(FeatLogic.Verdict.VERIFIED, FeatLogic.readBack("voltage_threshold", "12", listOf("""{"voltage_threshold":"12.0"}""")))   // 12 == 12.0
        assertEquals(FeatLogic.Verdict.UNCONFIRMED, FeatLogic.readBack("adas_fcw", "1", listOf(menu)))
        assertEquals(listOf("getadasattr.cgi"), FeatLogic.readBackSources("adas_fcw"))
        assertEquals(listOf("getparkingattr.cgi", "getAllMenu.cgi"), FeatLogic.readBackSources("collision_detection_sens"))
        assertEquals(listOf("getAllMenu.cgi"), FeatLogic.readBackSources("volume_level"))
    }

    @Test fun blockAfterTwoFailuresAndUnblockOnVerify() {
        var r = FeatLogic.nextRec(null, "setadasattr.cgi", "adas_fcw", "1", FeatLogic.Verdict.MISMATCH, 1)
        assertFalse(r.blocked); assertEquals(1, r.streak)
        r = FeatLogic.nextRec(r, "setadasattr.cgi", "adas_fcw", "1", FeatLogic.Verdict.UNCONFIRMED, 2)
        assertFalse(r.blocked); assertEquals(1, r.streak)                                  // 확인 불가는 세지 않음
        r = FeatLogic.nextRec(r, "setadasattr.cgi", "adas_fcw", "1", FeatLogic.Verdict.REJECTED, 3)
        assertTrue(r.blocked); assertEquals(2, r.fail); assertEquals(1, r.unk)
        r = FeatLogic.nextRec(r, "setadasattr.cgi", "adas_fcw", "1", FeatLogic.Verdict.VERIFIED, 4)
        assertFalse(r.blocked); assertEquals(0, r.streak); assertEquals(1, r.ok)
    }

    @Test fun verifyTargetsUseCurrentValues() {
        val t = FeatLogic.verifyTargets(listOf("""{"volume_level":"3","volum_mute_enable":"0"}""", """{"collision_detection_sens":"2"}""", """{"adas_fcw":"1","adas_ldw":"0"}""", null))
        assertEquals("setspeakervolume.cgi" to "3", t["volume_level"])
        assertEquals("setparkingsens.cgi" to "2", t["collision_detection_sens"])
        assertEquals("setadasattr.cgi" to "0", t["adas_ldw"])
        assertFalse(t.containsKey("speedUnit"))
    }
}
