package app.withpic.dashpic

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Phone
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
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
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.isActive
import androidx.compose.ui.graphics.asImageBitmap

// ============================ 홈 ============================
@Composable
internal fun HomeScreen(st: UiState, prefs: Prefs, pad: PaddingValues, goTab: (Int) -> Unit) {
    LazyColumn(
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = pad.calculateTopPadding() + 8.dp, bottom = pad.calculateBottomPadding() + 24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item(key = "hero") { StatusHero(st, prefs, goTab) }
        item(key = "todo") { TodoCard(st, prefs) }
        item(key = "pipe") { Pipeline(st, prefs) }
        item(key = "drive") { DriveCard(st) }
        item(key = "dashinfo") { DashInfoCard(st) }
        item(key = "srv") { ServerRecCard(st) }
        item(key = "stats") { StatsRow(st, prefs) }
        item(key = "live") { LiveCard(st, prefs) }
    }
}

// ---------- 상태 히어로: 지금 가장 중요한 한 가지와 다음 행동 ----------
private data class Hero(val key: String, val title: String, val desc: String, val tone: Color, val busy: Boolean)

@Composable
private fun StatusHero(st: UiState, prefs: Prefs, goTab: (Int) -> Unit) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val c = dc
    var pass by remember { mutableStateOf("") }

    // 페어링 남은 시간: 서비스는 10초마다 문구를 갱신하므로 사이를 1초씩 이어서 센다
    val parsed = pairingSeconds(st.pairing)
    var left by remember { mutableIntStateOf(0) }
    LaunchedEffect(parsed) {
        left = parsed ?: 0
        while (left > 0) { delay(1000); left-- }
    }

    val h = when {
        !st.running -> Hero("off", "중계가 꺼져 있어요", "켜면 주변의 70mai 대시캠을 찾아 자동으로 연결합니다.", c.muted, false)
        !st.camLinked && st.needPassword -> Hero("pw", "대시캠 Wi-Fi 비밀번호가 필요해요", "기본 비밀번호(12345678)가 맞지 않습니다. 대시캠 메뉴의 Wi-Fi 비밀번호를 한 번만 입력하세요.", c.warn, false)
        !st.camLinked -> Hero("find", "대시캠 연결 중…", st.wifiStatus, c.accent, true)
        st.pairing != null -> Hero("pairing", if (parsed != null) "대시캠 버튼을 눌러 승인하세요 (${left}초)" else "대시캠에서 승인해 주세요", st.pairing, c.accent, true)
        st.needPair && !st.paired -> Hero("pair", "대시캠 인증이 필요해요", "차를 세운 뒤 [페어링]을 누르고, 대시캠에 안내가 뜨면 대시캠 버튼을 눌러 승인하세요. 정차 중이면 자동으로 요청합니다.", c.warn, false)
        prefs.agentToken.isBlank() -> Hero("setup", "서버 연결 설정이 필요해요", "서버 설치 마지막 화면(또는 웹 설정 탭)의 QR을 폰 카메라로 찍으면 자동으로 설정됩니다.", c.warn, false)
        st.tunnel != "연결됨" -> Hero("server", "서버에 연결하는 중…", "${prefs.serverUrl} · ${st.tunnel}", c.accent, true)
        else -> Hero("ok", "중계 중", "녹화본은 폰에 저장되고, 충격·주차 클립과 위치는 서버로 전송됩니다.", c.ok, false)
    }
    val tone by animateColorAsState(h.tone, label = "heroTone")

    Column(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(20.dp)).background(c.card)
            .border(1.dp, tone.copy(alpha = .5f), RoundedCornerShape(20.dp)).padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        AnimatedContent(targetState = h, contentKey = { it.key + it.title }, transitionSpec = { fadeIn() togetherWith fadeOut() }, label = "hero") { s ->
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Dot(s.tone, 12)
                    Spacer(Modifier.width(12.dp))
                    Text(s.title, color = c.txt, fontSize = 22.sp, fontWeight = FontWeight.Bold, lineHeight = 28.sp,
                        style = NumStyle.copy(fontWeight = FontWeight.Bold), modifier = Modifier.weight(1f))
                    if (s.busy) { Spacer(Modifier.width(10.dp)); CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = s.tone) }
                }
                Text(s.desc, color = c.muted, fontSize = 14.sp, lineHeight = 20.sp)
            }
        }
        if (parsed != null && st.pairing != null) {
            val p = (left / 60f).coerceIn(0f, 1f)
            LinearProgressIndicator(progress = { p }, modifier = Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp)),
                color = c.accent, trackColor = c.line, strokeCap = StrokeCap.Round)
        }
        when {
            !st.running -> Button(onClick = { RelayService.start(ctx) }, Modifier.fillMaxWidth().height(52.dp)) { Text("중계 시작", fontSize = 16.sp) }
            !st.camLinked && st.needPassword -> {
                Field("대시캠 Wi-Fi 비밀번호", pass, secret = true) { pass = it }
                Button(enabled = pass.length >= 8, onClick = { RelayService.instance?.links?.retryWithPassword(pass) },
                    modifier = Modifier.fillMaxWidth().height(52.dp)) { Text("연결", fontSize = 16.sp) }
            }
            st.camLinked && st.needPair && !st.paired && st.pairing == null ->
                Button(onClick = { RelayService.instance?.let { s -> scope.launch(Dispatchers.IO) { s.pairNow("수동") } } },
                    modifier = Modifier.fillMaxWidth().height(52.dp)) { Text("페어링", fontSize = 16.sp) }
            prefs.agentToken.isBlank() -> OutlinedButton(onClick = { goTab(3) }, Modifier.fillMaxWidth().height(52.dp)) { Text("직접 입력하기") }
        }
    }
}

