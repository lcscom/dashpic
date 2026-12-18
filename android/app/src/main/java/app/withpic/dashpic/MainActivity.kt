package app.withpic.dashpic

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.foundation.text.KeyboardOptions
import androidx.lifecycle.lifecycleScope
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.rtsp.RtspMediaSource
import androidx.media3.ui.PlayerView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

// ---------- 색 ----------
private val Bg = Color(0xFF0E1116)
private val Card = Color(0xFF171B22)
private val Card2 = Color(0xFF1F252E)
private val Line = Color(0xFF2A313C)
private val Muted = Color(0xFF8A94A3)
private val Txt = Color(0xFFE8EDF3)
private val Ok = Color(0xFF5BD69A)
private val Warn = Color(0xFFFFC35A)
private val Bad = Color(0xFFFF6B6B)
private val Accent = Color(0xFF4F8CFF)

class MainActivity : ComponentActivity() {
    private lateinit var prefs: Prefs

    private val perms = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        // 실행 중이었다면 다시 불러 새로 받은 위치 권한으로 폰 GPS를 켠다
        if (prefs.autoStart || Bus.state.value.running) RelayService.start(this)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        prefs = Prefs(this)
        CrashLog.install(this)
        if (savedInstanceState == null) handleSetupLink(intent)
        // 화면 복원 때는 다시 묻지 않는다. 자동으로는 한 번만 묻고, 이후엔 홈의 권한 안내에서 직접 허용/설정으로 이동
        val need = requiredPerms().filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (savedInstanceState == null && need.isNotEmpty() && !prefs.permAsked) {
            prefs.permAsked = true
            perms.launch(withCoarse(need))
        } else if (prefs.autoStart && !Bus.state.value.running) RelayService.start(this)

        lifecycleScope.launch { Updater.check(prefs) }
        setContent {
            MaterialTheme(colorScheme = darkColorScheme(
                primary = Accent, onPrimary = Color.White, background = Bg, surface = Card, onSurface = Txt,
                surfaceVariant = Card2, onSurfaceVariant = Muted, outline = Line, secondaryContainer = Color(0xFF233250),
            )) { App(prefs) }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleSetupLink(intent)
    }

    /** 서버 설치 끝의 QR(dashpic://setup?s=서버&t=토큰)을 폰 카메라로 찍으면 여기로 들어온다 */
    private fun handleSetupLink(i: Intent?) {
        val u = i?.data ?: return
        if (u.scheme != "dashpic" || u.host != "setup") return
        val server = u.getQueryParameter("s")?.trim().orEmpty()
        val token = u.getQueryParameter("t")?.trim().orEmpty()
        if (!server.startsWith("https://") || token.length < 16) { Bus.set { it.copy(toast = "설정 QR 형식이 올바르지 않습니다") }; return }
        prefs.serverUrl = server.trimEnd('/'); prefs.agentToken = token
        Bus.log("QR로 서버 설정: $server")
        Bus.set { it.copy(toast = "서버 연결 설정 완료 · $server") }
        restartRelay(this)
    }
}

/** 중계에 필요한 실행 중 권한(위치: Wi-Fi 연결·폰 GPS, 근처 기기: Wi-Fi 검색, 알림: 상태 표시) */
private fun requiredPerms(): List<String> = buildList {
    add(Manifest.permission.ACCESS_FINE_LOCATION)
    if (Build.VERSION.SDK_INT >= 33) { add(Manifest.permission.NEARBY_WIFI_DEVICES); add(Manifest.permission.POST_NOTIFICATIONS) }
}

/** Android 12+는 정밀 위치만 단독으로 요청하면 요청 자체를 무시한다 → 대략 위치를 함께 요청 */
private fun withCoarse(p: List<String>): Array<String> =
    (if (Manifest.permission.ACCESS_FINE_LOCATION in p) p + Manifest.permission.ACCESS_COARSE_LOCATION else p).distinct().toTypedArray()

fun restartRelay(ctx: Context) {
    if (!Bus.state.value.running) { RelayService.start(ctx); return }
    RelayService.stop(ctx)
    Handler(Looper.getMainLooper()).postDelayed({ RelayService.start(ctx) }, 900)
}

