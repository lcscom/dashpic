package app.withpic.dashpic

import android.Manifest
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.media3.common.MediaItem
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.rtsp.RtspMediaSource
import androidx.media3.ui.PlayerView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class MainActivity : ComponentActivity() {
    private val perms = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {}

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        perms.launch(buildList {
            add(Manifest.permission.ACCESS_FINE_LOCATION)
            if (Build.VERSION.SDK_INT >= 33) { add(Manifest.permission.NEARBY_WIFI_DEVICES); add(Manifest.permission.POST_NOTIFICATIONS) }
        }.toTypedArray())
        val prefs = Prefs(this)
        setContent {
            MaterialTheme(colorScheme = darkColorScheme(primary = Color(0xFF4F8CFF))) {
                Surface(Modifier.fillMaxSize(), color = Color(0xFF0E1116)) { Screen(prefs) }
            }
        }
    }
}

@Composable
private fun Screen(prefs: Prefs) {
    val st by Bus.state.collectAsState()
    val logs by Bus.logs.collectAsState()
    val ctx = androidx.compose.ui.platform.LocalContext.current
    val scope = rememberCoroutineScope()
    var showLive by remember { mutableStateOf(false) }

    LazyColumn(Modifier.fillMaxSize().padding(horizontal = 14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        item { Spacer(Modifier.height(12.dp)); Text("대시픽 ${BuildInfo.VERSION}", fontSize = 24.sp, fontWeight = FontWeight.Bold, color = Color.White) }

        item {
            Panel("연결") {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Pill("대시캠 Wi-Fi", st.camLinked); Pill("LTE", st.cellLinked)
                    Pill("서버 ${st.tunnel}", st.tunnel == "연결됨"); Pill("페어링", st.paired)
                }
            }
        }

        item { WifiCard(st) }

        item {
            Panel("위치·주행") {
                val g = st.camGps
                Kv("카메라 GPS", g?.let { if (it.fix) "%.6f, %.6f".format(it.lat, it.lon) else "미측위" } ?: "-")
                Kv("속도", g?.speedKmh?.let { "%.0f km/h".format(it) } ?: st.phoneGps?.speedKmh?.let { "%.0f km/h (폰)".format(it) } ?: "-")
                Kv("폰 GPS", st.phoneGps?.let { "%.6f, %.6f".format(it.lat, it.lon) } ?: "-")
                Kv("녹화 중 클립", st.recordingClip ?: "-")
                Kv("받음 / 업로드 / 대기", "${st.downloaded} / ${st.uploaded} / ${st.queue}")
            }
        }

        item {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { if (st.running) RelayService.stop(ctx) else RelayService.start(ctx) }) {
                    Text(if (st.running) "중지" else "시작")
                }
                OutlinedButton(enabled = st.camLinked && st.pairing == null, onClick = {
                    val svc = RelayService.instance ?: return@OutlinedButton
                    scope.launch(Dispatchers.IO) { svc.pairNow("수동") }
                }) { Text(if (st.paired) "다시 페어링" else "페어링") }
                OutlinedButton(enabled = st.camLinked, onClick = {
                    val svc = RelayService.instance ?: return@OutlinedButton
                    scope.launch {
                        val r = withContext(Dispatchers.IO) { Diag.run(prefs, svc.links, svc.api) }
                        Bus.set { it.copy(probe = r) }
                    }
                }) { Text("진단") }
                OutlinedButton(enabled = st.camLinked, onClick = { showLive = !showLive }) { Text(if (showLive) "닫기" else "미리보기") }
            }
        }

        if (showLive) item { LivePreview(prefs) }

        if (st.probe.isNotEmpty()) item { Panel("진단 결과") { st.probe.forEach { Mono(it) } } }

        item { Settings(prefs) }

        if (st.telemetry.isNotEmpty()) item {
            Panel("카메라 상태(읽기 전용 API)") { st.telemetry.forEach { (k, v) -> Mono("$k: $v") } }
        }

        item { Text("로그", color = Color.Gray) }
        items(logs.take(120)) { Mono(it) }
        item { Spacer(Modifier.height(30.dp)) }
    }
}