// ---------- 할 일: 권한·배터리 최적화·업데이트를 한 목록으로 ----------
private data class Todo(val key: String, val icon: ImageVector, val tone: Color, val title: String, val desc: String, val action: String, val enabled: Boolean, val run: () -> Unit)

@Composable
private fun TodoCard(st: UiState, prefs: Prefs) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val c = dc
    val pm = remember(ctx) { ctx.getSystemService(android.os.PowerManager::class.java) }
    val check = { requiredPerms().filter { ctx.checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED } }
    var missing by remember { mutableStateOf(check()) }
    var ignoring by remember { mutableStateOf(pm?.isIgnoringBatteryOptimizations(ctx.packageName) ?: true) }
    val hasBg = { ctx.checkSelfPermission(android.Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED }
    var bgLoc by remember { mutableStateOf(hasBg()) }
    val bgLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        bgLoc = hasBg()
        // 시스템이 창을 더 띄우지 않으면(이미 거부) 앱 설정으로
        if (!ok && (ctx as? Activity)?.shouldShowRequestPermissionRationale(android.Manifest.permission.ACCESS_BACKGROUND_LOCATION) == false) runCatching {
            ctx.startActivity(Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${ctx.packageName}")))
        }
    }
    LaunchedEffect(Unit) {
        while (true) {
            delay(3000)
            missing = check()
            bgLoc = hasBg()
            ignoring = pm?.isIgnoringBatteryOptimizations(ctx.packageName) ?: true
        }
    }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        missing = check()
        // 꺼져 있으면 자동 시작 설정에 따라 켜고, 실행 중이면 다시 불러 새 위치 권한으로 폰 GPS를 켠다
        if (prefs.autoStart || Bus.state.value.running) RelayService.start(ctx)
    }
    var dismissed by rememberSaveable { mutableStateOf(setOf<String>()) }

    val todos = buildList {
        st.update?.let { u ->
            if (u.reinstall) add(Todo("update", Icons.Filled.Warning, c.warn, "새 버전 v${u.versionName} — 한 번만 다시 설치",
                "앱 서명 키가 바뀌어 덮어 설치가 안 됩니다. 안내 화면에서 받은 뒤 이 앱을 지우고 설치하세요.", "안내 열기", true) { Updater.openReinstall(ctx, prefs) })
            else add(Todo("update", Icons.Filled.Notifications, c.accent, "새 버전 v${u.versionName}",
                st.updating ?: "현재 v${BuildInfo.VERSION} · %.1f MB".format(u.size / 1e6), "업데이트", st.updating == null) {
                scope.launch { Updater.install(ctx, u) }
            })
        }
        if (missing.isNotEmpty()) {
            val labels = missing.map {
                when (it) {
                    android.Manifest.permission.ACCESS_FINE_LOCATION -> "위치"
                    android.Manifest.permission.POST_NOTIFICATIONS -> "알림"
                    else -> "근처 기기"
                }
            }.distinct().joinToString(" · ")
            add(Todo("perm", Icons.Filled.Warning, c.warn, "권한이 필요해요: $labels",
                "위치·근처 기기는 대시캠 Wi-Fi 자동 연결과 폰 GPS에, 알림은 중계 상태 표시에 씁니다.", "허용", true) {
                // 처음엔 시스템 요청 창, 두 번 거부돼 시스템이 창을 더 띄우지 않으면 앱 설정 화면으로(무한 재요청 없음)
                val act = ctx as? Activity
                val canAsk = !prefs.permAsked || (act != null && missing.any { act.shouldShowRequestPermissionRationale(it) })
                if (canAsk) {
                    prefs.permAsked = true
                    runCatching { launcher.launch(withCoarse(missing)) }
                } else runCatching {
                    ctx.startActivity(Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${ctx.packageName}")))
                }
            })
        }
        // 재부팅·업데이트 뒤 앱을 안 열어도 GPS가 켜지려면 '항상 허용'이 필요하다(정확한 위치가 이미 있을 때만 요청할 수 있음)
        if (!bgLoc && prefs.phoneGps && android.Manifest.permission.ACCESS_FINE_LOCATION !in missing) add(Todo("bgloc", Icons.Filled.Warning, c.warn, "위치를 '항상 허용'으로 바꿔 주세요",
            "재부팅하거나 앱이 업데이트된 뒤 앱을 열지 않아도 폰 GPS가 켜집니다.", "설정", true) {
            runCatching { bgLauncher.launch(android.Manifest.permission.ACCESS_BACKGROUND_LOCATION) }
        })
        if (!ignoring) add(Todo("battery", Icons.Filled.Warning, c.warn, "배터리 최적화 예외가 필요해요",
            "화면이 꺼져도 중계가 멈추지 않게 대시픽을 '제한 없음'으로 둡니다.", "해제", true) { openBatterySettings(ctx) })
    }.filter { it.key !in dismissed }

    AnimatedVisibility(visible = todos.isNotEmpty(), enter = fadeIn() + expandVertically(), exit = fadeOut() + shrinkVertically()) {
        Panel("할 일 ${todos.size}", border = c.warn.copy(alpha = .35f)) {
            todos.forEach { t ->
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    IconBadge(t.icon, t.tone, 40)
                    Spacer(Modifier.width(12.dp))
                    Column(Modifier.weight(1f)) {
                        Text(t.title, color = c.txt, fontWeight = FontWeight.SemiBold, fontSize = 15.sp)
                        Text(t.desc, color = c.muted, fontSize = 12.sp, lineHeight = 17.sp)
                    }
                    Spacer(Modifier.width(8.dp))
                    Button(enabled = t.enabled, onClick = t.run, modifier = Modifier.heightIn(min = 48.dp)) { Text(t.action) }
                    IconButton(onClick = { dismissed = dismissed + t.key }) { Icon(Icons.Filled.Close, "나중에", tint = c.muted) }
                }
            }
        }
    }
}

