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
}
