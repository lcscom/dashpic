package app.withpic.dashpic

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.MacAddress
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.ScanResult
import android.net.wifi.WifiInfo
import android.net.wifi.WifiManager
import android.net.wifi.WifiNetworkSpecifier
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.OkHttpClient
import java.net.Inet4Address
import java.util.concurrent.TimeUnit

/**
 * 폰이 4G 모듈을 대신하는 핵심: 대시캠 Wi-Fi(로컬 전용) + LTE(인터넷)를 동시에 쓴다.
 *
 * 대시캠 Wi-Fi는 입력 없이 자동으로 찾는다.
 *  1) 폰이 이미 시스템 Wi-Fi로 대시캠에 붙어 있으면(SSID가 70mai로 시작하거나 게이트웨이가 알려진 대시캠 IP) 그 연결을 그대로 쓴다.
 *  2) 아니면 주변 스캔 결과에서 70mai로 시작하는 SSID 중 신호가 가장 센 것을 골라
 *     WifiNetworkSpecifier로 붙는다. 비밀번호는 저장된 값 → 공식 기본값(12345678) 순으로 시도하고,
 *     둘 다 안 될 때만 화면에 비밀번호 입력을 요청한다.
 *  3) 대시캠 IP는 연결된 망의 DHCP 서버/게이트웨이 주소로 자동 설정한다.
 *
 * 카메라 소켓은 cam.socketFactory, 서버 소켓은 cell.socketFactory로 명시 바인딩한다.
 * (bindProcessToNetwork를 쓰면 앱 전체가 카메라 망에 묶여 업로드가 막히므로 쓰지 않는다.)
 *
 * 안정성:
 *  - 모든 망 콜백은 메인 스레드 Handler로 받는다(순서 보장, 상태 변수는 메인 스레드에서만 바꿈).
 *  - 망마다 OkHttp 연결 풀·디스패처를 따로 둔다 → 망이 끊기거나 바뀌면 그 망의 진행 중 요청을 바로 취소하고 연결을 버린다.
 *  - 앱이 요청한 연결이 끊기면 15초 동안 시스템 자동 재연결을 기다린 뒤 요청을 다시 낸다.
 *  - 실패·짧은 연결이 반복되면 지수 백오프(+지터, 최대 2분)로 재요청 → 사용자 승인 창 반복·요청 폭주 방지.
 *  - 스캔에서 BSSID를 알면 요청에 넣는다(SSID+BSSID 단일 AP 요청은 한 번 승인하면 다음부터 창 없이 붙음).
 */
class Links(private val ctx: Context, private val prefs: Prefs) {
    companion object {
        val SSID_RE = Proto.CAM_SSID_RE
        /** 70mai 계열에서 보고된 대시캠 주소(HiSilicon·A800SE / A800SE 후방 / A800S / 1S / Novatek 기본) */
        val KNOWN_CAM_IPS = setOf("192.168.0.1", "192.168.1.1", "192.168.10.1", "192.72.1.1", "192.168.1.254")
        const val DEFAULT_PASS = "12345678"
        private const val REQUEST_TIMEOUT_MS = 30_000
        private const val REGRACE_MS = 15_000L
        private const val STABLE_MS = 60_000L
    }

    private val cm = ctx.getSystemService(ConnectivityManager::class.java)
    private val wm = ctx.applicationContext.getSystemService(WifiManager::class.java)
    private val main = Handler(Looper.getMainLooper())

    @Volatile var cam: Network? = null; private set
    @Volatile var cell: Network? = null; private set
    @Volatile var camHttp: OkHttpClient? = null; private set
    /** LTE 일반 요청(업로드 등): 읽기 타임아웃 있음 */
    @Volatile var cellHttp: OkHttpClient? = null; private set
    /** LTE 서버 WebSocket 전용: 읽기 타임아웃 없음 + 20초 ping(응답 없으면 OkHttp가 연결 실패 처리) */
    @Volatile var cellWs: OkHttpClient? = null; private set
    @Volatile var camLocalIp: String = "192.168.0.2"; private set
    /** 어떻게 붙었는지: "system"(폰 Wi-Fi 설정으로 이미 연결) | "app"(앱이 요청) */
    @Volatile var camVia: String = ""; private set