private fun openBatterySettings(ctx: Context) {
    runCatching {
        ctx.startActivity(Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${ctx.packageName}")))
    }.recoverCatching { ctx.startActivity(Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) }
        .onFailure { Bus.set { s -> s.copy(toast = "설정 화면을 열 수 없습니다. 설정 → 앱 → 대시픽 → 배터리에서 '제한 없음'을 고르세요") } }
}

// ---------- 파이프라인: 대시캠 → 폰 → 서버 ----------
@Composable
private fun Pipeline(st: UiState, prefs: Prefs) {
    val c = dc
    val cam = when { st.camLinked && st.paired -> c.ok; st.camLinked -> c.warn; else -> c.line }
    val phone = when { !st.running -> c.line; st.cellLinked -> c.ok; else -> c.warn }
    val server = when (st.tunnel) { "연결됨" -> c.ok; "연결 중" -> c.warn; else -> c.line }
    Panel(null) {
        Row(verticalAlignment = Alignment.Top) {
            Node(IcCam, "대시캠", when { !st.camLinked -> "미연결"; !st.paired -> "인증 필요"; else -> prefs.ssid.ifBlank { "연결됨" } }, cam, Modifier.weight(1f))
            Link(cam == c.ok && phone == c.ok, cam != c.line && phone != c.line, Modifier.weight(.6f).padding(top = 25.dp))
            Node(Icons.Filled.Phone, "폰", if (!st.running) "꺼짐" else if (st.cellLinked) "LTE" else "LTE 없음", phone, Modifier.weight(1f))
            Link(phone == c.ok && server == c.ok, phone != c.line && server != c.line, Modifier.weight(.6f).padding(top = 25.dp))
            Node(IcCloud, "서버", Uri.parse(prefs.serverUrl).host ?: "-", server, Modifier.weight(1f))
        }
    }
}

@Composable
private fun Node(icon: ImageVector, label: String, sub: String, col: Color, m: Modifier) {
    val c = dc
    val tint by animateColorAsState(col, label = "node")
    val off = col == c.line
    Column(m, horizontalAlignment = Alignment.CenterHorizontally) {
        Box(Modifier.size(52.dp).clip(CircleShape).background(if (off) c.card2 else tint.copy(alpha = .14f))
            .border(1.5.dp, tint, CircleShape), contentAlignment = Alignment.Center) {
            Icon(icon, null, tint = if (off) c.muted else tint, modifier = Modifier.size(24.dp))
        }
        Spacer(Modifier.height(8.dp))
        Text(label, color = c.txt, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
        Text(sub, color = c.muted, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.Center)
    }
}

/** 연결선: 정상이면 점이 흐르고, 일부만 연결이면 점선, 끊기면 흐린 선 */
@Composable
private fun Link(flowing: Boolean, partial: Boolean, m: Modifier) {
    val c = dc
    val col by animateColorAsState(if (flowing) c.ok else if (partial) c.warn.copy(alpha = .7f) else c.line, label = "link")
    val still = reducedMotion()
    val phase = if (flowing && !still) {
        val t = rememberInfiniteTransition(label = "flow")
        t.animateFloat(0f, 1f, infiniteRepeatable(tween(1400, easing = LinearEasing), RepeatMode.Restart), label = "phase").value
    } else 0f
    Canvas(m.height(4.dp).fillMaxWidth()) {
        val y = size.height / 2
        if (flowing) {
            drawLine(col.copy(alpha = .35f), Offset(0f, y), Offset(size.width, y), strokeWidth = 2.dp.toPx(), cap = StrokeCap.Round)
            val gap = size.width / 3
            for (i in 0..2) {
                val x = ((i + phase) * gap) % size.width
                drawCircle(col, radius = 2.5.dp.toPx(), center = Offset(x, y))
            }
        } else if (partial) {
            val dash = 6.dp.toPx(); var x = 0f
            while (x < size.width) { drawLine(col, Offset(x, y), Offset((x + dash / 2).coerceAtMost(size.width), y), strokeWidth = 2.dp.toPx(), cap = StrokeCap.Round); x += dash }
        } else drawLine(col, Offset(0f, y), Offset(size.width, y), strokeWidth = 2.dp.toPx(), cap = StrokeCap.Round)
    }
}

// ---------- 주행: 큰 속도 ----------
@Composable
private fun DriveCard(st: UiState) {
    val c = dc
    val now = System.currentTimeMillis() / 1000
    val cam = st.camGps?.takeIf { it.fix && now - it.ts < 15 }
    val g = cam ?: st.phoneGps?.takeIf { now - it.ts < 60 }     // 1분 넘은 위치는 지금 속도처럼 보이지 않게
    val ctx = LocalContext.current
    Panel(null) {
        Row(verticalAlignment = Alignment.Bottom) {
            Text(g?.speedKmh?.let { "%.0f".format(it) } ?: "--", color = c.txt, style = NumBig)
            Spacer(Modifier.width(8.dp))
            Text("km/h", color = c.muted, fontSize = 18.sp, modifier = Modifier.padding(bottom = 10.dp))
            Spacer(Modifier.weight(1f))
            Column(horizontalAlignment = Alignment.End, modifier = Modifier.padding(bottom = 10.dp)) {
                Tag(if (cam != null) "대시캠 GPS" else if (g != null) "폰 GPS" else "GPS 없음", if (cam != null) c.ok else if (g != null) c.warn else c.muted)
            }
        }
        Kv("위치", g?.let { "%.5f, %.5f".format(it.lat, it.lon) } ?: "-")
        // 안 나오면 이유와 고치는 버튼
        if (g == null && st.running && st.gpsNote != null) {
            Text(st.gpsNote, color = c.warn, fontSize = 13.sp)
            val fix = when (st.gpsState) {
                GpsLogic.State.LOCATION_OFF -> "위치 켜기" to Intent(android.provider.Settings.ACTION_LOCATION_SOURCE_SETTINGS)
                GpsLogic.State.NO_PERMISSION, GpsLogic.State.COARSE_ONLY, GpsLogic.State.BACKGROUND_BLOCKED ->
                    "위치 권한 설정" to Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${ctx.packageName}"))
                else -> null
            }
            if (fix != null) OutlinedButton(onClick = { runCatching { ctx.startActivity(fix.second) } }, Modifier.fillMaxWidth()) { Text(fix.first) }
        }
        Kv("녹화 중 클립", st.recordingClip ?: if (st.paired) "-" else "페어링 후 표시")
    }
}

// ---------- 서버 녹화: 폰이 중계한 라이브를 서버가 녹화·캡처하는지 ----------
@Composable
private fun ServerRecCard(st: UiState) {
    val c = dc
    val ctx = LocalContext.current
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    var tun by remember { mutableLongStateOf(0L) }
    LaunchedEffect(Unit) {
        val sp = ctx.getSharedPreferences("dashpic_meter", Context.MODE_PRIVATE)
        while (true) {
            now = System.currentTimeMillis()
            tun = if (sp.getString("day", "") == ServiceLogic.kstDay(now)) sp.getLong("tun", 0L) else 0L
            delay(5000)
        }
    }
    val (title, desc, ok) = ServiceLogic.srvText(st.srv, st.camLinked, st.tunnel == "연결됨", now)
    Panel("서버 녹화", trailing = { Tag(title, if (ok) c.ok else c.warn) }) {
        Text(desc, color = c.muted, fontSize = 13.sp, lineHeight = 19.sp)
        st.srv?.takeIf { it.on && now - it.at < 120_000 }?.let {
            Kv("마지막 녹화", if (it.recAgeS < 0) "없음" else if (it.recAgeS < 5) "방금" else "${it.recAgeS}초 전")
            Kv("마지막 1초 캡처", if (it.shotAgeS < 0) "없음" else if (it.shotAgeS < 5) "방금" else "${it.shotAgeS}초 전")
        }
        Kv("오늘 라이브로 보낸 양", "%.0f MB".format(tun / 1e6))
    }
}

// ---------- 숫자 줄 ----------
@Composable
private fun StatsRow(st: UiState, prefs: Prefs) {
    val ctx = LocalContext.current
    val c = dc
    val stored by produceState(0L, st.downloaded) { value = withContext(Dispatchers.IO) { ClipStore.totalBytes(ctx) } }
    // 오늘 업로드량: 서비스의 DataMeter가 30초마다 저장하는 값을 읽는다(KST 날짜가 다르면 0)
    var upToday by remember { mutableLongStateOf(0L) }
    LaunchedEffect(Unit) {
        val sp = ctx.getSharedPreferences("dashpic_meter", Context.MODE_PRIVATE)
        while (true) {
            upToday = if (sp.getString("day", "") == ServiceLogic.kstDay(System.currentTimeMillis())) sp.getLong("up", 0L) else 0L
            delay(5000)
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Stat("받음", "${st.downloaded}", null, Modifier.weight(1f))
            Stat("올림", "${st.uploaded + st.liteUp}", null, Modifier.weight(1f))
            Stat("대기", "${st.queue + st.liteQueue}", if (st.queue + st.liteQueue > 0) c.accent else null, Modifier.weight(1f))
            Stat("올린 MB", "%.0f".format(upToday / 1e6), null, Modifier.weight(1f))
        }
        st.dl?.let { DownloadCard(it) }
        val cap = prefs.dailyCapMb
        Text("파일로 올린 것만 셉니다(720p 경량본 ${st.liteUp} · 원본 ${st.uploaded}). 라이브 녹화는 위 서버 녹화에 있습니다.",
            color = c.muted, fontSize = 12.sp, lineHeight = 17.sp, modifier = Modifier.padding(horizontal = 4.dp))
        Text("폰 저장 ${gb(stored)} · 하루 업로드 한도 " + (if (cap == 0L) "무제한" else "${cap} MB"),
            color = c.muted, fontSize = 12.sp, modifier = Modifier.padding(horizontal = 4.dp))
    }
}

@Composable
private fun Stat(label: String, v: String, tint: Color?, m: Modifier) {
    val c = dc
    Column(m.clip(CardShape).background(c.card).border(1.dp, c.line, CardShape).padding(vertical = 14.dp, horizontal = 12.dp)) {
        AnimatedContent(targetState = v, transitionSpec = { fadeIn() togetherWith fadeOut() }, label = "stat") { t ->
            Text(t, color = tint ?: c.txt, style = NumStyle.copy(fontSize = 24.sp), maxLines = 1)
        }
        Text(label, color = c.muted, fontSize = 12.sp, maxLines = 1)
    }
}

// ---------- 실시간 미리보기 ----------
@Composable
private fun LiveCard(st: UiState, prefs: Prefs) {
    val c = dc
    var on by remember { mutableStateOf(false) }
    var rear by rememberSaveable { mutableStateOf(false) }
    var retry by remember { mutableIntStateOf(0) }
    LaunchedEffect(st.camLinked) { if (!st.camLinked) on = false }
    // A810 공식 경로: 전방 /livestream/12, 후방 /livestream/13. 진단에서 찾은 값이 있으면 그것을 쓴다
    val rearPath = prefs.livePathRear.ifBlank { if (prefs.livePath == "/livestream/12") "/livestream/13" else "" }
    val path = if (rear && rearPath.isNotEmpty()) rearPath else prefs.livePath
    var sensorSet by remember { mutableStateOf(false) }
    LaunchedEffect(rear, on, st.camLinked) {
        sensorSet = false
        if (on && st.camLinked) {
            withContext(Dispatchers.IO) { runCatching { RelayService.instance?.api?.setLiveSensor(rear) } }
            delay(600)   // 대시캠이 스트림을 바꿀 시간
        }
        sensorSet = true
    }
    Panel("실시간 미리보기", trailing = {
        TextButton(enabled = st.camLinked, onClick = { on = !on }, modifier = Modifier.heightIn(min = 48.dp)) { Text(if (on) "닫기" else "보기") }
    }) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            FilterChip(selected = !rear, onClick = { rear = false }, label = { Text("전방") })
            FilterChip(selected = rear, onClick = { rear = true }, label = { Text("후방") })
        }
        when {
            !st.camLinked -> LiveEmpty("대시캠에 연결되면 볼 수 있습니다.")
            !on -> LiveEmpty("대시캠 Wi-Fi로 직접 보므로 LTE 데이터를 쓰지 않습니다.\n경로 $path")
            // A810 실기기: RTSP는 경로와 상관없이 한 화면만 준다 → 대시캠에 내보낼 카메라를 바꾼 뒤(setwifistream) 다시 연결
            !sensorSet -> LiveEmpty(if (rear) "후방 카메라로 바꾸는 중…" else "전방 카메라로 바꾸는 중…")
            else -> LivePlayer(prefs, prefs.livePath, retry * 2 + (if (rear) 1 else 0)) { retry++ }
        }
    }
}