// =====================================================================
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun App(prefs: Prefs) {
    val st by Bus.state.collectAsState()
    var tab by rememberSaveable { mutableIntStateOf(0) }
    val snack = remember { SnackbarHostState() }
    val ctx = LocalContext.current
    LaunchedEffect(st.toast) { st.toast?.let { snack.showSnackbar(it); Bus.set { s -> s.copy(toast = null) } } }

    val tabs = listOf("홈" to Icons.Filled.Home, "클립" to Icons.Filled.PlayArrow, "설정" to Icons.Filled.Settings, "진단" to Icons.Filled.Build)
    Scaffold(
        containerColor = Bg,
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(containerColor = Bg, titleContentColor = Txt),
                title = {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("대시픽", fontWeight = FontWeight.Bold, fontSize = 22.sp)
                        Spacer(Modifier.width(8.dp))
                        Text("v${BuildInfo.VERSION}", color = Muted, fontSize = 12.sp)
                    }
                },
                actions = {
                    Text(if (st.running) "중계 켜짐" else "중계 꺼짐", color = if (st.running) Ok else Muted, fontSize = 13.sp)
                    Spacer(Modifier.width(8.dp))
                    Switch(checked = st.running, onCheckedChange = { if (it) RelayService.start(ctx) else RelayService.stop(ctx) },
                        colors = SwitchDefaults.colors(checkedTrackColor = Ok))
                    Spacer(Modifier.width(12.dp))
                },
            )
        },
        bottomBar = {
            NavigationBar(containerColor = Card) {
                tabs.forEachIndexed { i, (label, icon) ->
                    NavigationBarItem(selected = tab == i, onClick = { tab = i }, icon = {
                        BadgedBox(badge = { if (i == 3 && (st.needPair || st.needPassword) && !st.paired) Badge(containerColor = Warn) }) { Icon(icon, null) }
                    }, label = { Text(label) })
                }
            }
        },
        snackbarHost = { SnackbarHost(snack) },
    ) { pad ->
        Box(Modifier.padding(pad).fillMaxSize()) {
            when (tab) {
                0 -> HomeScreen(st, prefs) { tab = it }
                1 -> ClipsScreen(st, prefs)
                2 -> SettingsScreen(prefs)
                else -> DiagScreen(st, prefs)
            }
        }
    }
}

// ============================ 홈 ============================
@Composable
private fun HomeScreen(st: UiState, prefs: Prefs, goTab: (Int) -> Unit) {
    LazyColumn(contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        st.update?.let { u -> item { UpdateBanner(u, st.updating) } }
        item { PermissionBanner(prefs) }
        item { BatteryBanner() }
        item { StatusHero(st, prefs, goTab) }
        item { Pipeline(st, prefs) }
        item { DriveCard(st) }
        item { StatsRow(st) }
        item { LiveCard(st, prefs) }
    }
}

/** 배터리 최적화 예외가 없으면 삼성 등에서 화면이 꺼진 뒤 중계가 멈춘다 → 해제 안내 */
@Composable
private fun BatteryBanner() {
    val ctx = LocalContext.current
    val pm = ctx.getSystemService(android.os.PowerManager::class.java)
    var ignoring by remember { mutableStateOf(pm.isIgnoringBatteryOptimizations(ctx.packageName)) }
    LaunchedEffect(Unit) { while (true) { delay(3000); ignoring = pm.isIgnoringBatteryOptimizations(ctx.packageName) } }
    if (ignoring) return
    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(Color(0xFF3A2F14)).padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text("배터리 최적화 예외가 필요해요", color = Txt, fontWeight = FontWeight.Bold)
            Text("화면이 꺼져도 중계가 멈추지 않게 대시픽을 '제한 없음'으로 둡니다.", color = Muted, fontSize = 12.sp)
        }
        Button(onClick = {
            runCatching {
                ctx.startActivity(Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${ctx.packageName}")))
            }.recoverCatching { ctx.startActivity(Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) }
                .onFailure { Bus.set { s -> s.copy(toast = "설정 화면을 열 수 없습니다. 설정 → 앱 → 대시픽 → 배터리에서 '제한 없음'을 고르세요") } }
        }) { Text("해제") }
    }
}

/**
 * 빠진 권한 안내. 처음엔 시스템 요청 창을 띄우고, 두 번 거부돼 시스템이 더 이상 창을 띄우지 않으면
 * (shouldShowRequestPermissionRationale == false) 앱 설정 화면으로 보낸다 → 무한 재요청 없음.
 */
