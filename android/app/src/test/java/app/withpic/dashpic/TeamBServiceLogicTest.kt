package app.withpic.dashpic

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TeamBServiceLogicTest {
    @Test fun kstDayRollsAtKoreanMidnight() {
        // 2026-12-17T14:59:59Z = KST 23:59:59, 15:00:00Z = KST 다음날 00:00
        assertEquals("2026-12-17", ServiceLogic.kstDay(1_797_519_599_000L))
        assertEquals("2026-12-18", ServiceLogic.kstDay(1_797_519_600_000L))
    }

    @Test fun serverRecordingText() {
        val t = 1_000_000L
        fun x(on: Boolean = true, rec: Int = 1, shot: Int = 1, why: String = "", at: Long = t) = ServiceLogic.srvText(ServiceLogic.SrvRec(on, false, rec, shot, why, at), true, true, t)
        assertEquals("서버가 녹화 중", x().first); assertEquals(true, x().third)
        assertEquals("녹화 중 · 캡처 멈춤", x(shot = -1).first)
        assertEquals("라이브가 서버에 안 옴", x(rec = 600).first)
        assertEquals("데이터 예산", x(on = false, why = "데이터 예산").second)
        assertEquals("서버 상태 확인 중", x(at = t - 200_000).first)
        assertEquals("서버 연결 안 됨", ServiceLogic.srvText(null, true, false, t).first)
        assertEquals("대시캠 연결 대기", ServiceLogic.srvText(null, false, true, t).first)
    }

    @Test fun statusLineFormat() {
        assertEquals("받음 3 · 올림 2 · 대기 7", ServiceLogic.statusLine(3, 2, 7))
    }

    @Test fun refreshThrottledToTenSeconds() {
        assertTrue(ServiceLogic.shouldRefresh(null, "a", 0, 10_000))
        assertFalse(ServiceLogic.shouldRefresh("a", "a", 0, 60_000))       // 같은 내용
        assertFalse(ServiceLogic.shouldRefresh("a", "b", 5_000, 14_999))   // 10초 안
        assertTrue(ServiceLogic.shouldRefresh("a", "b", 5_000, 15_000))
    }

    @Test fun rangeJudgement() {
        val total = 10L * 1024 * 1024
        assertEquals(ServiceLogic.RangeResult.APPEND, ServiceLogic.judgeRange(0, 2_097_151, total, 2_097_152))
        assertEquals(ServiceLogic.RangeResult.APPEND, ServiceLogic.judgeRange(0, 2_097_151, total, 1000))       // 일부만 옴
        assertEquals(ServiceLogic.RangeResult.EMPTY, ServiceLogic.judgeRange(100, 199, total, 0))              // 무한 반복 방지
        assertEquals(ServiceLogic.RangeResult.FULL_BODY, ServiceLogic.judgeRange(2_097_152, 4_194_303, total, total.toInt()))
        assertEquals(ServiceLogic.RangeResult.TOO_LONG, ServiceLogic.judgeRange(2_097_152, 4_194_303, total, 3_000_000))
    }

    @Test fun uploadCodes() {
        assertEquals(ServiceLogic.UpAction.OK, ServiceLogic.uploadAction(200))
        assertEquals(ServiceLogic.UpAction.RESYNC, ServiceLogic.uploadAction(409))
        assertEquals(ServiceLogic.UpAction.RESYNC, ServiceLogic.uploadAction(416))
        assertEquals(ServiceLogic.UpAction.AUTH, ServiceLogic.uploadAction(401))
        assertEquals(ServiceLogic.UpAction.BAD_REQUEST, ServiceLogic.uploadAction(400))
        assertEquals(ServiceLogic.UpAction.RETRY, ServiceLogic.uploadAction(503))
        assertEquals(ServiceLogic.UpAction.RETRY, ServiceLogic.uploadAction(429))
    }

    @Test fun backoffCapped() {
        assertEquals(3000L, ServiceLogic.backoffMs(0))
        assertEquals(9000L, ServiceLogic.backoffMs(3))
        assertEquals(60_000L, ServiceLogic.backoffMs(100))
    }

    @Test fun prunePlanDeletesUploadedNormalFirstAndKeepsNewest() {
        val e = listOf(
            ServiceLogic.Entry("EV20261201-080000-000001F.MP4", 100, false),
            ServiceLogic.Entry("NO20261201-080000-000002F.MP4", 100, false),
            ServiceLogic.Entry("NO20261202-080000-000003F.MP4", 100, true),
            ServiceLogic.Entry("NO20261203-080000-000004F.MP4", 100, false),
        )
        assertTrue(ServiceLogic.planPrune(e, 400).isEmpty())
        assertEquals(listOf("NO20261202-080000-000003F.MP4"), ServiceLogic.planPrune(e, 300).map { it.name })
        assertEquals(listOf("NO20261202-080000-000003F.MP4", "NO20261201-080000-000002F.MP4"),
            ServiceLogic.planPrune(e, 200).map { it.name })
        // 방금 받은 클립은 지우지 않는다
        val keep = setOf("NO20261202-080000-000003F.MP4")
        assertEquals(listOf("NO20261201-080000-000002F.MP4"), ServiceLogic.planPrune(e, 300, keep).map { it.name })
    }

    @Test fun clipSortNewestFirstFrontBeforeRear() {
        val names = listOf("NO20261201-080000-000001R.MP4", "EV20261202-070000-000002F.MP4", "NO20261201-080000-000001F.MP4")
        assertEquals(listOf("EV20261202-070000-000002F.MP4", "NO20261201-080000-000001F.MP4", "NO20261201-080000-000001R.MP4"),
            names.sortedByDescending { ServiceLogic.clipSortKey(it) })
    }

    // ---------- 5차 2 월 예산 · 3 서버 장애 감시 ----------
    @Test fun dataStageAndPolicy() {
        assertEquals("normal", ServiceLogic.dataStage(9_000_000_000, 0))
        assertEquals("normal", ServiceLogic.dataStage(3_999_000_000, 5000))
        assertEquals("events", ServiceLogic.dataStage(4_000_000_000, 5000))
        assertEquals("lite", ServiceLogic.dataStage(5_000_000_000, 5000))
        assertEquals("events", ServiceLogic.effectivePolicy("all", "events"))
        assertEquals("events", ServiceLogic.effectivePolicy("all", "lite"))
        assertEquals("none", ServiceLogic.effectivePolicy("none", "lite"))
        assertEquals("all", ServiceLogic.effectivePolicy("all", "normal"))
        assertEquals("2026-12", ServiceLogic.kstMonth(1798729200000 - 1))   // 2026-12-31 23:59:59 KST
        assertEquals("2027-01", ServiceLogic.kstMonth(1798729200000))       // 2027-01-01 00:00 KST
        assertEquals(1796050800000, ServiceLogic.kstMonthStartMs(1797600000000))   // → 2026-12-01 00:00 KST
    }

    @Test fun watchStep() {
        val m = 60_000L
        assertEquals("", ServiceLogic.watchStep(null, 100 * m, 10, null, 0))                 // 연결됨
        assertEquals("", ServiceLogic.watchStep(0, 5 * m, 10, false, 0))                     // 아직 10분 안 됨
        assertEquals("alert", ServiceLogic.watchStep(0, 11 * m, 10, false, 0))
        assertEquals("", ServiceLogic.watchStep(0, 11 * m, 10, true, 0))                     // 서버는 살아 있음(폰 쪽 문제)
        assertEquals("", ServiceLogic.watchStep(0, 60 * m, 10, false, 11 * m))               // 6시간 안 다시 안 보냄
        assertEquals("alert", ServiceLogic.watchStep(0, 7 * 60 * m, 10, false, 11 * m))
        assertEquals("recovered", ServiceLogic.watchStep(null, 8 * 60 * m, 10, true, 11 * m))
    }

    // ---------- 최신 우선 연속 동기화 ----------
    @Test fun latestFirstOrder() {
        val names = listOf("NO20261219-100000-000001F.MP4", "NO20261219-100200-000003F.MP4", "EV20261219-090000-000009F.MP4",
            "NO20261219-100100-000002F.MP4", "PA20261219-095000-000010F.MP4", "NO20261219-100200-000003R.MP4")
        val order = names.sortedWith(compareBy({ ServiceLogic.downloadRank(it, false).first }, { ServiceLogic.downloadRank(it, false).second }))
        assertEquals(listOf("PA20261219-095000-000010F.MP4", "EV20261219-090000-000009F.MP4",       // 충격·주차 먼저, 그 안에서 최신 먼저
            "NO20261219-100200-000003F.MP4", "NO20261219-100200-000003R.MP4",                         // 주행은 최신 먼저(같은 시각은 전방 먼저)
            "NO20261219-100100-000002F.MP4", "NO20261219-100000-000001F.MP4"), order)
        assertEquals(0, ServiceLogic.downloadRank("NO20261219-100000-000001F.MP4", true).first)          // 고른 것은 맨 앞
    }

    @Test fun clipAtTime() {
        val names = listOf("NO20261219-140700-000100F.MP4", "NO20261219-140800-000101F.MP4", "NO20261219-140800-000101R.MP4", "EV20261219-140830-000102F.MP4", "NO20261219-140900-000103F.MP4")
        val t = ServiceLogic.clipStartSec("NO20261219-140815-000000F.MP4")!!   // 14:08:15 KST
        assertEquals(1797656895L, t)
        assertEquals("NO20261219-140800-000101F.MP4", ServiceLogic.clipAt(names, t, false))
        assertEquals("NO20261219-140800-000101R.MP4", ServiceLogic.clipAt(names, t, true))
        assertEquals("EV20261219-140830-000102F.MP4", ServiceLogic.clipAt(names, t + 20, false))   // 충격 클립이 더 늦게 시작
        assertEquals(null, ServiceLogic.clipAt(names, t + 3600, false))
    }

    @Test fun backlogAndWindow() {
        // 전방·후방 쌍 35분 = 70개 → 최신 60개(30분 쌍)만 남김
        val l = (1..35).flatMap { listOf("NO20261219-10%02d00-0000%02dF.MP4".format(it, it), "NO20261219-10%02d00-0000%02dR.MP4".format(it, it)) }
        val drop = ServiceLogic.backlogDrop(l)
        assertEquals(10, drop.size)
        assertTrue(drop.all { d -> l.sortedByDescending { ServiceLogic.clipSortKey(it) }.take(60).none { it == d } })   // 오래된 것만 뺌
        assertTrue("앞뒤가 같은 분끼리 같이 빠짐", drop.map { it.substring(0, 17) }.toSet().size == 5)
        assertTrue(ServiceLogic.backlogDrop(l.take(60)).isEmpty())
        val now = 1797651600000L   // 2026-12-19 12:40 KST
        assertTrue(ServiceLogic.withinBacklog("NO20261219-103000-000001F.MP4", now, 3))
        assertFalse(ServiceLogic.withinBacklog("NO20261219-090000-000001F.MP4", now, 3))
        assertFalse(ServiceLogic.withinBacklog("NO20261219-130000-000001F.MP4", now, 3))   // 미래(시계 어긋남)는 아님
        assertFalse(ServiceLogic.withinBacklog("bad", now, 3))
    }
}
