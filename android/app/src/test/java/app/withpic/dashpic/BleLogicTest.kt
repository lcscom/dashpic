package app.withpic.dashpic

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.UUID

class BleLogicTest {
    @Test fun uuidForms() {
        assertEquals(UUID.fromString("0000fff1-0000-1000-8000-00805f9b34fb"), BleLogic.uuid("FFF1"))
        assertEquals(UUID.fromString("0000fff1-0000-1000-8000-00805f9b34fb"), BleLogic.uuid("0xfff1"))
        assertEquals(UUID.fromString("6e400002-b5a3-f393-e0a9-e50e24dcca9e"), BleLogic.uuid("6E400002-B5A3-F393-E0A9-E50E24DCCA9E"))
        assertNull(BleLogic.uuid("xyz"))
    }

    @Test fun parseSteps() {
        val l = BleLogic.parse("n:fff2; w:0000fff0-0000-1000-8000-00805f9b34fb/fff1:01 02 0a\nd:500\nc:#0x2a:ff;r:#42; // 메모")
        assertEquals(listOf('n', 'w', 'd', 'c', 'r'), l.map { it.op })
        assertEquals(UUID.fromString("0000fff0-0000-1000-8000-00805f9b34fb"), l[1].svc)
        assertEquals("01020a", BleLogic.toHex(l[1].value))
        assertEquals(500L, l[2].ms)
        assertEquals(42, l[3].handle); assertEquals(42, l[4].handle)
        assertNull(BleLogic.parseOrNull("w:fff1"))          // 값 없음
        assertNull(BleLogic.parseOrNull("w:fff1:0g"))       // hex 오류
        assertNull(BleLogic.parseOrNull("x:fff1"))          // 동작 오류
        assertTrue(BleLogic.parse("").isEmpty())
    }

    @Test fun camMatch() {
        assertTrue(BleLogic.isCam("70mai_A810_1a2b", "AA:BB:CC:DD:EE:FF", "", ""))
        assertTrue(BleLogic.isCam("A810-2", null, "", ""))
        assertFalse(BleLogic.isCam("Galaxy Watch", "11:22:33:44:55:66", "", ""))
        assertTrue(BleLogic.isCam(null, "aa:bb:cc:dd:ee:ff", "AA:BB:CC:DD:EE:FF", ""))   // 저장된 주소
        assertTrue(BleLogic.isCam("MYCAM", null, "", "^mycam"))
        assertTrue(BleLogic.isCam("70mai", null, "", "(bad"))                            // 잘못된 규칙 → 기본 규칙
    }

    @Test fun cooldown() {
        assertEquals(20_000L, BleLogic.cooldownMs(0)); assertEquals(40_000L, BleLogic.cooldownMs(1)); assertEquals(300_000L, BleLogic.cooldownMs(9))
    }
}