@Composable
private fun PermissionBanner(prefs: Prefs) {
    val ctx = LocalContext.current
    val check = { requiredPerms().filter { ctx.checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED } }
    var missing by remember { mutableStateOf(check()) }
    LaunchedEffect(Unit) { while (true) { delay(3000); missing = check() } }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        missing = check()
        // 꺼져 있으면 자동 시작 설정에 따라 켜고, 실행 중이면 다시 불러 새 위치 권한으로 폰 GPS를 켠다
        if (prefs.autoStart || Bus.state.value.running) RelayService.start(ctx)
    }
    if (missing.isEmpty()) return
    val labels = missing.map {
        when (it) {
            Manifest.permission.ACCESS_FINE_LOCATION -> "위치"
            Manifest.permission.POST_NOTIFICATIONS -> "알림"
            else -> "근처 기기"
        }
    }.distinct().joinToString(" · ")
    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(Color(0xFF3A2F14)).padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text("권한이 필요해요: " + labels, color = Txt, fontWeight = FontWeight.Bold)
            Text("위치·근처 기기는 대시캠 Wi-Fi 자동 연결과 폰 GPS에, 알림은 중계 상태 표시에 씁니다.", color = Muted, fontSize = 12.sp)
        }
        Button(onClick = {
            val act = ctx as? Activity
            val canAsk = !prefs.permAsked || (act != null && missing.any { act.shouldShowRequestPermissionRationale(it) })
            if (canAsk) {
                prefs.permAsked = true
                runCatching { launcher.launch(withCoarse(missing)) }
            } else runCatching {
                ctx.startActivity(Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${ctx.packageName}")))
            }
        }) { Text("허용") }
    }
}

@Composable
private fun UpdateBanner(u: AppUpdate, updating: String?) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(Color(0xFF1C2A44)).padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text("새 버전 v${u.versionName}", color = Txt, fontWeight = FontWeight.Bold)
            Text(updating ?: "현재 v${BuildInfo.VERSION} · %.1f MB".format(u.size / 1e6), color = Muted, fontSize = 12.sp)
        }
        Button(enabled = updating == null, onClick = { scope.launch { Updater.install(ctx, u) } }) { Text("업데이트") }
    }
}

@Composable
private fun StatusHero(st: UiState, prefs: Prefs, goTab: (Int) -> Unit) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var pass by remember { mutableStateOf("") }
    val (title, desc, tone) = when {
        !st.running -> Triple("중계가 꺼져 있어요", "켜면 주변의 70mai 대시캠을 찾아 자동으로 연결합니다.", Muted)
        !st.camLinked && st.needPassword -> Triple("대시캠 Wi-Fi 비밀번호가 필요해요", "기본 비밀번호(12345678)가 맞지 않습니다. 대시캠 메뉴의 Wi-Fi 비밀번호를 한 번만 입력하세요.", Warn)
        !st.camLinked -> Triple("대시캠을 찾는 중", st.wifiStatus, Accent)
        st.pairing != null -> Triple("대시캠에서 승인해 주세요", st.pairing, Accent)
        st.needPair && !st.paired -> Triple("대시캠 인증이 필요해요", "차를 세운 뒤 [페어링]을 누르고, 대시캠에 안내가 뜨면 대시캠 버튼을 눌러 승인하세요. 정차 중이면 자동으로 요청합니다.", Warn)
        prefs.agentToken.isBlank() -> Triple("서버 연결 설정이 필요해요", "서버 설치 마지막 화면(또는 웹 설정 탭)의 QR을 폰 카메라로 찍으면 자동으로 설정됩니다.", Warn)
        st.tunnel != "연결됨" -> Triple("서버에 연결하는 중", "${prefs.serverUrl} · ${st.tunnel}", Accent)
        else -> Triple("정상 중계 중", "녹화본은 폰에 저장되고, 충격·주차 클립과 위치는 서버로 전송됩니다.", Ok)
    }
    Column(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(20.dp)).background(Card)
            .border(1.dp, tone.copy(alpha = .45f), RoundedCornerShape(20.dp)).padding(18.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(10.dp).clip(CircleShape).background(tone))
            Spacer(Modifier.width(10.dp))
            Text(title, color = Txt, fontSize = 19.sp, fontWeight = FontWeight.Bold)
            if (tone == Accent) { Spacer(Modifier.width(10.dp)); CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp, color = Accent) }
        }
        Text(desc, color = Muted, fontSize = 14.sp, lineHeight = 20.sp)
        when {
            !st.running -> Button(onClick = { RelayService.start(ctx) }, Modifier.fillMaxWidth()) { Text("중계 시작") }
            !st.camLinked && st.needPassword -> {
                Field("대시캠 Wi-Fi 비밀번호", pass, secret = true) { pass = it }
                Button(enabled = pass.length >= 8, onClick = { RelayService.instance?.links?.retryWithPassword(pass) }, modifier = Modifier.fillMaxWidth()) { Text("연결") }
            }
            st.camLinked && st.needPair && !st.paired && st.pairing == null ->
                Button(onClick = { RelayService.instance?.let { s -> scope.launch(Dispatchers.IO) { s.pairNow("수동") } } }, Modifier.fillMaxWidth()) { Text("페어링") }
            prefs.agentToken.isBlank() -> OutlinedButton(onClick = { goTab(2) }, Modifier.fillMaxWidth()) { Text("직접 입력하기") }
        }
    }
}

