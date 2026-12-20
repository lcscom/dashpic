package app.withpic.dashpic

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

// ============================ 설정 ============================
@Composable
internal fun SettingsScreen(prefs: Prefs, pad: PaddingValues) {
    val ctx = LocalContext.current
    val c = dc
    var server by rememberSaveable { mutableStateOf(prefs.serverUrl) }
    var token by rememberSaveable { mutableStateOf(prefs.agentToken) }
    var policy by rememberSaveable { mutableStateOf(prefs.uploadPolicy) }
    var normal by rememberSaveable { mutableStateOf(prefs.downloadNormal) }
    var rear by rememberSaveable { mutableStateOf(prefs.uploadRearOnNormal) }
    var phoneGps by rememberSaveable { mutableStateOf(prefs.phoneGps) }
    var auto by rememberSaveable { mutableStateOf(prefs.autoStart) }
    var cap by rememberSaveable { mutableStateOf(prefs.dailyCapMb.toString()) }
    var maxGb by rememberSaveable { mutableStateOf(prefs.maxLocalGb.toString()) }
    var adv by rememberSaveable { mutableStateOf(prefs.ssidManual.isNotBlank()) }
    var ssid by rememberSaveable { mutableStateOf(prefs.ssidManual) }
    var pass by rememberSaveable { mutableStateOf(prefs.wifiPass) }
    var host by rememberSaveable { mutableStateOf(prefs.camHost) }
    var saved by remember { mutableIntStateOf(0) }
    var camToken by remember { mutableStateOf(prefs.camToken) }

    // 바뀐 값이 있을 때만 아래 저장 막대를 띄운다
    val dirty = saved >= 0 && (
        server.trim().trimEnd('/') != prefs.serverUrl || token.trim() != prefs.agentToken || auto != prefs.autoStart ||
            (if (adv) ssid.trim() else "") != prefs.ssidManual || pass != prefs.wifiPass || host.trim().ifBlank { prefs.camHost } != prefs.camHost ||
            (!prefs.managed && (policy != prefs.uploadPolicy || (cap.toLongOrNull() ?: 0L) != prefs.dailyCapMb || rear != prefs.uploadRearOnNormal ||
                normal != prefs.downloadNormal || (maxGb.toLongOrNull() ?: 20L).coerceAtLeast(1) != prefs.maxLocalGb || phoneGps != prefs.phoneGps))
        )

    val save: () -> Unit = {
        prefs.serverUrl = server.trim().trimEnd('/'); prefs.agentToken = token.trim()
        if (!prefs.managed) {
            prefs.uploadPolicy = policy; prefs.dailyCapMb = cap.toLongOrNull() ?: 0L; prefs.uploadRearOnNormal = rear
            prefs.downloadNormal = normal; prefs.maxLocalGb = (maxGb.toLongOrNull() ?: 20L).coerceAtLeast(1); prefs.phoneGps = phoneGps
        }
        prefs.autoStart = auto
        prefs.ssidManual = if (adv) ssid.trim() else ""; prefs.wifiPass = pass; prefs.camHost = host.trim().ifBlank { prefs.camHost }
        Bus.set { it.copy(toast = "저장했습니다" + if (it.running) " · 중계를 다시 시작합니다" else "") }
        if (Bus.state.value.running) restartRelay(ctx)
        saved++
    }

    Box(Modifier.fillMaxSize().padding(top = pad.calculateTopPadding(), bottom = pad.calculateBottomPadding())) {
        LazyColumn(
            Modifier.fillMaxSize().imePadding(),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 96.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item {
                Panel("서버 연결") {
                    QrGuide()
                    Field("서버 주소", server) { server = it }
                    Field("폰 토큰", token, secret = true) { token = it }
                    Hint(if (prefs.agentToken.isBlank()) "아직 서버 토큰이 없습니다." else "토큰이 저장되어 있습니다. 바꾸면 저장 후 다시 연결합니다.")
                }
            }
            if (prefs.lanShare) item {
                Panel("차 안 내부망 공유", trailing = { Tag(if (LanShare.clients > 0) "보는 중 ${LanShare.clients}" else "켜짐", c.accent) }) {
                    Hint("같은 핫스팟·와이파이의 다른 앱(VLC·NVR 등)이 이 폰에서 바로 가져갑니다. 서버·LTE 를 거치지 않고 변환도 없습니다. 끄고 켜기·키는 웹 관리 → 외부 앱 연동.")
                    val ips = LanShare.localAddrs().ifEmpty { listOf("<폰 IP>") }
                    for (ip in ips) {
                        Kv("전방", "rtsp://dashpic:<키>@${ip}:${prefs.lanPort}/front")
                        Kv("후방", "rtsp://dashpic:<키>@${ip}:${prefs.lanPort}/rear")
                    }
                    Hint("비밀번호 칸이 없는 앱은 rtsp://${ips.first()}:${prefs.lanPort}/<키>/front 처럼 주소에 키를 넣으세요. A810 은 한 번에 한 화면만 내보내 전방·후방을 함께 열면 한쪽이 끊길 수 있어요.")
                }
            }
            if (prefs.managed) item {
                Panel("업로드·저장·GPS", trailing = { Tag("서버 관리", c.accent) }) {
                    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(c.accent.copy(alpha = .10f)).padding(12.dp),
                        verticalAlignment = Alignment.Top) {
                        Icon(Icons.Filled.Lock, null, tint = c.accent, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(10.dp))
                        Text("이 값들은 서버가 관리합니다. 웹 관리 UI(관리 탭 → 폰 동작)에서 바꾸면 폰에 바로 적용됩니다.",
                            color = c.txt, fontSize = 13.sp, lineHeight = 19.sp)
                    }
                    Kv("서버 업로드", policyLabel(prefs.uploadPolicy), locked = true)
                    Kv("하루 업로드 한도", if (prefs.dailyCapMb == 0L) "무제한" else "${prefs.dailyCapMb} MB", locked = true)
                    Kv("일반 클립 중 후방 업로드", if (prefs.uploadRearOnNormal) "예" else "아니오", locked = true)
                    Kv("일반 주행 클립 폰에 받기", if (prefs.downloadNormal) "예" else "아니오", locked = true)
                    Kv("폰 저장 상한", "${prefs.maxLocalGb} GB", locked = true)
                    Kv("폰 GPS 전송", if (prefs.phoneGps) "예" else "아니오", locked = true)
                    Kv("대시캠 상태 주기", "${prefs.telemetrySec}초", locked = true)
                }
            } else {
                item {
                    Panel("서버 업로드") {
                        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            listOf("events" to "충격·주차만", "all" to "전체", "none" to "안 함").forEach { (k, l) ->
                                FilterChip(selected = policy == k, onClick = { policy = k }, label = { Text(l) }, modifier = Modifier.heightIn(min = 48.dp))
                            }
                        }
                        Field("하루 LTE 업로드 한도 (MB, 0 = 무제한)", cap, number = true) { cap = it.filter(Char::isDigit) }
                        Hint("한도를 넘으면 일반 주행 클립은 폰에만 둡니다. 충격·주차 클립은 항상 올립니다.")
                        Toggle("일반 주행 클립 중 후방만 업로드", rear) { rear = it }
                    }
                }
                item {
                    Panel("폰 저장") {
                        Toggle("일반 주행 클립도 폰에 받기", normal) { normal = it }
                        Field("폰 저장 상한 (GB)", maxGb, number = true) { maxGb = it.filter(Char::isDigit) }
                        Hint("상한을 넘으면 오래된 주행 클립부터 지웁니다.")
                    }
                }
            }
            item {
                Panel("동작") {
                    Toggle("앱을 열면 중계 자동 시작", auto) { auto = it }
                    if (!prefs.managed) Toggle("폰 GPS도 함께 전송", phoneGps, "대시캠 GPS가 없을 때 위치를 보완합니다.") { phoneGps = it }
                }
            }
            item {
                Panel("대시캠 Wi-Fi") {
                    Hint("평소에는 주변 70mai 대시캠을 자동으로 찾아 연결합니다.")
                    Toggle("직접 지정", adv) { adv = it }
                    if (adv) {
                        Field("SSID 고정 (비우면 자동)", ssid) { ssid = it }
                        Field("Wi-Fi 비밀번호 (비우면 12345678)", pass, secret = true) { pass = it }
                        Field("대시캠 IP (연결 시 자동 갱신)", host) { host = it }
                    }
                    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                        Dot(if (camToken.isNotEmpty()) c.ok else c.muted, 8)
                        Spacer(Modifier.width(8.dp))
                        Text(if (camToken.isNotEmpty()) "대시캠 인증: 완료" else "대시캠 인증: 안 됨", color = c.txt, fontSize = 14.sp, modifier = Modifier.weight(1f))
                        if (camToken.isNotEmpty()) TextButton(onClick = {
                            prefs.camToken = ""; camToken = ""
                            Bus.set { it.copy(paired = false, needPair = true, toast = "대시캠 인증을 지웠습니다. 다시 페어링하세요") }
                        }, modifier = Modifier.heightIn(min = 48.dp)) { Text("인증 초기화", color = c.bad) }
                    }
                }
            }
            item {
                Column(Modifier.padding(horizontal = 4.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text("대시픽 v${BuildInfo.VERSION} (빌드 ${BuildInfo.CODE})", color = c.muted, fontSize = 12.sp)
                    Text("앱 설치 주소 ${prefs.serverUrl}/app", color = c.muted, fontSize = 12.sp)
                }
            }
        }
        // 저장 막대: 바뀐 값이 있을 때만
        AnimatedVisibility(
            visible = dirty, modifier = Modifier.align(Alignment.BottomCenter).imePadding(),
            enter = slideInVertically { it } + fadeIn(), exit = slideOutVertically { it } + fadeOut(),
        ) {
            Row(Modifier.fillMaxWidth().background(c.bg).padding(horizontal = 16.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("저장하지 않은 변경이 있어요", color = c.muted, fontSize = 13.sp, modifier = Modifier.weight(1f))
                Button(onClick = save, modifier = Modifier.height(52.dp)) { Text("저장", fontSize = 16.sp, fontWeight = FontWeight.SemiBold) }
            }
        }
    }
}

private fun policyLabel(p: String) = when (p) { "all" -> "전체"; "none" -> "안 함"; else -> "충격·주차만" }

/** QR·딥링크 설정 안내 */
@Composable
private fun QrGuide() {
    val c = dc
    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(c.card2).border(1.dp, c.line, RoundedCornerShape(12.dp)).padding(14.dp),
        verticalAlignment = Alignment.Top) {
        IconBadge(IcQr, c.accent, 40)
        Spacer(Modifier.width(12.dp))
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text("QR로 한 번에 설정", color = c.txt, fontWeight = FontWeight.SemiBold, fontSize = 15.sp)
            Text("1. 서버 설치 마지막 화면이나 웹 설정 탭의 QR을 엽니다.\n2. 폰 기본 카메라로 QR을 찍고 뜨는 링크를 누릅니다.\n3. 대시픽이 열리며 서버 주소와 토큰이 자동으로 저장됩니다.",
                color = c.muted, fontSize = 13.sp, lineHeight = 19.sp)
            Text("링크 형식: dashpic://setup?s=서버&t=토큰", color = c.muted, fontSize = 11.sp)
        }
    }
}
