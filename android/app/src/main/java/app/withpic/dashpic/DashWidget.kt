package app.withpic.dashpic

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews

/** 4차 10: 홈 화면 위젯 — 대시캠·녹화·서버 상태 한 줄 + '지금 보존' 버튼 */
class DashWidget : AppWidgetProvider() {
    override fun onUpdate(ctx: Context, mgr: AppWidgetManager, ids: IntArray) {
        for (id in ids) mgr.updateAppWidget(id, views(ctx, last))
    }

    companion object {
        @Volatile private var last = "대시픽 · 중계를 켜 주세요"

        private fun views(ctx: Context, text: String) = RemoteViews(ctx.packageName, R.layout.widget_dash).apply {
            setTextViewText(R.id.w_status, text)
            setOnClickPendingIntent(R.id.w_preserve, PendingIntent.getService(ctx, 4,
                Intent(ctx, RelayService::class.java).setAction(RelayService.ACTION_PRESERVE), PendingIntent.FLAG_IMMUTABLE))
            setOnClickPendingIntent(R.id.w_status, PendingIntent.getActivity(ctx, 5, Intent(ctx, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE))
        }

        /** 상태가 바뀌었을 때만 모든 위젯 갱신 */
        fun refresh(ctx: Context, text: String) {
            if (text == last) return
            last = text
            runCatching {
                val mgr = AppWidgetManager.getInstance(ctx)
                val ids = mgr.getAppWidgetIds(ComponentName(ctx, DashWidget::class.java))
                if (ids.isNotEmpty()) mgr.updateAppWidget(ids, views(ctx, text))
            }
        }
    }
}