    private val base = OkHttpClient.Builder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    // 아래 상태는 모두 메인 스레드에서만 읽고 쓴다.
    private var reqCb: ConnectivityManager.NetworkCallback? = null   // 앱이 요청한 대시캠 연결
    private var reqNet: Network? = null                              // 그 요청으로 붙은 망
    private var requestAt = 0L
    private var wifiWatch: ConnectivityManager.NetworkCallback? = null // 시스템 Wi-Fi 감시
    private var cellCb: ConnectivityManager.NetworkCallback? = null
    private var scanRx: BroadcastReceiver? = null
    private var requesting: String? = null
    private val triedPasses = mutableListOf<String>()
    @Volatile private var running = false
    private var connFails = 0
    private var nextTryAt = 0L
    private var camSince = 0L
    private var lastScanReq = 0L

    private val connectTask = Runnable { pickAndConnect() }
    private val tickTask = Runnable { tick() }
    /** 앱이 요청한 연결이 끊긴 뒤 자동 재연결을 기다리다가 포기 */
    private val regraceTask = Runnable {
        if (running && cam == null && reqCb != null) {
            Bus.log("대시캠 Wi-Fi 자동 재연결 안 됨 → 다시 요청")
            dropRequest()
            backoffAfterFailure()
        }
    }

    var onChange: () -> Unit = {}

    fun start() {
        if (running) return
        running = true
        // 5차 7 에뮬레이터 전 구간 테스트(디버그 빌드에서만): 실제 대시캠 Wi-Fi 대신 기본 망의 가짜 A810에 붙는다
        if (BuildConfig.DEBUG && prefs.e2eCam.isNotEmpty()) { main.post { startE2e() }; return }
        connFails = 0; nextTryAt = 0; triedPasses.clear()
        watchSystemWifi()
        requestCellular()
        startScanning()
    }

    private fun startE2e() {
        val n = cm.activeNetwork ?: run { main.postDelayed({ if (running) startE2e() }, 1000); return }
        prefs.camHost = prefs.e2eCam
        cam = n; cell = n; camVia = "e2e"
        camHttp = clientFor(n)
        cellHttp = clientFor(n) { it.readTimeout(60, TimeUnit.SECONDS) }
        cellWs = clientFor(n) { it.pingInterval(20, TimeUnit.SECONDS).readTimeout(0, TimeUnit.MILLISECONDS) }
        camSince = SystemClock.elapsedRealtime()
        Bus.log("테스트 모드: 가짜 대시캠 ${prefs.camHost}")
        Bus.set { it.copy(camLinked = true, cellLinked = true, needPassword = false, wifiStatus = "테스트 · ${prefs.camHost}") }
        runCatching { onChange() }
    }

    fun stop() {
        running = false
        main.removeCallbacksAndMessages(null)
        listOf(reqCb, wifiWatch, cellCb).forEach { cb -> cb?.let { runCatching { cm.unregisterNetworkCallback(it) } } }
        scanRx?.let { runCatching { ctx.unregisterReceiver(it) } }
        reqCb = null; reqNet = null; wifiWatch = null; cellCb = null; scanRx = null; requesting = null
        val clients = listOf(camHttp, cellHttp, cellWs)
        cam = null; cell = null; camHttp = null; cellHttp = null; cellWs = null; camVia = ""
        clients.forEach { retire(it) }
    }

    /** 블루투스로 대시캠 Wi-Fi를 켰을 때: 백오프를 풀고 몇 초 간격으로 바로 다시 찾는다(켜지는 데 수 초 걸림) */
    @Suppress("DEPRECATION")
    fun kick() = main.post {
        if (!running || cam != null) return@post
        connFails = 0; nextTryAt = 0
        if (requesting == null) { lastScanReq = SystemClock.elapsedRealtime(); runCatching { wm.startScan() } }
        main.removeCallbacks(connectTask)
        listOf(3_000L, 7_000L, 12_000L, 20_000L, 35_000L).forEach { ms ->
            main.postDelayed({ if (running && cam == null && requesting == null) { if (ms >= 12_000) runCatching { wm.startScan() }; pickAndConnect() } }, ms)
        }
    }