@Composable
private fun LiveEmpty(msg: String) {
    val c = dc
    Box(Modifier.fillMaxWidth().aspectRatio(16f / 9f).clip(RoundedCornerShape(12.dp)).background(c.card2), contentAlignment = Alignment.Center) {
        Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.padding(20.dp)) {
            Icon(IcCam, null, tint = c.muted, modifier = Modifier.size(32.dp))
            Spacer(Modifier.height(8.dp))
            Text(msg, color = c.muted, fontSize = 13.sp, lineHeight = 19.sp, textAlign = TextAlign.Center)
        }
    }
}

@androidx.annotation.OptIn(UnstableApi::class)
@Composable
private fun LivePlayer(prefs: Prefs, path: String, retryKey: Int, onRetry: () -> Unit) {
    val ctx = LocalContext.current
    val net = RelayService.instance?.links?.cam
    if (net == null) { LiveEmpty("대시캠 연결이 끊겼습니다"); return }
    var status by remember(net, path, retryKey) { mutableStateOf("연결 중…") }
    var failed by remember(net, path, retryKey) { mutableStateOf(false) }
    // A810은 PLAY 요청 주소를 자기 Content-Base와 그대로 비교하는 것으로 보인다(실기기: :554 포함 주소로 PLAY 404) → 주소 형태를 바꿔 가며 시도
    // 먼저 DESCRIBE로 대시캠이 알려 주는 Content-Base를 받아 그 주소 그대로 재생한다(ExoPlayer는 PLAY를 재생 주소로 보낸다)
    var candState by remember(net, path, retryKey) { mutableStateOf<List<String>?>(null) }
    LaunchedEffect(net, path, retryKey) {
        // 로컬 프록시가 PLAY 주소를 대시캠이 발급한 세션 주소(Content-Base)로 고쳐 준다(RtspFix)
        val port = withContext(Dispatchers.IO) { LiveProxy.port(net, prefs.camHost) }
        candState = listOf("rtsp://127.0.0.1:$port$path")
    }
    val cands = candState ?: run { LiveEmpty("대시캠 영상에 연결 중…"); return }
    var attempt by remember(net, path, retryKey) { mutableStateOf(0) }
    // 라이브는 끝나는 일이 없다: 다른 앱에 갔다 오면(RTSP 세션 끊김)·스트림이 끝나면 새로 연결한다
    var revive by remember(net, path, retryKey) { mutableIntStateOf(0) }
    var ended by remember(net, path, retryKey, revive) { mutableStateOf(false) }
    val owner = LocalLifecycleOwner.current
    var visible by remember { mutableStateOf(true) }
    DisposableEffect(owner) {
        val obs = LifecycleEventObserver { _, e ->
            when (e) {
                Lifecycle.Event.ON_STOP -> visible = false
                Lifecycle.Event.ON_START -> if (!visible) { visible = true; revive++ }
                else -> {}
            }
        }
        owner.lifecycle.addObserver(obs); onDispose { owner.lifecycle.removeObserver(obs) }
    }
    LaunchedEffect(ended) { if (ended) { delay(1200); revive++ } }
    val player = remember(net, path, retryKey, attempt, cands, revive) {
        ExoPlayer.Builder(ctx)
            .setLoadControl(DefaultLoadControl.Builder().setBufferDurationsMs(300, 2000, 250, 300).build())
            .build().apply {
                setMediaSource(RtspMediaSource.Factory().setForceUseRtpTcp(true)
                    .setTimeoutMs(8000).createMediaSource(MediaItem.fromUri(cands[attempt])))
                addListener(object : Player.Listener {
                    override fun onPlaybackStateChanged(s: Int) {
                        if (s == Player.STATE_READY && status.isNotEmpty()) Bus.log("미리보기 연결: ${cands[attempt]}")
                        status = when (s) { Player.STATE_BUFFERING -> "버퍼링…"; Player.STATE_READY -> ""; Player.STATE_ENDED -> "다시 연결 중…"; else -> status }
                        if (s == Player.STATE_ENDED) ended = true
                    }
                    override fun onPlayerError(e: PlaybackException) {
                        Bus.log("미리보기 오류 ${cands[attempt]}: ${e.errorCodeName} · ${e.cause?.javaClass?.simpleName ?: "-"} ${e.cause?.message?.take(120) ?: ""}")
                        if (attempt < cands.lastIndex) { attempt++; status = "다른 주소로 다시 연결…"; return }
                        // 잠깐 끊긴 것(앱 전환·Wi-Fi 흔들림)은 몇 번 조용히 다시 붙는다
                        if (revive < 3 && e.errorCode != PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND) { status = "다시 연결 중…"; ended = true; return }
                        failed = true
                        status = "재생 실패: ${e.errorCodeName}" + if (prefs.camToken.isEmpty()) " — 페어링 후 다시 시도하세요" else " — 진단에서 경로를 확인하세요"
                    }
                })
                prepare(); playWhenReady = true
            }
    }
    DisposableEffect(player) { onDispose { player.release() } }
    LaunchedEffect(visible) { if (!visible) player.pause() }
    Box(Modifier.fillMaxWidth().aspectRatio(16f / 9f).clip(RoundedCornerShape(12.dp)).background(Color.Black)) {
        AndroidView(factory = { PlayerView(it).apply { this.player = player; useController = false } }, modifier = Modifier.fillMaxSize(),
            update = { it.player = player })
        if (status.isNotEmpty()) Column(
            Modifier.align(Alignment.Center).padding(16.dp).background(Color(0xB3000000), RoundedCornerShape(10.dp)).padding(12.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (failed) Icon(Icons.Filled.Info, null, tint = Color.White, modifier = Modifier.size(16.dp))
                else CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp, color = Color.White)
                Spacer(Modifier.width(8.dp))
                Text(status, color = Color.White, fontSize = 13.sp)
            }
            if (failed) TextButton(onClick = onRetry, modifier = Modifier.heightIn(min = 48.dp)) {
                Icon(Icons.Filled.Refresh, null, tint = Color.White, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text("다시 시도", color = Color.White)
            }
        }
    }
}

