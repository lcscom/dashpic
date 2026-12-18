package app.withpic.dashpic

import android.content.Context
import androidx.compose.animation.animateColorAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.PathBuilder
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

// ============================ 카드·텍스트 ============================

internal val CardShape = RoundedCornerShape(16.dp)

/** 기본 카드: 16dp 모서리, 그림자 대신 1dp 외곽선 */
@Composable
internal fun Panel(
    title: String?,
    modifier: Modifier = Modifier,
    trailing: (@Composable () -> Unit)? = null,
    border: Color? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val c = dc
    Column(
        modifier.fillMaxWidth().clip(CardShape).background(c.card).border(1.dp, border ?: c.line, CardShape).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (title != null) Row(Modifier.fillMaxWidth().heightIn(min = 24.dp), verticalAlignment = Alignment.CenterVertically) {
            SectionTitle(title, Modifier.weight(1f))
            trailing?.invoke()
        }
        content()
    }
}

@Composable
internal fun SectionTitle(text: String, modifier: Modifier = Modifier) =
    Text(text, color = dc.muted, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, letterSpacing = .4.sp, modifier = modifier)

@Composable
internal fun Tag(text: String, c: Color) =
    Text(text, color = c, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, maxLines = 1,
        modifier = Modifier.clip(RoundedCornerShape(8.dp)).background(c.copy(alpha = .14f)).padding(horizontal = 8.dp, vertical = 3.dp))

@Composable
internal fun Kv(k: String, v: String, locked: Boolean = false) = Row(Modifier.fillMaxWidth().heightIn(min = 28.dp), verticalAlignment = Alignment.CenterVertically) {
    if (locked) { Icon(Icons.Filled.Lock, "서버에서 관리", tint = dc.muted, modifier = Modifier.size(14.dp)); Spacer(Modifier.width(6.dp)) }
    Text(k, color = dc.muted, fontSize = 14.sp)
    Spacer(Modifier.width(12.dp))
    Text(v, color = dc.txt, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f), textAlign = TextAlign.End,
        style = NumStyle.copy(fontWeight = FontWeight.Medium))
}

@Composable
internal fun Mono(s: String) = Text(s, color = dc.mono, fontSize = 11.sp, fontFamily = FontFamily.Monospace, lineHeight = 15.sp)

@Composable
internal fun Hint(s: String, modifier: Modifier = Modifier) = Text(s, color = dc.muted, fontSize = 13.sp, lineHeight = 19.sp, modifier = modifier)

@Composable
internal fun Field(label: String, v: String, secret: Boolean = false, number: Boolean = false, enabled: Boolean = true, on: (String) -> Unit) =
    OutlinedTextField(v, on, label = { Text(label) }, singleLine = true, enabled = enabled, modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(12.dp),
        visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None,
        keyboardOptions = if (number) KeyboardOptions(keyboardType = KeyboardType.Number) else KeyboardOptions.Default)

/** 행 전체가 눌리는 스위치(48dp 이상) */
@Composable
internal fun Toggle(label: String, v: Boolean, desc: String? = null, on: (Boolean) -> Unit) =
    Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).clip(RoundedCornerShape(10.dp))
        .toggleable(value = v, role = Role.Switch, onValueChange = on).padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(label, color = dc.txt, fontSize = 15.sp)
            if (desc != null) Text(desc, color = dc.muted, fontSize = 12.sp, lineHeight = 17.sp)
        }
        Spacer(Modifier.width(12.dp))
        Switch(checked = v, onCheckedChange = null)
    }

/** 상태 점(색 바뀔 때 부드럽게) */
@Composable
internal fun Dot(c: Color, size: Int = 10) {
    val col by animateColorAsState(c, label = "dot")
    Box(Modifier.size(size.dp).clip(CircleShape).background(col))
}

/** 아이콘 원형 배지 */
@Composable
internal fun IconBadge(icon: ImageVector, tint: Color, size: Int = 40) =
    Box(Modifier.size(size.dp).clip(CircleShape).background(tint.copy(alpha = .14f)), contentAlignment = Alignment.Center) {
        Icon(icon, null, tint = tint, modifier = Modifier.size((size * .5f).dp))
    }

// ============================ 공통 함수 ============================

internal fun gb(b: Long) = if (b >= 1e9) "%.1f GB".format(b / 1e9) else "%.0f MB".format(b / 1e6)

/** 시스템 '애니메이션 제거'(배율 0)면 반복 애니메이션을 멈춘다 */
@Composable
internal fun reducedMotion(): Boolean {
    val ctx = LocalContext.current
    return remember(ctx) { animScale(ctx) == 0f }
}