    /** 사용자가 비밀번호를 입력했을 때(기본값이 안 맞는 경우에만) */
    fun retryWithPassword(pass: String) {
        main.post {
            prefs.wifiPass = pass
            triedPasses.clear()
            connFails = 0; nextTryAt = 0
            Bus.set { it.copy(needPassword = false) }
            dropRequest()
            pickAndConnect()
        }
    }

    // ---------- OkHttp 클라이언트 ----------

    /** 망마다 별도 연결 풀·디스패처: 망이 끊기면 그 망의 연결만 정리하고 진행 중 요청을 바로 취소한다. */
    private fun clientFor(network: Network, tune: (OkHttpClient.Builder) -> OkHttpClient.Builder = { it }): OkHttpClient =
        tune(base.newBuilder().socketFactory(network.socketFactory).connectionPool(ConnectionPool()).dispatcher(Dispatcher())).build()

    /** 끊긴(또는 교체된) 망의 클라이언트: 진행 중 요청 취소 + 연결 풀 비우기 */
    private fun retire(c: OkHttpClient?) {
        c ?: return
        runCatching { c.dispatcher.cancelAll() }
        runCatching { c.connectionPool.evictAll() }
    }

    // ---------- 대시캠 망 채택 ----------

    private fun adopt(network: Network, via: String, ssid: String?) {
        if (!running) return
        val lp = cm.getLinkProperties(network)
        val host = camHostOf(lp)
        if (host != null && host != prefs.camHost) { prefs.camHost = host; Bus.log("대시캠 주소 자동 설정: $host") }
        if (ssid != null) prefs.ssid = ssid
        lp?.linkAddresses?.firstOrNull { it.address is Inet4Address }?.address?.hostAddress?.let { camLocalIp = it }
        val old = camHttp
        cam = network
        camVia = via
        camHttp = clientFor(network)
        retire(old)
        camSince = SystemClock.elapsedRealtime()
        main.removeCallbacks(connectTask)
        main.removeCallbacks(regraceTask)
        Bus.log("대시캠 Wi-Fi 연결(${if (via == "system") "폰 Wi-Fi 설정" else "앱 자동 연결"}): ${ssid ?: prefs.ssid}, 대시캠 ${prefs.camHost}")
        Bus.set { it.copy(camLinked = true, needPassword = false, wifiStatus = "연결됨 · ${ssid ?: prefs.ssid}") }
        runCatching { onChange() }
    }

    private fun lost(network: Network) {
        if (!running || cam != network) return
        val lived = SystemClock.elapsedRealtime() - camSince
        // 금방 끊기는 연결이 반복되면(약한 신호·플래핑) 재요청 간격을 늘린다
        connFails = if (lived > STABLE_MS) 0 else connFails + 1
        val old = camHttp
        cam = null; camHttp = null; camVia = ""
        retire(old)
        Bus.log("대시캠 Wi-Fi 끊김")
        Bus.set { it.copy(camLinked = false, wifiStatus = "대시캠 검색 중") }
        runCatching { onChange() }
        if (reqCb != null) {
            // 앱 요청은 유지: 시스템이 다시 붙이면 onAvailable이 다시 온다. 안 오면 regraceTask가 다시 요청한다.
            requestAt = SystemClock.elapsedRealtime()
            main.removeCallbacks(regraceTask)
            main.postDelayed(regraceTask, REGRACE_MS)
        } else {
            backoffAfterFailure(minMs = 3000)
        }
    }

