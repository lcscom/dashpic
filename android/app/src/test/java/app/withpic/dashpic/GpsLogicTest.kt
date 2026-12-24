package app.withpic.dashpic

import app.withpic.dashpic.GpsLogic.State
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class GpsLogicTest {
    private fun st(enabled: Boolean = true, fine: Boolean = true, coarse: Boolean = true, on: Boolean = true, fg: Boolean = true, age: Long? = null) =
        GpsLogic.state(enabled, fine, coarse, on, fg, age)

    @Test fun reasons() {
        assertEquals(State.OFF_BY_SETTING, st(enabled = false))
        assertEquals(State.NO_PERMISSION, st(fine = false, coarse = false))
        assertEquals(State.COARSE_ONLY, st(fine = false))
        assertEquals(State.LOCATION_OFF, st(on = false))
        assertEquals(State.BACKGROUND_BLOCKED, st(fg = false))
        assertEquals(State.WAITING, st())
        assertEquals(State.OK, st(age = 3))
        assertEquals(State.OK, st(fg = false, age = 3))     // 실제로 오고 있으면 막힘이라고 하지 않는다
        assertEquals(State.LOST, st(age = 45))
    }

    @Test fun retryOnlyWhenStalled() {
        assertFalse(GpsLogic.shouldRetry(State.WAITING, 10, 100))
        assertTrue(GpsLogic.shouldRetry(State.WAITING, 25, 30))
        assertFalse(GpsLogic.shouldRetry(State.LOST, 25, 10))
        assertFalse(GpsLogic.shouldRetry(State.OK, 100, 100))
        assertFalse(GpsLogic.shouldRetry(State.LOCATION_OFF, 100, 100))
    }

    /** 실제 A810 값: 맞춘 뒤에도 -28808초 그대로 */
    @Test fun camClockOtherBase() {
        assertEquals(-28_808_000L, FeatLogic.learnClockOffset(-28_808_000L, -28_808_000L))
        assertEquals(null, FeatLogic.learnClockOffset(-28_808_000L, 0L))       // 제대로 맞춰짐
        assertEquals(null, FeatLogic.learnClockOffset(-40_000L, -40_000L))     // 40초는 기준 차이가 아님
        assertEquals(0L, FeatLogic.clockDiff(-28_803_000L, -28_808_000L))
        assertEquals(3_600_000L, FeatLogic.clockDiff(3_600_000L, -28_808_000L))
        assertEquals(-9_000L, FeatLogic.clockDiff(-9_000L, 0L))
    }
}