@Composable
private fun Pipeline(st: UiState, prefs: Prefs) {
    val cam = when { st.camLinked && st.paired -> Ok; st.camLinked -> Warn; else -> Line }
    val phone = when { !st.running -> Line; st.cellLinked -> Ok; else -> Warn }
    val server = when (st.tunnel) { "연결됨" -> Ok; "연결 중" -> Warn; else -> Line }
    Panel(null) {
        Row(verticalAlignment = Alignment.Top) {
            Node(Icons.Filled.PlayArrow, "대시캠", if (st.camLinked) prefs.ssid.ifBlank { "연결됨" } else "미연결", cam, Modifier.weight(1f))
            Wire(if (cam == Ok && phone == Ok) Ok else Line, Modifier.weight(.5f).padding(top = 22.dp))
            Node(Icons.Filled.Phone, "폰", if (st.cellLinked) "LTE" else "LTE 없음", phone, Modifier.weight(1f))
            Wire(if (phone == Ok && server == Ok) Ok else Line, Modifier.weight(.5f).padding(top = 22.dp))
            Node(Icons.Filled.Send, "서버", Uri.parse(prefs.serverUrl).host ?: "-", server, Modifier.weight(1f))
        }
    }
}

@Composable
private fun Node(icon: ImageVector, label: String, sub: String, c: Color, m: Modifier) =
    Column(m, horizontalAlignment = Alignment.CenterHorizontally) {
        Box(Modifier.size(46.dp).clip(CircleShape).background(c.copy(alpha = if (c == Line) 1f else .18f))
            .border(2.dp, c, CircleShape), contentAlignment = Alignment.Center) {
            Icon(icon, null, tint = if (c == Line) Muted else c)
        }
        Spacer(Modifier.height(6.dp))
        Text(label, color = Txt, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
        Text(sub, color = Muted, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }

@Composable
private fun Wire(c: Color, m: Modifier) = Box(m.height(2.dp).background(c))

@Composable
private fun DriveCard(st: UiState) {
    val now = System.currentTimeMillis() / 1000
    val cam = st.camGps?.takeIf { it.fix && now - it.ts < 15 }
    val g = cam ?: st.phoneGps
    Panel("주행") {
        Row(verticalAlignment = Alignment.Bottom) {
            Text(g?.speedKmh?.let { "%.0f".format(it) } ?: "-", color = Txt, fontSize = 52.sp, fontWeight = FontWeight.Bold, lineHeight = 52.sp)
            Spacer(Modifier.width(6.dp))
            Text("km/h", color = Muted, fontSize = 16.sp, modifier = Modifier.padding(bottom = 8.dp))
            Spacer(Modifier.weight(1f))
            Tag(if (cam != null) "대시캠 GPS" else if (g != null) "폰 GPS" else "GPS 없음", if (cam != null) Ok else if (g != null) Warn else Muted)
        }
        Kv("위치", g?.let { "%.5f, %.5f".format(it.lat, it.lon) } ?: "-")
        Kv("녹화 중 클립", st.recordingClip ?: if (st.paired) "-" else "페어링 후 표시")
    }
}

@Composable
private fun StatsRow(st: UiState) {
    val ctx = LocalContext.current
    val stored by produceState(0L, st.downloaded) { value = withContext(Dispatchers.IO) { ClipStore.totalBytes(ctx) } }
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Stat("받음", "${st.downloaded}", Modifier.weight(1f))
        Stat("올림", "${st.uploaded}", Modifier.weight(1f))
        Stat("대기", "${st.queue}", Modifier.weight(1f))
        Stat("폰 저장", gb(stored), Modifier.weight(1f))
    }
}

@Composable
private fun Stat(label: String, v: String, m: Modifier) =
    Column(m.clip(RoundedCornerShape(14.dp)).background(Card).padding(vertical = 12.dp, horizontal = 10.dp)) {
        Text(v, color = Txt, fontSize = 18.sp, fontWeight = FontWeight.Bold, maxLines = 1)
        Text(label, color = Muted, fontSize = 12.sp)
    }

@Composable
private fun LiveCard(st: UiState, prefs: Prefs) {
    var on by remember { mutableStateOf(false) }
    LaunchedEffect(st.camLinked) { if (!st.camLinked) on = false }
    Panel("실시간 미리보기", trailing = {
        TextButton(enabled = st.camLinked, onClick = { on = !on }) { Text(if (on) "닫기" else "보기") }
    }) {
        if (!st.camLinked) Text("대시캠에 연결되면 볼 수 있습니다.", color = Muted, fontSize = 13.sp)
        else if (!on) Text("대시캠 Wi-Fi로 직접 보므로 LTE 데이터를 쓰지 않습니다. 경로 ${prefs.livePath}", color = Muted, fontSize = 13.sp)
        else LivePlayer(prefs)
    }
}

@androidx.annotation.OptIn(UnstableApi::class)
@Composable
private fun LivePlayer(prefs: Prefs) {
    val ctx = LocalContext.current
    val net = RelayService.instance?.links?.cam
    if (net == null) { Text("대시캠 연결이 끊겼습니다", color = Muted); return }
    var status by remember(net) { mutableStateOf("연결 중…") }
    val player = remember(net) {
        ExoPlayer.Builder(ctx)
            .setLoadControl(DefaultLoadControl.Builder().setBufferDurationsMs(300, 2000, 250, 300).build())
            .build().apply {
                setMediaSource(RtspMediaSource.Factory().setForceUseRtpTcp(true).setSocketFactory(net.socketFactory)
                    .setTimeoutMs(8000).createMediaSource(MediaItem.fromUri("rtsp://${prefs.camHost}:554${prefs.livePath}")))
                addListener(object : Player.Listener {
                    override fun onPlaybackStateChanged(s: Int) {
                        status = when (s) { Player.STATE_BUFFERING -> "버퍼링…"; Player.STATE_READY -> ""; Player.STATE_ENDED -> "스트림 종료"; else -> status }
                    }
                    override fun onPlayerError(e: PlaybackException) {
                        status = "재생 실패: ${e.errorCodeName}" + if (!prefs.camToken.isNotEmpty()) " — 페어링 후 다시 시도하세요" else " — 진단에서 경로를 확인하세요"
                    }
                })
                prepare(); playWhenReady = true
            }
    }
    DisposableEffect(player) { onDispose { player.release() } }
    Box(Modifier.fillMaxWidth().aspectRatio(16f / 9f).clip(RoundedCornerShape(12.dp)).background(Color.Black)) {
        AndroidView(factory = { PlayerView(it).apply { this.player = player; useController = false } }, modifier = Modifier.fillMaxSize(),
            update = { it.player = player })
        if (status.isNotEmpty()) Text(status, color = Color.White, fontSize = 13.sp,
            modifier = Modifier.align(Alignment.Center).padding(16.dp).background(Color(0x99000000), RoundedCornerShape(8.dp)).padding(10.dp))
    }
}

// ============================ 클립 ============================
@Composable
private fun ClipsScreen(st: UiState, prefs: Prefs) {
    val ctx = LocalContext.current
    var filter by rememberSaveable { mutableStateOf("") }
    var refresh by remember { mutableIntStateOf(0) }
    val clips by produceState(emptyList<LocalClip>(), st.downloaded, st.uploaded, refresh) {
        value = withContext(Dispatchers.IO) { ClipStore.list(ctx) }
    }
    var playing by remember { mutableStateOf<LocalClip?>(null) }
    val shown = clips.filter { filter.isEmpty() || it.kind == filter }

    Column(Modifier.fillMaxSize()) {
        Row(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf("" to "전체", "EV" to "충격", "PA" to "주차", "NO" to "주행").forEach { (k, l) ->
                FilterChip(selected = filter == k, onClick = { filter = k }, label = { Text(l) })
            }
        }
        if (shown.isEmpty()) {
            Box(Modifier.fillMaxSize().padding(32.dp), contentAlignment = Alignment.Center) {
                Text(if (clips.isEmpty()) "아직 받은 클립이 없습니다.\n대시캠이 연결·페어링되면 녹화가 끝나는 대로 여기에 쌓입니다." else "이 종류의 클립이 없습니다.",
                    color = Muted, fontSize = 14.sp, lineHeight = 21.sp)
            }
        } else LazyColumn(contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            var lastDate = ""
            shown.forEach { c ->
                if (c.date != lastDate) { lastDate = c.date; item(key = "h" + c.date) { Text(c.date, color = Muted, fontSize = 13.sp, modifier = Modifier.padding(top = 8.dp)) } }
                item(key = c.file.path) {
                    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(Card).clickable { playing = c }.padding(14.dp),
                        verticalAlignment = Alignment.CenterVertically) {
                        Tag(c.kindLabel, when (c.kind) { "EV" -> Bad; "PA" -> Warn; else -> Accent })
                        Spacer(Modifier.width(10.dp))
                        Column(Modifier.weight(1f)) {
                            Text("${c.time} · ${c.camLabel}", color = Txt, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                            Text("%.0f MB".format(c.size / 1e6), color = Muted, fontSize = 12.sp)
                        }
                        if (c.uploaded) Icon(Icons.Filled.CheckCircle, "서버에 있음", tint = Ok)
                        else IconButton(enabled = prefs.agentToken.isNotBlank() && RelayService.instance != null, onClick = {
                            RelayService.instance?.clips?.queueUpload(c.file, force = true)
                            Bus.set { it.copy(toast = "${c.file.name} 업로드 대기열에 추가") }
                        }) { Icon(Icons.Filled.Send, "서버로 올리기", tint = Muted) }
                    }
                }
            }
        }
    }
    playing?.let { c -> ClipPlayer(c) { playing = null; refresh++ } }
}

@androidx.annotation.OptIn(UnstableApi::class)
@Composable
private fun ClipPlayer(c: LocalClip, onClose: () -> Unit) {
    val ctx = LocalContext.current
    val player = remember(c.file) { ExoPlayer.Builder(ctx).build().apply { setMediaItem(MediaItem.fromUri(Uri.fromFile(c.file))); prepare(); playWhenReady = true } }
    DisposableEffect(player) { onDispose { player.release() } }
    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Column(Modifier.fillMaxWidth().padding(12.dp).clip(RoundedCornerShape(18.dp)).background(Card).padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Tag(c.kindLabel, when (c.kind) { "EV" -> Bad; "PA" -> Warn; else -> Accent })
                Spacer(Modifier.width(8.dp))
                Text("${c.date} ${c.time} · ${c.camLabel}", color = Txt, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                IconButton(onClick = onClose) { Icon(Icons.Filled.Close, "닫기", tint = Muted) }
            }
            AndroidView(factory = { PlayerView(it).apply { this.player = player } }, modifier = Modifier.fillMaxWidth().aspectRatio(16f / 9f).clip(RoundedCornerShape(12.dp)),
                update = { it.player = player })
            Text(c.file.name + if (c.uploaded) " · 서버에 있음" else " · 폰에만 있음", color = Muted, fontSize = 12.sp)
        }
    }
}

