package app.withpic.dashpic

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** 재부팅·앱 업데이트 뒤 사용자가 앱을 열지 않아도 중계를 다시 켠다(자동 시작 설정 시). */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED && intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        if (!Prefs(ctx).autoStart) return
        runCatching { RelayService.start(ctx) }
            .onFailure { android.util.Log.w("dashpic", "자동 시작 실패: ${it.message}") }
    }
}