/** 대시캠 → 폰 받기 진행률(퍼센트·속도·남은 시간) */
@Composable
internal fun DownloadCard(d: DlProgress) {
    val c = dc
    Column(Modifier.fillMaxWidth().clip(CardShape).background(c.card).border(1.dp, c.line, CardShape).padding(14.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("받는 중", color = c.muted, fontSize = 12.sp, modifier = Modifier.weight(1f))
            Text("${d.percent}%", color = c.accent, style = NumStyle.copy(fontSize = 22.sp))
        }
        Text(d.name, color = c.txt, fontSize = 13.sp, maxLines = 1)
        Spacer(Modifier.height(8.dp))
        LinearProgressIndicator(progress = { d.percent / 100f }, modifier = Modifier.fillMaxWidth().height(6.dp).clip(CardShape),
            color = c.accent, trackColor = c.card2)
        Spacer(Modifier.height(6.dp))
        val eta = d.etaSec
        Text("${"%.0f".format(d.done / 1e6)} / ${"%.0f".format(d.total / 1e6)} MB · ${"%.1f".format(d.bytesPerSec / 1e6)} MB/s · " +
            (if (eta >= 0) "남은 ${eta / 60}분 ${eta % 60}초" else "속도 측정 중") + " · 연결 ${d.conns}개",
            color = c.muted, style = NumStyle.copy(fontSize = 12.sp, fontWeight = androidx.compose.ui.text.font.FontWeight.Normal))
    }
}

