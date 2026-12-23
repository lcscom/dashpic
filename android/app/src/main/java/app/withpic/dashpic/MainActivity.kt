package app.withpic.dashpic

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Build
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Star
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch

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

        lifecycleScope.launch { Updater.check(this@MainActivity, prefs) }
        setContent {
            DashTheme { App(prefs) }
        }
    }

    /**
     * 앱이 화면에 올 때마다 서비스를 다시 부른다. 재부팅·업데이트 뒤 백그라운드에서 켜진 서비스는 위치가 막힌 채 돌고 있어서,
     * 화면에 있을 때 다시 불러야 폰 GPS가 켜진다(예전엔 이미 실행 중이면 부르지 않아 'GPS 없음'으로 남았음).
     */
    override fun onResume() {
        super.onResume()
        if (Bus.state.value.running) RelayService.start(this)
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
internal fun requiredPerms(): List<String> = buildList {
    add(Manifest.permission.ACCESS_FINE_LOCATION)
    if (Build.VERSION.SDK_INT >= 33) { add(Manifest.permission.NEARBY_WIFI_DEVICES); add(Manifest.permission.POST_NOTIFICATIONS) }
    if (Build.VERSION.SDK_INT >= 31) { add(Manifest.permission.BLUETOOTH_SCAN); add(Manifest.permission.BLUETOOTH_CONNECT) }   // 블루투스로 대시캠 Wi-Fi 켜기
}

/** Android 12+는 정밀 위치만 단독으로 요청하면 요청 자체를 무시한다 → 대략 위치를 함께 요청 */
internal fun withCoarse(p: List<String>): Array<String> =
    (if (Manifest.permission.ACCESS_FINE_LOCATION in p) p + Manifest.permission.ACCESS_COARSE_LOCATION else p).distinct().toTypedArray()

fun restartRelay(ctx: Context) {
    if (!Bus.state.value.running) { RelayService.start(ctx); return }
    RelayService.stop(ctx)
    Handler(Looper.getMainLooper()).postDelayed({ RelayService.start(ctx) }, 900)
}


// =====================================================================
private data class TabItem(val label: String, val icon: ImageVector)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun App(prefs: Prefs) {
    val st by Bus.state.collectAsState()
    var tab by rememberSaveable { mutableIntStateOf(0) }
    val snack = remember { SnackbarHostState() }
    val ctx = LocalContext.current
    val c = dc
    LaunchedEffect(st.toast) { st.toast?.let { snack.showSnackbar(it); Bus.set { s -> s.copy(toast = null) } } }
    // 다른 탭에서 뒤로 가기 → 홈(예측형 뒤로 가기와도 맞물림). 홈에서는 시스템 기본 동작
    BackHandler(enabled = tab != 0) { tab = 0 }

    val tabs = listOf(TabItem("홈", Icons.Filled.Home), TabItem("클립", IcFilm), TabItem("기능", Icons.Filled.Star), TabItem("설정", Icons.Filled.Settings), TabItem("진단", Icons.Filled.Build))
    val needsAttention = (st.needPair || st.needPassword) && !st.paired
    Scaffold(
        containerColor = c.bg,
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(containerColor = c.bg, scrolledContainerColor = c.bg, titleContentColor = c.txt),
                title = {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("대시픽", fontWeight = FontWeight.Bold, fontSize = 22.sp)
                        Spacer(Modifier.width(8.dp))
                        Text("v${BuildInfo.VERSION}", color = c.muted, fontSize = 12.sp)
                    }
                },
                actions = {
                    val pill by animateColorAsState(if (st.running) c.ok else c.muted, label = "pill")
                    Row(Modifier.clip(RoundedCornerShape(50)).background(pill.copy(alpha = .14f)).padding(horizontal = 10.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically) {
                        Dot(pill, 8)
                        Spacer(Modifier.width(6.dp))
                        Text(if (st.running) "중계 켜짐" else "중계 꺼짐", color = pill, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                    }
                    Spacer(Modifier.width(8.dp))
                    Switch(checked = st.running, onCheckedChange = { if (it) RelayService.start(ctx) else RelayService.stop(ctx) },
                        modifier = Modifier.semantics { contentDescription = "중계 켜기/끄기" })
                    Spacer(Modifier.width(12.dp))
                },
            )
        },
        bottomBar = {
            NavigationBar(containerColor = c.card, tonalElevation = 0.dp) {
                tabs.forEachIndexed { i, t ->
                    NavigationBarItem(
                        selected = tab == i, onClick = { tab = i },
                        icon = { BadgedBox(badge = { if (i == 4 && needsAttention) Badge(containerColor = c.warn) }) { Icon(t.icon, null) } },
                        label = { Text(t.label) },
                        colors = NavigationBarItemDefaults.colors(selectedIconColor = c.accent, selectedTextColor = c.accent,
                            unselectedIconColor = c.muted, unselectedTextColor = c.muted, indicatorColor = c.accent.copy(alpha = .16f)),
                    )
                }
            }
        },
        snackbarHost = { SnackbarHost(snack) },
    ) { pad ->
        AnimatedContent(targetState = tab, transitionSpec = { fadeIn() togetherWith fadeOut() }, label = "tab",
            modifier = Modifier.fillMaxSize()) { t ->
            Box(Modifier.fillMaxSize()) {
                when (t) {
                    0 -> HomeScreen(st, prefs, pad) { tab = it }
                    1 -> ClipsScreen(st, prefs, pad)
                    2 -> FeaturesScreen(st, prefs, pad)
                    // QR 딥링크로 서버 값이 바뀌면 입력 상태를 새 값으로 다시 채운다
                    3 -> key(prefs.serverUrl, prefs.agentToken) { SettingsScreen(prefs, pad) }
                    else -> DiagScreen(st, prefs, pad)
                }
            }
        }
    }
}