private fun animScale(ctx: Context): Float = runCatching {
    android.provider.Settings.Global.getFloat(ctx.contentResolver, android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
}.getOrDefault(1f)

/** 페어링 안내 문구의 "(42초)"·"(42초 남음)"에서 남은 초를 읽는다 */
internal fun pairingSeconds(msg: String?): Int? =
    msg?.let { Regex("(\\d+)\\s*초").find(it)?.groupValues?.get(1)?.toIntOrNull() }

// ============================ 직접 그린 아이콘(material-icons-core에 없는 것) ============================

private fun icon(name: String, block: ImageVector.Builder.() -> Unit): ImageVector =
    ImageVector.Builder(name = name, defaultWidth = 24.dp, defaultHeight = 24.dp, viewportWidth = 24f, viewportHeight = 24f)
        .apply(block).build()

private fun ImageVector.Builder.stroke(w: Float = 2f, d: PathBuilder.() -> Unit) {
    path(fill = null, stroke = SolidColor(Color.Black), strokeLineWidth = w, strokeLineCap = StrokeCap.Round,
        strokeLineJoin = StrokeJoin.Round, pathBuilder = d)
}

private fun ImageVector.Builder.solid(d: PathBuilder.() -> Unit) {
    path(fill = SolidColor(Color.Black), pathBuilder = d)
}

/** 대시캠(캠코더) */
internal val IcCam: ImageVector by lazy {
    icon("cam") {
        stroke {
            moveTo(4f, 7f); lineTo(14f, 7f); quadTo(16f, 7f, 16f, 9f); lineTo(16f, 15f); quadTo(16f, 17f, 14f, 17f)
            lineTo(4f, 17f); quadTo(2f, 17f, 2f, 15f); lineTo(2f, 9f); quadTo(2f, 7f, 4f, 7f); close()
        }
        stroke { moveTo(16f, 10.5f); lineTo(22f, 7.5f); lineTo(22f, 16.5f); lineTo(16f, 13.5f) }
    }
}

/** 서버(구름) */
internal val IcCloud: ImageVector by lazy {
    icon("cloud") {
        stroke {
            moveTo(7f, 18f); quadTo(3f, 18f, 3f, 14.5f); quadTo(3f, 11.2f, 6.6f, 11f); quadTo(7.4f, 6f, 12f, 6f)
            quadTo(16.4f, 6f, 17.3f, 10.4f); quadTo(21f, 10.8f, 21f, 14.3f); quadTo(21f, 18f, 17f, 18f); close()
        }
    }
}

/** 클립(필름) */
internal val IcFilm: ImageVector by lazy {
    icon("film") {
        stroke {
            moveTo(5f, 4f); lineTo(19f, 4f); quadTo(20f, 4f, 20f, 5f); lineTo(20f, 19f); quadTo(20f, 20f, 19f, 20f)
            lineTo(5f, 20f); quadTo(4f, 20f, 4f, 19f); lineTo(4f, 5f); quadTo(4f, 4f, 5f, 4f); close()
        }
        stroke { moveTo(8f, 4f); lineTo(8f, 20f); moveTo(16f, 4f); lineTo(16f, 20f) }
        stroke { moveTo(4f, 9f); lineTo(8f, 9f); moveTo(4f, 15f); lineTo(8f, 15f); moveTo(16f, 9f); lineTo(20f, 9f); moveTo(16f, 15f); lineTo(20f, 15f) }
    }
}

/** 복사(겹친 사각형) */
internal val IcCopy: ImageVector by lazy {
    icon("copy") {
        stroke {
            moveTo(10f, 8f); lineTo(18f, 8f); quadTo(20f, 8f, 20f, 10f); lineTo(20f, 18f); quadTo(20f, 20f, 18f, 20f)
            lineTo(10f, 20f); quadTo(8f, 20f, 8f, 18f); lineTo(8f, 10f); quadTo(8f, 8f, 10f, 8f); close()
        }
        stroke { moveTo(16f, 5f); quadTo(16f, 4f, 15f, 4f); lineTo(6f, 4f); quadTo(4f, 4f, 4f, 6f); lineTo(4f, 15f); quadTo(4f, 16f, 5f, 16f) }
    }
}

/** 업로드(위 화살표 + 받침) */
internal val IcUpload: ImageVector by lazy {
    icon("upload") {
        stroke { moveTo(12f, 16f); lineTo(12f, 4f); moveTo(7f, 9f); lineTo(12f, 4f); lineTo(17f, 9f) }
        stroke { moveTo(4f, 15f); lineTo(4f, 19f); quadTo(4f, 20f, 5f, 20f); lineTo(19f, 20f); quadTo(20f, 20f, 20f, 19f); lineTo(20f, 15f) }
    }
}

/** QR(세 모서리 사각형) */
internal val IcQr: ImageVector by lazy {
    icon("qr") {
        stroke { moveTo(4f, 4f); lineTo(10f, 4f); lineTo(10f, 10f); lineTo(4f, 10f); close() }
        stroke { moveTo(14f, 4f); lineTo(20f, 4f); lineTo(20f, 10f); lineTo(14f, 10f); close() }
        stroke { moveTo(4f, 14f); lineTo(10f, 14f); lineTo(10f, 20f); lineTo(4f, 20f); close() }
        solid { moveTo(14f, 14f); lineTo(17f, 14f); lineTo(17f, 17f); lineTo(14f, 17f); close() }
        solid { moveTo(17f, 17f); lineTo(20f, 17f); lineTo(20f, 20f); lineTo(17f, 20f); close() }
    }
}

/** Wi-Fi(부채꼴 호) */
internal val IcWifi: ImageVector by lazy {
    icon("wifi") {
        stroke { moveTo(2.5f, 9f); quadTo(12f, 1f, 21.5f, 9f) }
        stroke { moveTo(5.5f, 12.5f); quadTo(12f, 7f, 18.5f, 12.5f) }
        stroke { moveTo(8.5f, 16f); quadTo(12f, 13f, 15.5f, 16f) }
        solid { moveTo(12f, 18f); lineTo(13.5f, 19.5f); lineTo(12f, 21f); lineTo(10.5f, 19.5f); close() }
    }
}