/** 대시캠 MJPEG 라이브(/cgi-bin/liveMJPEG?-sensor=0|1). 후방 미리보기용. 무서명 → 서명 순으로 시도 */
@Composable
private fun MjpegView(prefs: Prefs, sensor: Int, retryKey: Int, onRetry: () -> Unit) {
    var frame by remember(sensor, retryKey) { mutableStateOf<androidx.compose.ui.graphics.ImageBitmap?>(null) }
    var status by remember(sensor, retryKey) { mutableStateOf("연결 중…") }
    LaunchedEffect(sensor, retryKey) {
        withContext(Dispatchers.IO) {
            val svc = RelayService.instance
            val http = svc?.links?.camHttp
            if (svc == null || http == null) { status = "대시캠 연결이 끊겼습니다"; return@withContext }
            val client = http.newBuilder().readTimeout(10, java.util.concurrent.TimeUnit.SECONDS).build()
            val urls = listOfNotNull("http://${prefs.camHost}/cgi-bin/liveMJPEG?-sensor=$sensor",
                svc.api.signedUrlFor("liveMJPEG", listOf("sensor" to "$sensor")))
            for (u in urls) {
                try {
                    client.newCall(okhttp3.Request.Builder().url(u).build()).execute().use { r ->
                        val ct = r.header("Content-Type") ?: ""
                        if (!r.isSuccessful || ct.contains("json") || ct.startsWith("text")) {
                            Bus.log("MJPEG(sensor=$sensor) 거부: HTTP ${r.code} $ct ${r.peekBody(160).string().take(160)}")
                            return@use
                        }
                        Bus.log("MJPEG(sensor=$sensor) 연결: HTTP ${r.code} $ct")
                        val inp = java.io.BufferedInputStream(r.body!!.byteStream(), 65536)
                        val buf = java.io.ByteArrayOutputStream(256 * 1024)
                        var prev = -1
                        var inJpeg = false
                        var lastShow = 0L
                        while (isActive) {
                            val b = inp.read()
                            if (b < 0) break
                            if (!inJpeg) {
                                if (prev == 0xFF && b == 0xD8) { inJpeg = true; buf.reset(); buf.write(0xFF); buf.write(0xD8) }
                            } else {
                                buf.write(b)
                                if (prev == 0xFF && b == 0xD9) {
                                    inJpeg = false
                                    val now = System.currentTimeMillis()
                                    if (now - lastShow >= 66) {
                                        val bytes = buf.toByteArray()
                                        android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.let { frame = it.asImageBitmap(); status = "" }
                                        lastShow = now
                                    }
                                } else if (buf.size() > 4_000_000) { inJpeg = false; buf.reset() }
                            }
                            prev = b
                        }
                    }
                } catch (e: Exception) {
                    if (isActive) Bus.log("MJPEG(sensor=$sensor) 오류: ${e.javaClass.simpleName} ${e.message?.take(100) ?: ""}")
                }
                if (frame != null || !isActive) break
            }
            if (frame == null && isActive) status = "후방 영상을 받지 못했습니다(진단 탭 로그에 대시캠 응답이 남습니다)"
        }
    }
    Box(Modifier.fillMaxWidth().aspectRatio(16f / 9f).clip(CardShape).background(Color.Black), contentAlignment = Alignment.Center) {
        frame?.let { androidx.compose.foundation.Image(it, "후방", modifier = Modifier.fillMaxSize(), contentScale = androidx.compose.ui.layout.ContentScale.Fit) }
        if (status.isNotEmpty()) Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Text(status, color = Color.White, fontSize = 13.sp, textAlign = androidx.compose.ui.text.style.TextAlign.Center, modifier = Modifier.padding(16.dp))
            if (frame == null && status != "연결 중…") TextButton(onClick = onRetry) { Text("다시 시도") }
        }
    }
}

