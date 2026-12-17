package app.withpic.dashpic

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONObject

class RelayService : Service() {

    companion object {
        fun start(ctx: Context) = ctx.startForegroundService(Intent(ctx, RelayService::class.java))
        fun stop(ctx: Context) = ctx.stopService(Intent(ctx, RelayService::class.java))
        @Volatile var instance: RelayService? = null
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private lateinit var prefs: Prefs
    lateinit var links: Links; private set
    lateinit var api: CamApi; private set
    private lateinit var gps: GpsTail
    private lateinit var clips: ClipSync
    private lateinit var tunnel: Tunnel
    private lateinit var meter: DataMeter
    @Volatile private var lastCam: Boolean? = null
    private var wake: PowerManager.WakeLock? = null
    private var locCb: LocationCallback? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        prefs = Prefs(this)
        links = Links(this, prefs)
        api = CamApi(prefs) { links.camHttp }
        gps = GpsTail(api)
        meter = DataMeter(this)
        tunnel = Tunnel(prefs, links, meter, ::onCmd)
        clips = ClipSync(this, prefs, api, links, meter) { tunnel.send(it) }
        // 대시캠 Wi-Fi 연결/해제 = 대시캠 전원 켜짐/꺼짐 → 서버가 주차 위치를 고정한다
        links.onChange = {
            val cam = links.cam != null
            if (cam != lastCam && (lastCam != null || cam)) {
                lastCam = cam
                tunnel.send(JSONObject().put("t", "cam").put("online", cam).put("ts", System.currentTimeMillis() / 1000))
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (Bus.state.value.running) return START_STICKY
        val hasLoc = checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val type = ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC or (if (hasLoc) ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION else 0)
        startForeground(1, notification(), type)
        wake = (getSystemService(POWER_SERVICE) as PowerManager)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "dashpic:relay").apply { acquire() }
        Bus.set { it.copy(running = true, paired = prefs.camToken.isNotEmpty()) }
        Bus.log("중계 시작")

        links.start()
        scope.launch { tunnel.run() }
        scope.launch { clips.downloadLoop() }
        scope.launch { clips.uploadLoop() }
        scope.launch { keepAliveLoop() }
        scope.launch { gpsLoop() }
        scope.launch { telemetryLoop() }
        scope.launch { statusLoop() }
        if (hasLoc && prefs.phoneGps) startPhoneGps()
        return START_STICKY
    }

    override fun onDestroy() {
        Bus.set { it.copy(running = false, camLinked = false, cellLinked = false, tunnel = "끊김") }
        Bus.log("중계 중지")
        locCb?.let { LocationServices.getFusedLocationProviderClient(this).removeLocationUpdates(it) }
        meter.persist()
        tunnel.stop()
        links.stop()
        scope.cancel()
        wake?.let { if (it.isHeld) it.release() }
        instance = null
        super.onDestroy()
    }

    /** 공식 앱처럼 연결 유지 신호를 보내야 카메라가 앱 연결 상태를 유지한다. */
    private suspend fun keepAliveLoop() {
        while (scope.isActive) {
            if (links.camHttp != null) runCatching { api.register(links.camLocalIp) }
            delay(5000)
        }
    }

    private suspend fun gpsLoop() {
        var lastSent = 0L
        while (scope.isActive) {
            if (links.camHttp != null) {
                val r = runCatching { gps.poll() }.getOrNull()
                if (r != null) {
                    r.finished.forEach { Bus.log("클립 완료 감지: $it"); clips.onClipFinished(it) }
                    r.last?.let { fix ->
                        Bus.set { it.copy(camGps = fix, recordingClip = gps.currentClip) }
                        if (fix.ts != lastSent) { lastSent = fix.ts; tunnel.send(gpsJson(fix)) }
                    }
                }
            }
            delay(prefs.gpsPollMs)
        }
    }

    private suspend fun telemetryLoop() {
        var n = 0
        while (scope.isActive) {
            if (links.camHttp != null) {
                val data = JSONObject()
                val short = linkedMapOf<String, String>()
                val list = CamApi.TELEMETRY + if (n % 6 == 0) CamApi.SLOW else emptyList()
                for (cgi in list) {
                    val body = runCatching { api.call(cgi) }.getOrNull() ?: continue
                    val j = CamApi.json(body)
                    if (j != null && j.optString("ResultCode") == "-4444") continue   // 이 모델에 없는 명령
                    data.put(cgi.removeSuffix(".cgi"), j ?: body.take(2000))
                    short[cgi.removeSuffix(".cgi")] = (j?.opt("Result") ?: body).toString().take(160)
                }
                if (data.length() > 0) {
                    tunnel.send(JSONObject().put("t", "telemetry").put("ts", System.currentTimeMillis() / 1000).put("data", data))
                    Bus.set { it.copy(telemetry = short) }
                }
                runCatching { clips.sweepWithList() }
                n++
            }
            delay(prefs.telemetrySec * 1000)
        }
    }

    /** 폰 상태(배터리·충전·데이터 사용량·큐)를 30초마다 보고 */
    private suspend fun statusLoop() {
        val bm = getSystemService(BATTERY_SERVICE) as android.os.BatteryManager
        while (scope.isActive) {
            meter.persist()
            val s = Bus.state.value
            tunnel.send(JSONObject().put("t", "status").put("ts", System.currentTimeMillis() / 1000)
                .put("battery", bm.getIntProperty(android.os.BatteryManager.BATTERY_PROPERTY_CAPACITY))
                .put("charging", bm.isCharging)
                .put("upBytesToday", meter.uploadToday).put("tunnelBytesToday", meter.tunnelToday)
                .put("capMb", prefs.dailyCapMb).put("capReached", clips.capReached)
                .put("downloaded", s.downloaded).put("uploaded", s.uploaded).put("queue", s.queue)
                .put("buffered", tunnel.buffered).put("camLinked", s.camLinked).put("app", BuildInfo.VERSION))
            delay(30_000)
        }
    }

    @SuppressLint("MissingPermission")
    private fun startPhoneGps() {
        val req = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, 1000).setMinUpdateIntervalMillis(1000).build()
        val cb = object : LocationCallback() {
            override fun onLocationResult(res: LocationResult) {
                val l = res.lastLocation ?: return
                val fix = GpsFix("phone", l.time / 1000, true, l.latitude, l.longitude,
                    if (l.hasSpeed()) l.speed * 3.6 else null)
                Bus.set { it.copy(phoneGps = fix) }
                tunnel.send(gpsJson(fix).put("acc", l.accuracy).put("bearing", if (l.hasBearing()) l.bearing else JSONObject.NULL)
                    .put("alt", if (l.hasAltitude()) l.altitude else JSONObject.NULL))
            }
        }
        locCb = cb
        LocationServices.getFusedLocationProviderClient(this).requestLocationUpdates(req, cb, Looper.getMainLooper())
    }

