package app.withpic.dashpic

import android.content.pm.PackageManager
import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Send
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

// ============================ 진단 ============================
@Composable
internal fun DiagScreen(st: UiState, prefs: Prefs, pad: PaddingValues) {
    val ctx = LocalContext.current
    val c = dc
    val scope = rememberCoroutineScope()
    val logs by Bus.logs.collectAsState()
    val clipboard = LocalClipboardManager.current
    var showTele by remember { mutableStateOf(false) }
    var showAllLogs by remember { mutableStateOf(false) }
    val permsOk = requiredPerms().all { ctx.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }

    LazyColumn(
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = pad.calculateTopPadding() + 8.dp, bottom = pad.calculateBottomPadding() + 24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // 기본 점검: 화면 상태만으로 판단
        item {
            Panel("연결 점검") {
                Check(st.running, "중계 서비스", if (st.running) "실행 중" else "꺼짐 — 홈에서 중계를 시작하세요")
                Check(permsOk, "권한", if (permsOk) "위치·근처 기기·알림 허용됨" else "빠진 권한이 있습니다 — 홈의 할 일에서 허용")
                Check(if (!st.running) null else st.camLinked, "대시캠 Wi-Fi", if (st.camLinked) "연결됨 · ${prefs.ssid}" else st.wifiStatus)
                Check(if (!st.running || !prefs.bleWake) null else st.camLinked || st.ble.startsWith("블루투스 연결됨") || st.ble.startsWith("켜는 명령"), "블루투스로 Wi-Fi 켜기",
                    st.ble + (if (prefs.bleAddr.isNotBlank()) " · ${prefs.bleAddr}" else "") + (if (prefs.bleWakeSteps.isBlank()) " · 켜는 명령 미학습" else ""))
                Check(if (!st.camLinked) null else st.paired || !st.needPair, "대시캠 인증",
                    when { st.paired -> "페어링 완료"; st.needPair -> "페어링 필요"; else -> "무인증 허용" })
                Check(if (!st.running) null else st.cellLinked, "LTE", if (st.cellLinked) "모바일 데이터 사용 가능" else "모바일 데이터 없음")
                Check(if (!st.running) null else st.tunnel == "연결됨", "서버", "${android.net.Uri.parse(prefs.serverUrl).host ?: "-"} · ${st.tunnel}")
            }
        }
        // 실행 버튼
        item {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(enabled = st.camLinked && !st.probing, modifier = Modifier.weight(1f).height(52.dp), onClick = {
                    val svc = RelayService.instance ?: return@Button
                    Bus.set { it.copy(probing = true) }
                    scope.launch(Dispatchers.IO) { svc.runDiag("폰") }
                }) {
                    if (st.probing) { CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp, color = Color.White); Spacer(Modifier.width(8.dp)) }
                    Text(if (st.probing) "진단 중…" else "진단 실행")
                }
                OutlinedButton(enabled = st.camLinked && st.pairing == null, modifier = Modifier.weight(1f).height(52.dp), onClick = {
                    RelayService.instance?.let { s -> scope.launch(Dispatchers.IO) { s.pairNow("수동") } }
                }) { Text(if (st.paired) "다시 페어링" else "페어링") }
            }
            if (!st.camLinked) Hint("대시캠 Wi-Fi에 연결되면 진단·페어링할 수 있습니다.", Modifier.padding(top = 8.dp, start = 4.dp))
        }
        // 페어링 진행
        st.pairing?.let { msg -> item { PairingCard(msg) } }
        // 진단 결과
        if (st.probe.isNotEmpty()) item {
            val bad = st.probe.count { it.ok == false }
            Panel("진단 결과", trailing = { Tag(if (bad == 0) "문제 없음" else "문제 ${bad}건", if (bad == 0) c.ok else c.warn) }) {
                st.probe.forEach { d -> Check(d.ok, d.title, d.detail) }
            }
        }
        if (st.telemetry.isNotEmpty()) item {
            Panel("대시캠 상태값", Modifier.animateContentSize(), trailing = {
                TextButton(onClick = { showTele = !showTele }, modifier = Modifier.heightIn(min = 48.dp)) { Text(if (showTele) "접기" else "펼치기") }
            }) {
                if (showTele) st.telemetry.forEach { (k, v) -> Mono("$k  $v") } else Hint("${st.telemetry.size}개 항목")
            }
        }
        // 로그
        item {
            val canSend = st.tunnel == "연결됨"
            Panel("로그 ${logs.size}줄", Modifier.animateContentSize()) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(enabled = logs.isNotEmpty(), modifier = Modifier.weight(1f).heightIn(min = 48.dp), onClick = {
                        clipboard.setText(AnnotatedString(diagText(st, prefs, logs)))
                        Bus.set { it.copy(toast = "진단 정보와 로그 ${logs.size}줄을 복사했습니다") }
                    }) { Icon(IcCopy, null, modifier = Modifier.size(18.dp)); Spacer(Modifier.width(6.dp)); Text("복사") }
                    OutlinedButton(enabled = canSend && logs.isNotEmpty(), modifier = Modifier.weight(1f).heightIn(min = 48.dp), onClick = {
                        // 서버 연결 중엔 로그가 5초마다 자동 전송된다. 이 버튼은 최근 로그를 한 번 더 묶어 보낸다(관리 UI '폰 로그')
                        val lines = logs.take(150).reversed()
                        Bus.outbox.add("===== 폰에서 수동 전송: 최근 로그 ${lines.size}줄 =====")
                        lines.forEach { Bus.outbox.add(it) }
                        Bus.set { it.copy(toast = "로그 ${lines.size}줄을 서버로 보냅니다") }
                    }) { Icon(Icons.Filled.Send, null, modifier = Modifier.size(18.dp)); Spacer(Modifier.width(6.dp)); Text("서버로 보내기") }
                }
                Hint(if (canSend) "서버에 연결되어 있으면 로그는 5초마다 자동으로 관리 UI(폰 로그)에 전송됩니다." else "서버에 연결되면 보낼 수 있습니다.")
                Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(c.card2).padding(10.dp)) {
                    val n = if (showAllLogs) 150 else 30
                    if (logs.isEmpty()) Hint("아직 로그가 없습니다.")
                    logs.take(n).forEach { Mono(it) }
                }
                if (logs.size > 30) TextButton(onClick = { showAllLogs = !showAllLogs }, modifier = Modifier.heightIn(min = 48.dp)) {
                    Text(if (showAllLogs) "접기" else "더 보기 (최근 150줄)")
                }
            }
        }
    }
}