// ============================ 설정 ============================
@Composable
private fun SettingsScreen(prefs: Prefs) {
    val ctx = LocalContext.current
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

    LazyColumn(contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        item {
            Panel("서버") {
                Text("서버 설치 마지막 화면이나 웹 설정 탭의 QR을 폰 카메라로 찍으면 아래 값이 자동으로 채워집니다.", color = Muted, fontSize = 13.sp)
                Field("서버 주소", server) { server = it }
                Field("폰 토큰", token, secret = true) { token = it }
            }
        }
        if (prefs.managed) item {
            Panel("관리자 설정 (서버에서 받음)") {
                Text("업로드·저장·GPS 설정은 웹 관리 UI(관리 탭 → 폰 동작)에서 바꿉니다. 바꾸면 폰에 바로 적용됩니다.", color = Muted, fontSize = 13.sp)
                Kv("서버 업로드", when (prefs.uploadPolicy) { "all" -> "전체"; "none" -> "안 함"; else -> "충격·주차만" })
                Kv("하루 업로드 한도", if (prefs.dailyCapMb == 0L) "무제한" else "${prefs.dailyCapMb} MB")
                Kv("일반 클립 중 후방 업로드", if (prefs.uploadRearOnNormal) "예" else "아니오")
                Kv("일반 주행 클립 폰에 받기", if (prefs.downloadNormal) "예" else "아니오")
                Kv("폰 저장 상한", "${prefs.maxLocalGb} GB")
                Kv("폰 GPS 전송", if (prefs.phoneGps) "예" else "아니오")
                Kv("대시캠 상태 주기", "${prefs.telemetrySec}초")
            }
        }
        if (!prefs.managed) item {
            Panel("서버 업로드") {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("events" to "충격·주차만", "all" to "전체", "none" to "안 함").forEach { (k, l) ->
                        FilterChip(selected = policy == k, onClick = { policy = k }, label = { Text(l) })
                    }
                }
                Field("하루 LTE 업로드 한도 (MB, 0 = 무제한)", cap, number = true) { cap = it.filter(Char::isDigit) }
                Text("한도를 넘으면 일반 주행 클립은 폰에만 둡니다. 충격·주차 클립은 항상 올립니다.", color = Muted, fontSize = 12.sp)
                Toggle("일반 주행 클립 중 후방만 업로드", rear) { rear = it }
            }
        }
        if (!prefs.managed) item {
            Panel("폰 저장") {
                Toggle("일반 주행 클립도 폰에 받기", normal) { normal = it }
                Field("폰 저장 상한 (GB, 넘으면 오래된 주행 클립부터 삭제)", maxGb, number = true) { maxGb = it.filter(Char::isDigit) }
            }
        }
        item {
            Panel("동작") {
                Toggle("앱을 열면 중계 자동 시작", auto) { auto = it }
                if (!prefs.managed) Toggle("폰 GPS도 함께 전송", phoneGps) { phoneGps = it }
            }
        }
        item {
            Panel("대시캠 Wi-Fi") {
                Text("평소에는 주변 70mai 대시캠을 자동으로 찾아 연결합니다.", color = Muted, fontSize = 13.sp)
                Toggle("직접 지정", adv) { adv = it }
                if (adv) {
                    Field("SSID 고정 (비우면 자동)", ssid) { ssid = it }
                    Field("Wi-Fi 비밀번호 (비우면 12345678)", pass, secret = true) { pass = it }
                    Field("대시캠 IP (연결 시 자동 갱신)", host) { host = it }
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(if (prefs.camToken.isNotEmpty()) "대시캠 인증: 완료" else "대시캠 인증: 안 됨", color = Muted, fontSize = 13.sp, modifier = Modifier.weight(1f))
                    if (prefs.camToken.isNotEmpty()) TextButton(onClick = {
                        prefs.camToken = ""; Bus.set { it.copy(paired = false, needPair = true, toast = "대시캠 인증을 지웠습니다. 다시 페어링하세요") }
                    }) { Text("인증 초기화") }
                }
            }
        }
        item {
            Button(modifier = Modifier.fillMaxWidth().height(52.dp), onClick = {
                prefs.serverUrl = server.trim().trimEnd('/'); prefs.agentToken = token.trim()
                if (!prefs.managed) {
                    prefs.uploadPolicy = policy; prefs.dailyCapMb = cap.toLongOrNull() ?: 0L; prefs.uploadRearOnNormal = rear
                    prefs.downloadNormal = normal; prefs.maxLocalGb = (maxGb.toLongOrNull() ?: 20L).coerceAtLeast(1); prefs.phoneGps = phoneGps
                }
                prefs.autoStart = auto
                prefs.ssidManual = if (adv) ssid.trim() else ""; prefs.wifiPass = pass; prefs.camHost = host.trim().ifBlank { prefs.camHost }
                Bus.set { it.copy(toast = "저장했습니다" + if (it.running) " · 중계를 다시 시작합니다" else "") }
                if (Bus.state.value.running) restartRelay(ctx)
            }) { Text("저장", fontSize = 16.sp) }
        }
        item { Text("대시픽 v${BuildInfo.VERSION} (빌드 ${BuildInfo.CODE}) · 앱 설치 주소 ${prefs.serverUrl}/app", color = Muted, fontSize = 12.sp) }
    }
}