// ---------- 대시캠 정보: GPS·ADAS·녹화 상태 (상태 API를 사람이 읽게) ----------
private val ADAS_NAMES = mapOf(
    "adas_lane_departure" to "차선 이탈 경고", "adas_limber_launch" to "앞차 출발 알림", "adas_limber_crash" to "전방 추돌 경고",
    "adas_people_crash" to "보행자 추돌 경고", "adas_on" to "ADAS 설정값", "adas_sens" to "ADAS 민감도",
    "adas_speed_limit" to "속도 제한 알림", "adas_nonmotor_vehicle" to "이륜차 감지", "adas_vehicle_type" to "차종",
)

@Composable
private fun DashInfoCard(st: UiState) {
    val c = dc
    val f = st.telemetryFull
    fun obj(k: String) = f[k]?.let { runCatching { org.json.JSONObject(it) }.getOrNull() }
    Panel("대시캠 정보") {
        if (!st.paired) { Hint("페어링하면 대시캠의 GPS·ADAS·녹화 상태가 여기에 나옵니다."); return@Panel }
        if (f.isEmpty()) { Hint("대시캠 상태를 읽는 중…"); return@Panel }
        val dvr = obj("getdvrstate")
        val on = { k: String -> dvr?.optString(k) == "1" }
        Kv("녹화", if (on("rec")) "녹화 중" else "멈춤")
        Kv("후방 카메라", if (on("backcam")) "연결됨" else "없음")
        Kv("주차 모드", if (on("parking")) "켜짐" else "꺼짐")
        Kv("차량 전원(ACC)", if (on("acc")) "켜짐" else "꺼짐(배터리·상시전원)")
        // GPS: 위성 신호 세기 배열(dB)
        val sat = obj("getsatelitestatus")
        val sig = sat?.optJSONArray("signal")?.let { a -> (0 until a.length()).mapNotNull { a.optString(it).toIntOrNull() } } ?: emptyList()
        val used = sig.count { it > 0 }
        val strong = sig.count { it >= 30 }
        val gpsOk = on("gps") || obj("getgpsstatus")?.optString("gpsattach") == "1"
        Kv("대시캠 GPS", if (!gpsOk) "수신 안 됨" else "수신 중 · 위성 ${used}개(강한 신호 ${strong}개)" + (if (sig.isNotEmpty()) " · 평균 ${sig.filter { it > 0 }.average().let { if (it.isNaN()) 0.0 else it }.toInt()}dB" else ""))
        val pg = st.phoneGps
        Kv("폰 GPS", pg?.let { "%.5f, %.5f".format(it.lat, it.lon) + (it.speedKmh?.let { s -> " · %.0f km/h".format(s) } ?: "") } ?: (st.gpsNote ?: "수신 없음"))
        obj("getsdstate")?.let { sd ->
            val tot = sd.optString("sdtotal").removeSuffix("MB").toLongOrNull()
            val usedMb = sd.optString("sdused").removeSuffix("MB").toLongOrNull()
            if (tot != null && usedMb != null && tot > 0) Kv("SD 카드", "%.0f / %.0f GB (%d%%)".format(usedMb / 1024.0, tot / 1024.0, usedMb * 100 / tot))
        }
        val adas = obj("getadasattr")
        if (adas != null && adas.length() > 0) {
            Spacer(Modifier.height(8.dp))
            Text("ADAS 설정", color = c.muted, fontSize = 12.sp, fontWeight = androidx.compose.ui.text.font.FontWeight.SemiBold)
            val keys = adas.keys().asSequence().toList().sortedBy { if (it in ADAS_NAMES) 0 else 1 }
            for (k in keys) {
                val v = adas.optString(k)
                val shown = when { k == "adas_on" -> v; v == "1" -> "켬"; v == "0" -> "끔"; else -> v }
                Kv(ADAS_NAMES[k] ?: k, shown)
            }
        }
        Spacer(Modifier.height(4.dp))
        Hint("실시간 ADAS 경고(차선 이탈 등)와 대시캠 GPS 좌표를 주는 API는 아직 확인되지 않았습니다. 위치·속도는 폰 GPS로 기록합니다(진단의 getgpsfilelist 응답으로 확인 중).")
    }
}
