package app.withpic.dashpic

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * 5차 7 에뮬레이터 전 구간 테스트: 진짜 앱(RelayService) → 가짜 A810(test/fake-a810.js) → 진짜 서버.
 * 에뮬레이터에서 호스트 PC는 10.0.2.2. CI(.github/workflows/e2e-emulator.yml)가 서버·가짜 대시캠을 먼저 띄운다.
 * 인자: -e server http://10.0.2.2:8099 -e token agenttok -e cam 10.0.2.2:18081
 * 확인: 서버 연결 → 충격 클립(전·후방) 받기 → 서버로 올리기. 서버 쪽 확인(목록·재생)은 CI 스크립트가 API로.
 */
@RunWith(AndroidJUnit4::class)
class RelayE2eTest {
    private fun waitFor(sec: Int, what: String, cond: () -> Boolean) {
        val until = System.currentTimeMillis() + sec * 1000L
        while (System.currentTimeMillis() < until) { if (cond()) return; Thread.sleep(500) }
        val s = Bus.state.value
        throw AssertionError("$what 시간 초과 — tunnel=${s.tunnel} camLinked=${s.camLinked} paired=${s.paired} downloaded=${s.downloaded} uploaded=${s.uploaded}\n" +
            Bus.logs.value.take(40).joinToString("\n"))
    }

    @Test fun relayDownloadsEventClipAndUploadsToServer() {
        val args = InstrumentationRegistry.getArguments()
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        val prefs = Prefs(ctx)
        prefs.serverUrl = args.getString("server") ?: "http://10.0.2.2:8099"
        prefs.agentToken = args.getString("token") ?: "agenttok"
        prefs.e2eCam = args.getString("cam") ?: "10.0.2.2:18081"
        prefs.camToken = "faketoken123"      // 페어링 단계는 건너뜀(가짜 대시캠은 이 토큰을 받는다)
        prefs.uploadPolicy = "events"
        prefs.fLiteUpload = false            // 에뮬레이터 인코더 대신 원본을 바로
        assertTrue("중계 시작", RelayService.start(ctx))
        waitFor(60, "서버 연결") { Bus.state.value.tunnel == "연결됨" }
        waitFor(60, "대시캠 연결") { Bus.state.value.camLinked }
        waitFor(180, "충격 클립 받기") { Bus.state.value.downloaded >= 1 }
        waitFor(180, "서버로 올리기") { Bus.state.value.uploaded >= 1 }
        assertEquals("연결됨", Bus.state.value.tunnel)
        RelayService.stop(ctx)
    }
}