// ============================ 진단 ============================
@Composable
private fun DiagScreen(st: UiState, prefs: Prefs) {
    val scope = rememberCoroutineScope()
    val logs by Bus.logs.collectAsState()
    var showTele by remember { mutableStateOf(false) }
    LazyColumn(contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        item {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(enabled = st.camLinked && !st.probing, modifier = Modifier.weight(1f), onClick = {
                    val svc = RelayService.instance ?: return@Button
                    Bus.set { it.copy(probing = true) }
                    scope.launch(Dispatchers.IO) { svc.runDiag("폰") }
                }) { Text(if (st.probing) "진단 중…" else "진단 실행") }
                OutlinedButton(enabled = st.camLinked && st.pairing == null, modifier = Modifier.weight(1f), onClick = {
                    RelayService.instance?.let { s -> scope.launch(Dispatchers.IO) { s.pairNow("수동") } }
                }) { Text(if (st.paired) "다시 페어링" else "페어링") }
            }
            if (!st.camLinked) Text("대시캠 Wi-Fi에 연결되면 진단할 수 있습니다.", color = Muted, fontSize = 13.sp, modifier = Modifier.padding(top = 8.dp))
            st.pairing?.let { Text(it, color = Accent, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 8.dp)) }
        }
        if (st.probe.isNotEmpty()) item {
            Panel("진단 결과") {
                st.probe.forEach { d ->
                    Row(verticalAlignment = Alignment.Top, modifier = Modifier.padding(vertical = 4.dp)) {
                        Icon(when (d.ok) { true -> Icons.Filled.CheckCircle; false -> Icons.Filled.Warning; null -> Icons.Filled.Info }, null,
                            tint = when (d.ok) { true -> Ok; false -> Warn; null -> Muted }, modifier = Modifier.size(18.dp).padding(top = 2.dp))
                        Spacer(Modifier.width(10.dp))
                        Column {
                            Text(d.title, color = Txt, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                            if (d.detail.isNotEmpty()) Text(d.detail, color = Muted, fontSize = 12.sp, lineHeight = 17.sp)
                        }
                    }
                }
            }
        }
        if (st.telemetry.isNotEmpty()) item {
            Panel("대시캠 상태값", trailing = { TextButton(onClick = { showTele = !showTele }) { Text(if (showTele) "접기" else "펼치기") } }) {
                if (showTele) st.telemetry.forEach { (k, v) -> Mono("$k  $v") } else Text("${st.telemetry.size}개 항목", color = Muted, fontSize = 13.sp)
            }
        }
        item { Panel("로그") { logs.take(150).forEach { Mono(it) } } }
    }
}