    /** 망은 그대로인데 주소가 바뀐 경우(DHCP 갱신·AP 로밍) */
    private fun refreshLink(lp: LinkProperties) {
        lp.linkAddresses.firstOrNull { it.address is Inet4Address }?.address?.hostAddress?.let { camLocalIp = it }
        camHostOf(lp)?.let { if (it != prefs.camHost) { prefs.camHost = it; Bus.log("대시캠 주소 변경: $it") } }
    }

    private fun camHostOf(lp: LinkProperties?): String? {
        lp ?: return null
        if (Build.VERSION.SDK_INT >= 30) lp.dhcpServerAddress?.hostAddress?.let { if (it != "0.0.0.0") return it }
        return lp.routes.firstOrNull { it.isDefaultRoute && it.gateway is Inet4Address }?.gateway?.hostAddress
    }

    /** 대시캠 Wi-Fi 대역·링크 속도(받기 속도의 상한을 좌우). 예: "5GHz · 수신 433Mbps" */
    @Suppress("DEPRECATION")
    fun camWifiInfo(): String? = runCatching {
        val n = cam ?: return@runCatching null
        val info = (if (Build.VERSION.SDK_INT >= 31) cm.getNetworkCapabilities(n)?.transportInfo as? WifiInfo else wm.connectionInfo) ?: return@runCatching null
        val band = when { info.frequency >= 5900 -> "6GHz"; info.frequency >= 4900 -> "5GHz"; info.frequency > 0 -> "2.4GHz"; else -> "?" }
        val rx = if (Build.VERSION.SDK_INT >= 29) info.rxLinkSpeedMbps else info.linkSpeed
        "$band(${info.frequency}MHz) · 수신 ${rx}Mbps · 신호 ${info.rssi}dBm"
    }.getOrNull()

    @Suppress("DEPRECATION")
    private fun ssidOf(caps: NetworkCapabilities?): String? {
        val info = if (Build.VERSION.SDK_INT >= 31) caps?.transportInfo as? WifiInfo else wm.connectionInfo
        return info?.ssid?.trim('"')?.takeIf { it.isNotEmpty() && it != WifiManager.UNKNOWN_SSID.trim('"') }
    }