/** 상태 아이콘 + 제목 + 설명 한 줄. ok=null은 정보·해당 없음 */
@Composable
private fun Check(ok: Boolean?, title: String, detail: String) {
    val c = dc
    Row(verticalAlignment = Alignment.Top, modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp)) {
        Icon(when (ok) { true -> Icons.Filled.CheckCircle; false -> Icons.Filled.Warning; null -> Icons.Filled.Info }, null,
            tint = when (ok) { true -> c.ok; false -> c.warn; null -> c.muted }, modifier = Modifier.padding(top = 1.dp).size(20.dp))
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f)) {
            Text(title, color = c.txt, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
            if (detail.isNotEmpty()) Text(detail, color = c.muted, fontSize = 12.sp, lineHeight = 17.sp)
        }
    }
}

/** 페어링 진행 카드: 서비스 문구의 남은 초를 1초씩 줄여 보여준다 */
@Composable
private fun PairingCard(msg: String) {
    val c = dc
    val parsed = pairingSeconds(msg)
    var left by remember { mutableIntStateOf(0) }
    LaunchedEffect(parsed) {
        left = parsed ?: 0
        while (left > 0) { delay(1000); left-- }
    }
    Panel("페어링 진행 중", border = c.accent.copy(alpha = .5f)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconBadge(IcCam, c.accent, 44)
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text(if (parsed != null) "대시캠 버튼을 눌러 승인하세요" else "대시캠에 승인 요청 중…", color = c.txt, fontWeight = FontWeight.SemiBold, fontSize = 16.sp)
                Text(msg, color = c.muted, fontSize = 12.sp, lineHeight = 17.sp)
            }
            if (parsed != null) Text("${left}초", color = c.accent, style = NumStyle.copy(fontSize = 28.sp))
        }
        if (parsed != null) {
            val p = (left / 60f).coerceIn(0f, 1f)
            LinearProgressIndicator(progress = { p }, modifier = Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp)),
                color = c.accent, trackColor = c.line, strokeCap = StrokeCap.Round)
        } else LinearProgressIndicator(modifier = Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp)), color = c.accent, trackColor = c.line)
    }
}

/** 복사용 텍스트: 버전·상태 요약 + 진단 결과 + 로그 */
private fun diagText(st: UiState, prefs: Prefs, logs: List<String>): String = buildString {
    appendLine("대시픽 v${BuildInfo.VERSION} (빌드 ${BuildInfo.CODE}) · Android ${android.os.Build.VERSION.RELEASE} · ${android.os.Build.MODEL}")
    appendLine("중계 ${if (st.running) "켜짐" else "꺼짐"} · 대시캠 ${if (st.camLinked) "연결" else "미연결"} · 인증 ${if (st.paired) "완료" else "안 됨"} · LTE ${if (st.cellLinked) "있음" else "없음"} · 서버 ${st.tunnel}")
    appendLine("받음 ${st.downloaded} · 올림 원본 ${st.uploaded} 경량본 ${st.liteUp} · 대기 ${st.queue}+${st.liteQueue} · 서버 ${st.srv} · 라이브 ${prefs.livePath}")
    if (st.probe.isNotEmpty()) {
        appendLine("--- 진단 결과 ---")
        st.probe.forEach { appendLine("[" + (when (it.ok) { true -> "OK"; false -> "문제"; null -> "정보" }) + "] ${it.title} ${it.detail}") }
    }
    appendLine("--- 로그 (최신 순) ---")
    logs.forEach { appendLine(it) }
}