// ============================ 공통 ============================
@Composable
private fun Panel(title: String?, trailing: (@Composable () -> Unit)? = null, content: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(18.dp)).background(Card).padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        if (title != null) Row(verticalAlignment = Alignment.CenterVertically) {
            Text(title, color = Color(0xFF9DB4D8), fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
            trailing?.invoke()
        }
        content()
    }
}

@Composable private fun Tag(text: String, c: Color) =
    Text(text, color = c, fontSize = 12.sp, fontWeight = FontWeight.SemiBold,
        modifier = Modifier.clip(RoundedCornerShape(8.dp)).background(c.copy(alpha = .15f)).padding(horizontal = 8.dp, vertical = 3.dp))

@Composable private fun Kv(k: String, v: String) = Row(Modifier.fillMaxWidth()) {
    Text(k, color = Muted, fontSize = 14.sp)
    Spacer(Modifier.width(12.dp))
    Text(v, color = Txt, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f), textAlign = androidx.compose.ui.text.style.TextAlign.End)
}

@Composable private fun Mono(s: String) = Text(s, color = Color(0xFFB8C2CC), fontSize = 11.sp, fontFamily = FontFamily.Monospace, lineHeight = 15.sp)

@Composable private fun Field(label: String, v: String, secret: Boolean = false, number: Boolean = false, on: (String) -> Unit) =
    OutlinedTextField(v, on, label = { Text(label) }, singleLine = true, modifier = Modifier.fillMaxWidth(),
        visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None,
        keyboardOptions = if (number) KeyboardOptions(keyboardType = KeyboardType.Number) else KeyboardOptions.Default)

@Composable private fun Toggle(label: String, v: Boolean, on: (Boolean) -> Unit) =
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Text(label, color = Txt, fontSize = 14.sp, modifier = Modifier.weight(1f))
        Switch(v, on)
    }

private fun gb(b: Long) = if (b >= 1e9) "%.1f GB".format(b / 1e9) else "%.0f MB".format(b / 1e6)
