package app.withpic.dashpic

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.WifiInfo
import android.net.wifi.WifiManager
import android.net.wifi.WifiNetworkSpecifier
import android.os.Build
import android.os.Handler
import android.os.Looper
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
 */
class Links(private val ctx: Context, private val prefs: Prefs) {
    companion object {
        val SSID_RE = Regex("^70mai", RegexOption.IGNORE_CASE)
        /** 70mai 계열에서 보고된 대시캠 주소(HiSilicon·A800SE / A800SE 후방 / A800S / 1S / Novatek 기본) */
        val KNOWN_CAM_IPS = setOf("192.168.0.1", "192.168.1.1", "192.168.10.1", "192.72.1.1", "192.168.1.254")
        const val DEFAULT_PASS = "12345678"
    }

    private val cm = ctx.getSystemService(ConnectivityManager::class.java)
    private val wm = ctx.applicationContext.getSystemService(WifiManager::class.java)
    private val main = Handler(Looper.getMainLooper())

    @Volatile var cam: Network? = null; private set
    @Volatile var cell: Network? = null; private set
    @Volatile var camHttp: OkHttpClient? = null; private set
    @Volatile var cellHttp: OkHttpClient? = null; private set
    @Volatile var camLocalIp: String = "192.168.0.2"; private set
    /** 어떻게 붙었는지: "system"(폰 Wi-Fi 설정으로 이미 연결) | "app"(앱이 요청) */
    @Volatile var camVia: String = ""; private set

    private val base = OkHttpClient.Builder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    private var reqCb: ConnectivityManager.NetworkCallback? = null   // 앱이 요청한 대시캠 연결
    private var wifiWatch: ConnectivityManager.NetworkCallback? = null // 시스템 Wi-Fi 감시
    private var cellCb: ConnectivityManager.NetworkCallback? = null
    private var scanRx: BroadcastReceiver? = null
    private var requesting: String? = null
    private var triedPasses = mutableListOf<String>()
    private var running = false

    var onChange: () -> Unit = {}

    fun start() {
        running = true
        watchSystemWifi()
        requestCellular()
        startScanning()
    }

    fun stop() {
        running = false
        main.removeCallbacksAndMessages(null)
        listOf(reqCb, wifiWatch, cellCb).forEach { cb -> cb?.let { runCatching { cm.unregisterNetworkCallback(it) } } }
        scanRx?.let { runCatching { ctx.unregisterReceiver(it) } }
        reqCb = null; wifiWatch = null; cellCb = null; scanRx = null; requesting = null
        cam = null; cell = null; camHttp = null; cellHttp = null
    }

    /** 사용자가 비밀번호를 입력했을 때(기본값이 안 맞는 경우에만) */
    fun retryWithPassword(pass: String) {
        prefs.wifiPass = pass
        triedPasses.clear()
        Bus.set { it.copy(needPassword = false) }
        dropRequest()
        main.post { pickAndConnect() }
    }

    // ---------- 대시캠 망 채택 ----------

    private fun adopt(network: Network, via: String, ssid: String?) {
        val lp = cm.getLinkProperties(network)
        val host = camHostOf(lp)
        if (host != null && host != prefs.camHost) { prefs.camHost = host; Bus.log("대시캠 주소 자동 설정: $host") }
        if (ssid != null) prefs.ssid = ssid
        lp?.linkAddresses?.firstOrNull { it.address is Inet4Address }?.address?.hostAddress?.let { camLocalIp = it }
        cam = network
        camVia = via
        camHttp = base.newBuilder().socketFactory(network.socketFactory).build()
        Bus.log("대시캠 Wi-Fi 연결(${if (via == "system") "폰 Wi-Fi 설정" else "앱 자동 연결"}): ${ssid ?: prefs.ssid}, 대시캠 ${prefs.camHost}")
        Bus.set { it.copy(camLinked = true, needPassword = false, wifiStatus = "연결됨 · ${ssid ?: prefs.ssid}") }
        onChange()
    }

    private fun lost(network: Network) {
        if (cam != network) return
        cam = null; camHttp = null; camVia = ""
        Bus.log("대시캠 Wi-Fi 끊김")
        Bus.set { it.copy(camLinked = false, wifiStatus = "대시캠 검색 중") }
        onChange()
        main.postDelayed({ pickAndConnect() }, 3000)
    }

