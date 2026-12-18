package app.withpic.dashpic

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

/** "야간 차량 콘솔" 팔레트: 강조색은 전기 파랑 하나, 의미 색(정상·주의·위험)은 꼭 필요한 곳에만 */
data class DashColors(
    val bg: Color,
    val card: Color,
    val card2: Color,
    val line: Color,
    val muted: Color,
    val txt: Color,
    val ok: Color,
    val warn: Color,
    val bad: Color,
    val accent: Color,
    val mono: Color,
    val dark: Boolean,
)

internal val DarkDash = DashColors(
    bg = Color(0xFF0A0D12), card = Color(0xFF12171F), card2 = Color(0xFF1A2029), line = Color(0xFF242C38),
    muted = Color(0xFF8792A2), txt = Color(0xFFE9EEF5), ok = Color(0xFF4FD18B), warn = Color(0xFFF2B54A),
    bad = Color(0xFFFF6B6B), accent = Color(0xFF3D8BFF), mono = Color(0xFFB3BECB), dark = true,
)

internal val LightDash = DashColors(
    bg = Color(0xFFF3F5F8), card = Color(0xFFFFFFFF), card2 = Color(0xFFECEFF4), line = Color(0xFFDCE1E8),
    muted = Color(0xFF5D6878), txt = Color(0xFF10151C), ok = Color(0xFF1C9A5B), warn = Color(0xFFB4741A),
    bad = Color(0xFFD64545), accent = Color(0xFF1F6FEB), mono = Color(0xFF3A4452), dark = false,
)

internal val LocalDash = staticCompositionLocalOf { DarkDash }

/** 현재 팔레트 */
internal val dc: DashColors
    @Composable @ReadOnlyComposable get() = LocalDash.current

/** 속도·개수 같은 숫자는 고정폭 숫자(tnum)로: 값이 바뀌어도 글자가 흔들리지 않는다 */
internal val NumStyle = TextStyle(fontFeatureSettings = "tnum", fontWeight = FontWeight.Bold)
internal val NumBig = NumStyle.copy(fontSize = 72.sp, lineHeight = 72.sp, letterSpacing = (-2).sp)

@Composable
fun DashTheme(content: @Composable () -> Unit) {
    val dark = isSystemInDarkTheme()
    val c = if (dark) DarkDash else LightDash
    val scheme = if (dark) darkColorScheme(
        primary = c.accent, onPrimary = Color.White, background = c.bg, onBackground = c.txt,
        surface = c.card, onSurface = c.txt, surfaceVariant = c.card2, onSurfaceVariant = c.muted,
        outline = c.line, outlineVariant = c.line, secondaryContainer = c.accent.copy(alpha = .22f),
        onSecondaryContainer = c.txt, surfaceContainer = c.card, surfaceContainerHigh = c.card2,
        surfaceContainerHighest = c.card2, surfaceContainerLow = c.card, error = c.bad,
    ) else lightColorScheme(
        primary = c.accent, onPrimary = Color.White, background = c.bg, onBackground = c.txt,
        surface = c.card, onSurface = c.txt, surfaceVariant = c.card2, onSurfaceVariant = c.muted,
        outline = c.line, outlineVariant = c.line, secondaryContainer = c.accent.copy(alpha = .16f),
        onSecondaryContainer = c.txt, surfaceContainer = c.card, surfaceContainerHigh = c.card2,
        surfaceContainerHighest = c.card2, surfaceContainerLow = c.card, error = c.bad,
    )
    CompositionLocalProvider(LocalDash provides c) {
        MaterialTheme(colorScheme = scheme, content = content)
    }
}
