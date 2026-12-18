package app.withpic.dashpic

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** 재부팅·앱 업데이트 뒤 사용자가 앱을 열지 않아도 중계를 다시 켠다(자동 시작 설정 시). */
class BootReceiver : BroadcastReceiver() {
    private val actions = setOf(
        Intent.ACTION_BOOT_COMPLETED,
        Intent.ACTION_MY_PACKAGE_REPLACED,
        "android.intent.action.QUICKBOOT_POWERON",       // 일부 제조사(샤오미·HTC 등)의 빠른 부팅
        "com.htc.intent.action.QUICKBOOT_POWERON",
    )

    override fun onReceive(ctx: Context, intent: Intent) {
        if (intent.action !in actions) return
        CrashLog.install(ctx)
        if (!Prefs(ctx).autoStart) return
        // 부팅·패키지 교체 브로드캐스트는 백그라운드 포그라운드 서비스 시작 예외 대상. 그래도 거부되면 start()가 기록만 하고 넘어간다.
        if (!RelayService.start(ctx)) android.util.Log.w("dashpic", "자동 시작 실패(${intent.action})")
    }
}