    private fun gpsJson(f: GpsFix) = JSONObject().put("t", "gps").put("src", f.src).put("ts", f.ts).put("fix", f.fix)
        .put("lat", f.lat).put("lon", f.lon).put("kmh", f.speedKmh ?: JSONObject.NULL)
        .put("clip", f.clip ?: JSONObject.NULL).put("raw", f.raw ?: JSONObject.NULL)

    /** 서버에서 온 원격 명령. 허용 목록 밖은 거부. */
    private fun onCmd(o: JSONObject): JSONObject {
        val cgi = o.optString("cgi")
        if (cgi !in CamApi.REMOTE_ALLOW) return JSONObject().put("ok", false).put("error", "허용되지 않은 명령: $cgi")
        if (links.camHttp == null) return JSONObject().put("ok", false).put("error", "대시캠 Wi-Fi 미연결")
        val p = o.optJSONObject("params")
        val params = p?.keys()?.asSequence()?.map { it to p.getString(it) }?.toList() ?: emptyList()
        val body = api.call(cgi, params)
        return JSONObject().put("ok", body != null).put("body", CamApi.json(body) ?: body ?: JSONObject.NULL)
    }

    private fun notification(): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel("relay", "대시캠 중계", NotificationManager.IMPORTANCE_LOW))
        val pi = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, "relay")
            .setContentTitle("대시픽 중계 중")
            .setContentText("대시캠 → 폰 → 서버")
            .setSmallIcon(android.R.drawable.presence_video_online)
            .setContentIntent(pi)
            .setOngoing(true)
            .build()
    }
}
