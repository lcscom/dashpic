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
}
