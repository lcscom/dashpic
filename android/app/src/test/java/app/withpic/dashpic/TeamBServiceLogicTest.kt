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
}