    private fun camHostOf(lp: LinkProperties?): String? {
        lp ?: return null
        if (Build.VERSION.SDK_INT >= 30) lp.dhcpServerAddress?.hostAddress?.let { if (it != "0.0.0.0") return it }
        return lp.routes.firstOrNull { it.isDefaultRoute && it.gateway is Inet4Address }?.gateway?.hostAddress
    }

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
                if (cam != null) return
                val ssid = ssidOf(caps)
                val host = camHostOf(cm.getLinkProperties(network))
                val looksCam = (ssid != null && SSID_RE.containsMatchIn(ssid)) ||
                    (host in KNOWN_CAM_IPS && !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED))
                if (looksCam) main.post { if (cam == null) adopt(network, if (requesting != null) "app" else "system", ssid) }
            }
            override fun onLost(network: Network) { main.post { lost(network) } }
        }
        wifiWatch = cb
        cm.registerNetworkCallback(req, cb)
    }

    // ---------- 스캔 → 자동 연결 ----------

    private fun startScanning() {
        val rx = object : BroadcastReceiver() {
            override fun onReceive(c: Context, i: Intent) { if (cam == null && requesting == null) pickAndConnect() }
        }
        scanRx = rx
        val filter = IntentFilter(WifiManager.SCAN_RESULTS_AVAILABLE_ACTION)
        if (Build.VERSION.SDK_INT >= 33) ctx.registerReceiver(rx, filter, Context.RECEIVER_NOT_EXPORTED) else ctx.registerReceiver(rx, filter)
        Bus.set { it.copy(wifiStatus = "대시캠 검색 중") }
        tick()
    }

    /** 10초마다: 연결 안 됐으면 스캔 결과 확인(시스템 주기 스캔 결과 재사용) + 스캔 요청(OS가 횟수 제한) */
    private fun tick() {
        if (!running) return
        if (cam == null && requesting == null) {
            @Suppress("DEPRECATION") runCatching { wm.startScan() }
            pickAndConnect()
        }
        main.postDelayed({ tick() }, 10_000)
    }

    @Suppress("MissingPermission")
    private fun pickAndConnect() {
        if (!running || cam != null || requesting != null) return
        if (!wm.isWifiEnabled) { Bus.set { it.copy(wifiStatus = "폰 Wi-Fi가 꺼져 있음 — 켜 주세요") }; return }
        val found = runCatching { wm.scanResults }.getOrDefault(emptyList())
            .mapNotNull { r ->
                @Suppress("DEPRECATION")
                val s = if (Build.VERSION.SDK_INT >= 33) r.wifiSsid?.toString()?.trim('"') else r.SSID
                s?.takeIf { SSID_RE.containsMatchIn(it) }?.let { it to r.level }
            }
            .groupBy({ it.first }, { it.second }).mapValues { it.value.max() }
            .toList().sortedByDescending { it.second }
        Bus.set { it.copy(nearby = found.map { (s, l) -> "$s ($l dBm)" }) }
        val manual = prefs.ssidManual.takeIf { it.isNotBlank() }
        val target = manual ?: found.firstOrNull()?.first
        if (target == null) { Bus.set { it.copy(wifiStatus = "주변에 70mai 대시캠 Wi-Fi 없음 — 시동·대시캠 전원 확인") }; return }
        val candidates = listOf(prefs.wifiPass, DEFAULT_PASS).filter { it.isNotEmpty() }.distinct().filter { it !in triedPasses }
        val pass = candidates.firstOrNull()
        if (pass == null) { Bus.set { it.copy(needPassword = true, wifiStatus = "$target 비밀번호가 기본값과 다름 — 입력 필요") }; return }
        request(target, pass)
    }

    private fun request(ssid: String, pass: String) {
        requesting = ssid
        Bus.set { it.copy(wifiStatus = "$ssid 연결 중") }
        Bus.log("대시캠 Wi-Fi 발견: $ssid → 자동 연결 시도")
        val spec = WifiNetworkSpecifier.Builder().setSsid(ssid).setWpa2Passphrase(pass).build()
        val req = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .setNetworkSpecifier(spec)
            .build()
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                main.post {
                    if (pass != prefs.wifiPass) prefs.wifiPass = pass
                    triedPasses.clear()
                    if (cam != network) adopt(network, "app", ssid)
                }
            }
            override fun onLost(network: Network) { main.post { lost(network) } }
            override fun onUnavailable() {
                main.post {
                    Bus.log("$ssid 연결 실패(비밀번호 또는 사용자 거부)")
                    triedPasses += pass
                    dropRequest()
                    main.postDelayed({ pickAndConnect() }, 2000)
                }
            }
        }
        reqCb = cb
        cm.requestNetwork(req, cb, 30_000)
    }

    private fun dropRequest() {
        reqCb?.let { runCatching { cm.unregisterNetworkCallback(it) } }
        reqCb = null; requesting = null
    }

    // ---------- LTE ----------

    private fun requestCellular() {
        val req = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .build()
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                cell = network
                cellHttp = base.newBuilder()
                    .socketFactory(network.socketFactory)
                    .pingInterval(15, TimeUnit.SECONDS)
                    .readTimeout(0, TimeUnit.MILLISECONDS)
                    .build()
                Bus.log("LTE 연결 확보")
                Bus.set { it.copy(cellLinked = true) }
                onChange()
            }
            override fun onLost(network: Network) {
                if (cell == network) { cell = null; cellHttp = null }
                Bus.log("LTE 끊김")
                Bus.set { it.copy(cellLinked = false) }
                onChange()
            }
        }
        cellCb = cb
        cm.requestNetwork(req, cb)
    }
}