    /** 폰이 시스템 Wi-Fi로 대시캠에 이미 붙어 있으면 그대로 쓴다(비밀번호를 폰이 기억하고 자동 연결). */
    private fun watchSystemWifi() {
        val req = NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).build()
        val cb = object : ConnectivityManager.NetworkCallback(
            if (Build.VERSION.SDK_INT >= 31) FLAG_INCLUDE_LOCATION_INFO else 0
        ) {
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                if (!running) return
                val ssid = ssidOf(caps)
                val validated = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
                if (cam == network) {
                    // SSID 없이 IP로만 대시캠이라 여겼던 망이 인터넷 검증됨 → 집·회사 공유기였다
                    if (camVia == "system" && validated && !Proto.isCamSsid(ssid, prefs.ssidManual)) {
                        Bus.log("인터넷이 되는 Wi-Fi라 대시캠이 아님 → 해제")
                        lost(network)
                    }
                    return
                }
                if (cam != null) return
                val host = camHostOf(cm.getLinkProperties(network))
                if (Proto.looksLikeCam(ssid, prefs.ssidManual, prefs.ssid, host, validated, KNOWN_CAM_IPS))
                    adopt(network, if (network == reqNet || requesting != null) "app" else "system", ssid)
            }
            override fun onLinkPropertiesChanged(network: Network, lp: LinkProperties) {
                if (running && network == cam) refreshLink(lp)
            }
            override fun onLost(network: Network) { lost(network) }
        }
        wifiWatch = cb
        runCatching { cm.registerNetworkCallback(req, cb, main) }
            .onFailure { wifiWatch = null; Bus.log("시스템 Wi-Fi 감시 등록 실패: ${it.message}") }
    }

    // ---------- 스캔 → 자동 연결 ----------

    private fun startScanning() {
        val rx = object : BroadcastReceiver() {
            override fun onReceive(c: Context, i: Intent) { if (running && cam == null && requesting == null) pickAndConnect() }
        }
        scanRx = rx
        val filter = IntentFilter(WifiManager.SCAN_RESULTS_AVAILABLE_ACTION)
        if (Build.VERSION.SDK_INT >= 33) ctx.registerReceiver(rx, filter, Context.RECEIVER_NOT_EXPORTED) else ctx.registerReceiver(rx, filter)
        Bus.set { it.copy(wifiStatus = "대시캠 검색 중") }
        tick()
    }

    /**
     * 10초마다: 연결 안 됐으면 스캔 결과 확인(시스템 주기 스캔 결과 재사용) + 스캔 요청은 30초에 한 번
     * (포그라운드 앱도 2분에 4번으로 제한되므로 그 이상 요청해도 무시됨).
     * 요청이 비정상적으로 오래 걸리면(콜백 누락) 정리하고 다시 시도한다.
     */
    private fun tick() {
        if (!running) return
        main.removeCallbacks(tickTask)
        val now = SystemClock.elapsedRealtime()
        if (cam == null && requesting != null && reqNet == null && now - requestAt > REQUEST_TIMEOUT_MS + 30_000) {
            Bus.log("대시캠 Wi-Fi 요청 응답 없음 → 다시 시도")
            dropRequest()
            connFails++
            backoffAfterFailure()
        }
        if (cam == null && requesting == null) {
            if (now - lastScanReq >= 30_000) { lastScanReq = now; @Suppress("DEPRECATION") runCatching { wm.startScan() } }
            pickAndConnect()
        }
        main.postDelayed(tickTask, 10_000)
    }

    /** 실패 후 다음 시도 시각을 백오프로 정하고 그때 다시 고른다 */
    private fun backoffAfterFailure(minMs: Long = 0) {
        val ms = maxOf(minMs, Proto.backoffMs(connFails, 2_000, 120_000, Math.random()))
        nextTryAt = SystemClock.elapsedRealtime() + ms
        main.removeCallbacks(connectTask)
        main.postDelayed(connectTask, ms)
    }

    @Suppress("DEPRECATION")
    private fun scanSsid(r: ScanResult): String? =
        if (Build.VERSION.SDK_INT >= 33) r.wifiSsid?.toString()?.trim('"') else r.SSID

    private data class Seen(val ssid: String, val level: Int, val bssid: String?)

    @Suppress("MissingPermission")
    private fun pickAndConnect() {
        if (!running || cam != null || requesting != null) return
        if (SystemClock.elapsedRealtime() < nextTryAt) return
        if (!wm.isWifiEnabled) { Bus.set { it.copy(wifiStatus = "폰 Wi-Fi가 꺼져 있음 — 켜 주세요") }; return }
        val found = runCatching { wm.scanResults }.getOrNull().orEmpty()
            .mapNotNull { r -> scanSsid(r)?.takeIf { SSID_RE.containsMatchIn(it) }?.let { Seen(it, r.level, r.BSSID) } }
            .groupBy { it.ssid }.values.mapNotNull { l -> l.maxByOrNull { it.level } }
            .sortedByDescending { it.level }
        Bus.set { it.copy(nearby = found.map { s -> "${s.ssid} (${s.level} dBm)" }) }
        val manual = prefs.ssidManual.takeIf { it.isNotBlank() }
        if (found.isEmpty() && manual == null && triedPasses.isNotEmpty()) {
            // 대시캠이 꺼졌다(주차 후) → 다음 주행 때 저장된 비밀번호·기본값부터 다시 시도
            triedPasses.clear()
            Bus.set { it.copy(needPassword = false) }
        }
        val target = manual ?: found.firstOrNull()?.ssid
        if (target == null) { Bus.set { it.copy(wifiStatus = "주변에 70mai 대시캠 Wi-Fi 없음 — 시동·대시캠 전원 확인") }; return }
        val candidates = listOf(prefs.wifiPass, DEFAULT_PASS).filter { it.isNotEmpty() }.distinct().filter { it !in triedPasses }
        val pass = candidates.firstOrNull()
        if (pass == null) { Bus.set { it.copy(needPassword = true, wifiStatus = "$target 비밀번호가 기본값과 다름 — 입력 필요") }; return }
        request(target, pass, found.firstOrNull { it.ssid == target }?.bssid)
    }

    private fun request(ssid: String, pass: String, bssid: String?) {
        requesting = ssid
        requestAt = SystemClock.elapsedRealtime()
        Bus.set { it.copy(wifiStatus = "$ssid 연결 중") }
        Bus.log("대시캠 Wi-Fi 발견: $ssid → 자동 연결 시도")
        val sb = WifiNetworkSpecifier.Builder().setSsid(ssid).setWpa2Passphrase(pass)
        bssid?.let { b -> runCatching { MacAddress.fromString(b) }.getOrNull()?.let { sb.setBssid(it) } }
        val req = runCatching {
            NetworkRequest.Builder()
                .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .setNetworkSpecifier(sb.build())
                .build()
        }.getOrElse {
            Bus.log("대시캠 Wi-Fi 요청을 만들 수 없음: ${it.message}")
            requesting = null; triedPasses += pass; connFails++; backoffAfterFailure()
            return
        }
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                if (!running || reqCb !== this) return
                reqNet = network
                if (pass != prefs.wifiPass) prefs.wifiPass = pass
                triedPasses.clear()
                main.removeCallbacks(regraceTask)
                if (cam != network) adopt(network, "app", ssid)
            }
            override fun onLinkPropertiesChanged(network: Network, lp: LinkProperties) {
                if (running && network == cam) refreshLink(lp)
            }
            override fun onLost(network: Network) {
                if (reqCb !== this) return
                if (network == reqNet) reqNet = null
                lost(network)
            }
            override fun onUnavailable() {
                if (!running || reqCb !== this) return
                Bus.log("$ssid 연결 실패(비밀번호·사용자 거부·시간 초과)")
                triedPasses += pass
                dropRequest()
                connFails++
                backoffAfterFailure()
            }
        }
        reqCb = cb
        runCatching { cm.requestNetwork(req, cb, main, REQUEST_TIMEOUT_MS) }.onFailure {
            // 앱당 요청 수 한도 초과(TooManyRequestsException) 등
            Bus.log("대시캠 Wi-Fi 요청 실패: ${it.message}")
            reqCb = null; requesting = null
            runCatching { cm.unregisterNetworkCallback(cb) }
            connFails++
            backoffAfterFailure()
        }
    }

    private fun dropRequest() {
        main.removeCallbacks(regraceTask)
        val cb = reqCb
        reqCb = null; reqNet = null; requesting = null
        cb?.let { runCatching { cm.unregisterNetworkCallback(it) } }
    }

    // ---------- LTE ----------

    private fun requestCellular() {
        val req = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .build()
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                if (!running || cell == network) return
                // 새 LTE 망(핸드오버·APN 재연결) → 옛 망의 요청·연결은 버리고 새 망으로
                val oldHttp = cellHttp; val oldWs = cellWs
                cell = network
                cellHttp = clientFor(network) { it.readTimeout(60, TimeUnit.SECONDS) }
                cellWs = clientFor(network) { it.pingInterval(20, TimeUnit.SECONDS).readTimeout(0, TimeUnit.MILLISECONDS) }
                retire(oldHttp); retire(oldWs)
                Bus.log("LTE 연결 확보")
                Bus.set { it.copy(cellLinked = true) }
                runCatching { onChange() }
            }
            override fun onLost(network: Network) {
                if (!running || cell != network) return   // 이미 새 망으로 바뀐 뒤 옛 망의 onLost는 무시
                val oldHttp = cellHttp; val oldWs = cellWs
                cell = null; cellHttp = null; cellWs = null
                retire(oldHttp); retire(oldWs)
                Bus.log("LTE 끊김")
                Bus.set { it.copy(cellLinked = false) }
                runCatching { onChange() }
            }
        }
        cellCb = cb
        runCatching { cm.requestNetwork(req, cb, main) }
            .onFailure { cellCb = null; Bus.log("LTE 요청 실패: ${it.message}") }
    }
}