@Composable
private fun WifiCard(st: UiState) {
    var pass by remember { mutableStateOf("") }
    Panel("대시캠 Wi-Fi (자동 검색)") {
        Kv("상태", st.wifiStatus)
        if (st.nearby.isNotEmpty()) Kv("주변 대시캠", st.nearby.joinToString(", "))
        if (st.pairing != null) Text(st.pairing, color = Color(0xFF5BD69A), fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
        else if (st.needPair && !st.paired) Text("대시캠 인증이 필요합니다. 정차하면 자동으로 페어링을 요청하고, 대시캠에 승인 안내가 뜨면 대시캠 버튼을 누르세요. 바로 하려면 [페어링]을 누르세요.",
            color = Color(0xFFFFC35A), fontSize = 12.sp)
        if (st.needPassword) {
            Text("기본 비밀번호(12345678)가 맞지 않습니다. 대시캠 설정 화면의 Wi-Fi 비밀번호를 한 번만 입력하세요.",
                color = Color(0xFFFFC35A), fontSize = 12.sp)
            Field("대시캠 Wi-Fi 비밀번호", pass, secret = true) { pass = it }
            Button(enabled = pass.length >= 8, onClick = { RelayService.instance?.links?.retryWithPassword(pass) }) { Text("연결") }
        }
        if (!st.running) Text("시작을 누르면 주변의 70mai 대시캠을 찾아 자동으로 연결합니다. 위치 권한과 위치 서비스가 켜져 있어야 Wi-Fi 검색이 됩니다.",
            color = Color.Gray, fontSize = 12.sp)
    }
}

@Composable
private fun Settings(prefs: Prefs) {
    var server by remember { mutableStateOf(prefs.serverUrl) }
    var token by remember { mutableStateOf(prefs.agentToken) }
    var policy by remember { mutableStateOf(prefs.uploadPolicy) }
    var normal by remember { mutableStateOf(prefs.downloadNormal) }
    var rear by remember { mutableStateOf(prefs.uploadRearOnNormal) }
    var phoneGps by remember { mutableStateOf(prefs.phoneGps) }
    var cap by remember { mutableStateOf(prefs.dailyCapMb.toString()) }
    var advanced by remember { mutableStateOf(false) }
    var ssidManual by remember { mutableStateOf(prefs.ssidManual) }
    var pass by remember { mutableStateOf(prefs.wifiPass) }
    var host by remember { mutableStateOf(prefs.camHost) }
    Panel("설정 (변경 후 저장 → 중지/시작)") {
        Field("서버 주소", server) { server = it }
        Field("에이전트 토큰", token, secret = true) { token = it }
        Text("서버 업로드", color = Color.Gray, fontSize = 12.sp)
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            listOf("events" to "충격·주차만", "all" to "전체", "none" to "안 함").forEach { (k, label) ->
                FilterChip(selected = policy == k, onClick = { policy = k }, label = { Text(label) })
            }
        }
        Toggle("일반 주행 클립도 폰에 받기", normal) { normal = it }
        Toggle("일반 클립 중 후방만 업로드", rear) { rear = it }
        Toggle("폰 GPS도 함께 송출", phoneGps) { phoneGps = it }
        Field("하루 LTE 업로드 한도 MB (0=무제한, 충격·주차는 항상 전송)", cap) { cap = it.filter(Char::isDigit) }
        Toggle("고급: 대시캠 Wi-Fi 직접 지정", advanced) { advanced = it }
        if (advanced) {
            Field("SSID 고정 (비우면 자동 선택)", ssidManual) { ssidManual = it }
            Field("Wi-Fi 비밀번호 (비우면 기본값 시도)", pass, secret = true) { pass = it }
            Field("대시캠 IP (연결 시 자동 갱신)", host) { host = it }
        }
        Button(onClick = {
            prefs.serverUrl = server.trim(); prefs.agentToken = token.trim(); prefs.uploadPolicy = policy
            prefs.downloadNormal = normal; prefs.uploadRearOnNormal = rear; prefs.phoneGps = phoneGps
            prefs.dailyCapMb = cap.toLongOrNull() ?: 0L
            prefs.ssidManual = ssidManual.trim(); prefs.wifiPass = pass; prefs.camHost = host.trim()
            Bus.log("설정 저장")
        }) { Text("저장") }
    }
}

@androidx.annotation.OptIn(UnstableApi::class)
@Composable
private fun LivePreview(prefs: Prefs) {
    val ctx = androidx.compose.ui.platform.LocalContext.current
    val net = RelayService.instance?.links?.cam ?: return
    val player = remember {
        ExoPlayer.Builder(ctx)
            .setLoadControl(DefaultLoadControl.Builder().setBufferDurationsMs(300, 2000, 250, 300).build())
            .build().apply {
                val src = RtspMediaSource.Factory()
                    .setForceUseRtpTcp(true)
                    .setSocketFactory(net.socketFactory)      // 카메라 Wi-Fi 소켓으로 강제
                    .createMediaSource(MediaItem.fromUri("rtsp://${prefs.camHost}:554${prefs.livePath}"))
                setMediaSource(src); prepare(); playWhenReady = true
            }
    }
    DisposableEffect(Unit) { onDispose { player.release() } }
    Panel("미리보기 ${prefs.livePath}") {
        AndroidView({ PlayerView(it).apply { this.player = player; useController = false } },
            Modifier.fillMaxWidth().aspectRatio(16f / 9f))
    }
}

@Composable private fun Panel(title: String, content: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxWidth().background(Color(0xFF171B22), RoundedCornerShape(14.dp)).padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(title, color = Color(0xFF9DB4D8), fontSize = 13.sp, fontWeight = FontWeight.SemiBold); content()
    }
}
@Composable private fun Pill(label: String, on: Boolean) =
    Text(label, fontSize = 11.sp, color = if (on) Color(0xFF0E1116) else Color.Gray,
        modifier = Modifier.background(if (on) Color(0xFF5BD69A) else Color(0xFF242A33), RoundedCornerShape(50)).padding(horizontal = 8.dp, vertical = 4.dp))
@Composable private fun Kv(k: String, v: String) = Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
    Text(k, color = Color.Gray, fontSize = 13.sp); Text(v, color = Color.White, fontSize = 13.sp)
}
@Composable private fun Mono(s: String) = Text(s, color = Color(0xFFB8C2CC), fontSize = 11.sp, fontFamily = FontFamily.Monospace)
@Composable private fun Field(label: String, v: String, secret: Boolean = false, on: (String) -> Unit) =
    OutlinedTextField(v, on, label = { Text(label) }, singleLine = true, modifier = Modifier.fillMaxWidth(),
        visualTransformation = if (secret) PasswordVisualTransformation() else androidx.compose.ui.text.input.VisualTransformation.None)
@Composable private fun Toggle(label: String, v: Boolean, on: (Boolean) -> Unit) =
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) { Text(label, color = Color.White, fontSize = 13.sp); Switch(v, on) }
