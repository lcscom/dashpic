package app.withpic.dashpic

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.WifiNetworkSpecifier
import okhttp3.OkHttpClient
import java.net.Inet4Address
import java.util.concurrent.TimeUnit

/**
 * 폰이 4G 모듈을 대신하는 핵심.
 *
 * - 대시캠 Wi-Fi는 WifiNetworkSpecifier로 "로컬 전용" 네트워크로 붙는다.
 *   이 네트워크는 기본 경로가 되지 않으므로 LTE(셀룰러)가 그대로 기본 인터넷으로 남는다.
 * - 카메라와 통신하는 소켓은 cam.socketFactory로, 서버로 나가는 소켓은 cell.socketFactory로 명시 바인딩한다.
 *   (bindProcessToNetwork를 쓰면 앱 전체가 카메라 망으로 묶여 업로드가 막히므로 쓰지 않는다.)
 */
class Links(private val ctx: Context, private val prefs: Prefs) {
    private val cm = ctx.getSystemService(ConnectivityManager::class.java)

    @Volatile var cam: Network? = null; private set
    @Volatile var cell: Network? = null; private set
    @Volatile var camHttp: OkHttpClient? = null; private set
    @Volatile var cellHttp: OkHttpClient? = null; private set
    @Volatile var camLocalIp: String = "192.168.0.2"; private set

    private val base = OkHttpClient.Builder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    private var camCb: ConnectivityManager.NetworkCallback? = null
    private var cellCb: ConnectivityManager.NetworkCallback? = null

    var onChange: () -> Unit = {}

    fun start() {
        requestCamera()
        requestCellular()
    }

    fun stop() {
        camCb?.let { runCatching { cm.unregisterNetworkCallback(it) } }
        cellCb?.let { runCatching { cm.unregisterNetworkCallback(it) } }
        camCb = null; cellCb = null
        cam = null; cell = null; camHttp = null; cellHttp = null
    }

    private fun requestCamera() {
        val spec = WifiNetworkSpecifier.Builder()
            .setSsid(prefs.ssid)
            .apply { if (prefs.wifiPass.isNotEmpty()) setWpa2Passphrase(prefs.wifiPass) }
            .build()
        val req = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .setNetworkSpecifier(spec)
            .build()
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                cam = network
                camHttp = base.newBuilder().socketFactory(network.socketFactory).build()
                cm.getLinkProperties(network)?.linkAddresses
                    ?.firstOrNull { it.address is Inet4Address }?.address?.hostAddress
                    ?.let { camLocalIp = it }
                Bus.log("대시캠 Wi-Fi 연결: ${prefs.ssid} (폰 IP $camLocalIp)")
                Bus.set { it.copy(camLinked = true) }
                onChange()
            }
            override fun onLost(network: Network) {
                if (cam == network) { cam = null; camHttp = null }
                Bus.log("대시캠 Wi-Fi 끊김")
                Bus.set { it.copy(camLinked = false) }
                onChange()
            }
            override fun onUnavailable() {
                Bus.log("대시캠 Wi-Fi를 찾지 못함 (SSID·비밀번호·거리 확인). 30초 뒤 재시도")
                Bus.set { it.copy(camLinked = false) }
                android.os.Handler(ctx.mainLooper).postDelayed({ if (camCb === this) { runCatching { cm.unregisterNetworkCallback(this) }; camCb = null; requestCamera() } }, 30_000)
            }
        }
        camCb = cb
        cm.requestNetwork(req, cb, 60_000)
    }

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
