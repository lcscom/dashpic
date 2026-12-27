package app.withpic.dashpic

import android.content.Context
import android.content.SharedPreferences
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update

/** 앱 설정. 화면에서 바꾸고 서비스가 읽는다. */
class Prefs(ctx: Context) {
    private val sp: SharedPreferences = ctx.getSharedPreferences("dashpic", Context.MODE_PRIVATE)

    /** 마지막으로 연결된 대시캠 SSID(자동 기록). */
    var ssid by str("ssid", "")
    /** 고급: 특정 SSID로 고정하고 싶을 때만. 비어 있으면 주변 70mai* 중 신호가 가장 센 것을 자동 선택 */
    var ssidManual by str("ssidManual", "")
    /** 비어 있으면 공식 기본값(12345678)부터 시도 */
    var wifiPass by str("wifiPass", "")
    var camHost by str("camHost", "192.168.0.1")
    var serverUrl by str("serverUrl", "https://dashpic.withpic.app")
    var agentToken by str("agentToken", "")

    /** BindByBanya 페어링 결과. 비어 있으면 서명 API는 건너뛰고 무인증 HTTP 경로만 쓴다. */
    var camToken by str("camToken", "")
    var camUserId by str("camUserId", "")

    /** 업로드 정책: events = 이벤트·주차 클립만, all = 전체, none = 폰 저장만 */
    var uploadPolicy by str("uploadPolicy", "events")
    var uploadRearOnNormal by bool("uploadRearOnNormal", false)
    var downloadNormal by bool("downloadNormal", false)
    // 최신 우선 연속 동기화: 대시캠에 붙으면 최신 주행 영상부터 계속 받아 서버로(일반은 720p 경량본, 원본은 서버가 요청할 때)
    var syncLatest by bool("syncLatest", true)
    var syncRear by bool("syncRear", true)
    var syncFront by bool("syncFront", true)             // 서버 라이브 녹화가 전방을 맡으면 끄고 후방만 경량본으로 올림               // 연속 동기화에 후방도 함께(전방·후방 같은 분끼리 이어서)
    var syncOriginal by bool("syncOriginal", false)      // 일반 주행도 원본까지 올림(LTE 데이터 많이 씀)
    var syncBacklogHours by long("syncBacklogHours", 3)  // 붙었을 때 이만큼 지난 주행까지 거슬러 받음   // A810 주행 클립은 1분 260MB(4K HEVC), 2.4GHz Wi-Fi로는 받는 속도(약 3MB/s)가 녹화를 못 따라감 → 기본은 앨범에서 골라 받기

    var camClockOff by long("camClockOff", 0L)        // 대시캠이 답하는 시각의 기준 차이(ms). 배운 값
    var gpsPollMs by long("gpsPollMs", 1000L)
    var telemetrySec by long("telemetrySec", 10L)
    var phoneGps by bool("phoneGps", true)
    /** 앨범에서 받을 때 같은 시각의 후방도 함께 받기 */
    var fetchRearToo by bool("fetchRearToo", true)
    var maxLocalGb by long("maxLocalGb", 20L)
    /** 하루 LTE 업로드 한도(MB). 넘으면 일반 주행 클립은 폰에만 두고, 충격·주차 클립은 계속 올린다. 0 = 무제한 */
    var dailyCapMb by long("dailyCapMb", 2000L)
    /** 서버(관리 UI)에서 동작 설정을 받은 적이 있으면 true → 앱 설정 화면은 읽기 전용 */
    var managed by bool("managed", false)
    /** 권한 요청 창을 한 번이라도 띄웠는지(이후엔 시스템이 막으면 설정 화면으로 안내) */
    var permAsked by bool("permAsked", false)
    /** 앱을 열면 중계를 자동으로 시작 */
    var autoStart by bool("autoStart", true)

    /** 라이브 RTSP 경로(카메라 기준). 진단 화면의 탐색 결과로 덮어쓴다. */
    var livePath by str("livePath", "/livestream/12")
    /** 진단에서 찾은 후방 라이브 경로(없으면 "") */
    var livePathRear by str("livePathRear", "")
    /** 후방 폴더 이름(Rear / Back). 자동 탐지 후 저장. */
    var rearFolder by str("rearFolder", "")

    // ---------- 기능(서버 관리 UI → 폰 동작 → 기능에서 바꿈, 서버가 없으면 앱에서) ----------
    /** 6 대시캠 시계를 폰 시각에 자동 맞춤(5초 넘게 어긋나면) */
    var fAutoTime by bool("fAutoTime", true)
    /** 5 속도로 ADAS 프로필 자동 전환(고속도로/시내) */
    var fAdasAuto by bool("fAdasAuto", false)
    var fAdasHighKmh by long("fAdasHighKmh", 80L)
    var fAdasCityKmh by long("fAdasCityKmh", 50L)
    /** 자동 전환 전 원래 ADAS 값(k=v,k=v). 끄거나 '원래대로'를 누르면 되돌린다 */
    var fAdasOrig by str("fAdasOrig", "")
    /** 11 대시캠 보행자 추돌 경고: "" 그대로 / on / off */
    var fPeopleAdas by str("fPeopleAdas", "")
    /** 9 조용한 모드(정차 중에만): 시간대(시작~끝 시, 같으면 시간 조건 없음) + 지오펜스 안 */
    var fQuiet by bool("fQuiet", false)
    var fQuietStart by long("fQuietStart", 23L)
    var fQuietEnd by long("fQuietEnd", 6L)
    /** 서버 지오펜스(lat,lon,반경m;…) */
    var fQuietZones by str("fQuietZones", "")
    /** 조용한 모드로 음소거를 걸어 둔 상태(앱이 재시작돼도 풀어 주려고 저장) */
    var fQuietApplied by bool("fQuietApplied", false)
    /** 4 주차 감시 매니저: 정차 3분이면 주차 감시 켜기(+감도·차단 전압, 빈 값이면 그대로) */
    var fParkGuard by bool("fParkGuard", false)
    var fParkSens by str("fParkSens", "")
    var fParkVoltage by str("fParkVoltage", "")
    /** 8 TPMS 경보 기준(kPa, ℃) */
    var fTpmsLow by long("fTpmsLow", 180L)
    var fTpmsHigh by long("fTpmsHigh", 300L)
    var fTpmsTemp by long("fTpmsTemp", 75L)
    /** 11 사람 감지: 충격·주차 클립에서 사람 찾기 */
    var fPersonClips by bool("fPersonClips", true)
    /** 11 주차 중 N초마다 스냅샷을 찍어 사람 감지(0 = 끔). 상시 전원이 있어야 의미 있음 */
    var fPersonSnapSec by long("fPersonSnapSec", 0L)
    /** 사람으로 볼 최소 확신도(%) */
    var fPersonScore by long("fPersonScore", 50L)
    // ---------- 2차 ----------
    var fRecHealth by bool("fRecHealth", true)
    var fApproachVehicles by bool("fApproachVehicles", true)
    var fParkMaxHours by long("fParkMaxHours", 24L)
    var fLowVolt by str("fLowVolt", "")
    var fCamGps by bool("fCamGps", true)
    var fCfgWatch by bool("fCfgWatch", true)
    // ---------- 3차: 주차·모션 ----------
    var fParkSpot by bool("fParkSpot", true)
    var fParkCheck by bool("fParkCheck", true)
    var fParkImpactSnap by bool("fParkImpactSnap", true)
    var fMotion by bool("fMotion", false)
    var fMotionSec by long("fMotionSec", 60L)
    var fMotionPct by long("fMotionPct", 3L)
    /** all | bottom | center | left | right */
    var fMotionRoi by str("fMotionRoi", "bottom")
    var fLoiterSec by long("fLoiterSec", 60L)
    var fMotionClips by bool("fMotionClips", true)
    // ---------- 4차 ----------
    var fMediaKeys by bool("fMediaKeys", true)
    var fLiteUpload by bool("fLiteUpload", true)
    var fHomeBackup by bool("fHomeBackup", false)
    var fSos by bool("fSos", false)
    var fSosMinKmh by long("fSosMinKmh", 30L)
    var fSosStopSec by long("fSosStopSec", 120L)
    var fTimelapseAuto by bool("fTimelapseAuto", false)
    var fTlEverySec by long("fTlEverySec", 5L)
    /** 장소별 프로필(JSON 배열: name, lat, lon, r, profile) */
    var fProfiles by str("fProfiles", "[]")
    /** 집 구역(lat,lon,반경;…) — 이름에 '집'이 들어간 지오펜스 */
    var fHomeZones by str("fHomeZones", "")
    /** 적용 중인 장소 프로필 이름과 되돌릴 원래 값(k=v,…) */
    var fProfileOn by str("fProfileOn", "")
    var fProfileOrig by str("fProfileOrig", "")
    /** 집 백업을 마친 날(yyyyMMdd) */
    var fHomeDone by str("fHomeDone", "")
    /** 증거로 받아 서버에 올릴 클립 이름(쉼표) — 정책·한도와 상관없이 올린다 */
    var fEvidence by str("fEvidence", "")
    // 5차
    var camVerify by str("camVerify", "{}")          // 1 명령 검증표(JSON: "cgi|키" → 기록)
    var monthKey by str("monthKey", "")              // 2 이번 달(KST yyyy-MM)
    var monthBytes by long("monthBytes", 0)          // 2 이번 달 LTE 사용량(폰 앱이 쓴 셀룰러 바이트)
    var monthBudgetMb by long("monthBudgetMb", 0)    // 2 월 예산(MB, 0=없음) — 서버 설정이 내려줌
    var dataStage by str("dataStage", "normal")      // 2 normal | events(80%↑) | lite(100%↑)
    var watchNtfy by str("watchNtfy", "")            // 3 서버 불통 시 폰이 직접 알릴 ntfy 주소
    var watchNtfyToken by str("watchNtfyToken", "")
    var watchAfterMin by long("watchAfterMin", 10)
    var watchAlerted by long("watchAlerted", 0)      // 3 마지막 불통 알림 시각(ms)
    var carId by str("carId", "")
    var e2eCam by str("e2eCam", "")                  // 7 에뮬레이터 테스트용 가짜 대시캠 주소(디버그 빌드에서만 쓰임)                    // 8 이 폰이 맡은 차(서버가 토큰으로 정함, 표시용)

    // 블루투스로 대시캠 Wi-Fi 켜기(서버 관리 → 폰 동작에서 내려받음)
    var bleWake by bool("bleWake", true)
    var bleWakeSteps by str("bleWakeSteps", "")      // BleLogic.parse 형식(btsnoop 학습 결과)
    // 차 안 내부망 공유(서버 관리 → 외부 앱 연동): 같은 핫스팟·와이파이의 다른 앱이 폰에서 바로 RTSP 로 전방·후방
    var lanShare by bool("lanShare", false)
    var lanPort by long("lanPort", 8554L)
    var lanKey by str("lanKey", "")
    var lanFront by str("lanFront", "/livestream/12")
    var lanRear by str("lanRear", "/livestream/13")
    var bleName by str("bleName", "")                // 대시캠 블루투스 이름 규칙(정규식, 비우면 70mai/A810…)
    var bleAddr by str("bleAddr", "")                // 찾은 대시캠 블루투스 주소(자동 기록)
    var bleGatt by str("bleGatt", "")                // 마지막으로 훑은 GATT 목록(진단용)

    private fun str(k: String, d: String) = object : kotlin.properties.ReadWriteProperty<Any?, String> {
        override fun getValue(thisRef: Any?, property: kotlin.reflect.KProperty<*>) = sp.getString(k, d) ?: d
        override fun setValue(thisRef: Any?, property: kotlin.reflect.KProperty<*>, value: String) { sp.edit().putString(k, value).apply() }
    }
    private fun bool(k: String, d: Boolean) = object : kotlin.properties.ReadWriteProperty<Any?, Boolean> {
        override fun getValue(thisRef: Any?, property: kotlin.reflect.KProperty<*>) = sp.getBoolean(k, d)
        override fun setValue(thisRef: Any?, property: kotlin.reflect.KProperty<*>, value: Boolean) { sp.edit().putBoolean(k, value).apply() }
    }
    private fun long(k: String, d: Long) = object : kotlin.properties.ReadWriteProperty<Any?, Long> {
        override fun getValue(thisRef: Any?, property: kotlin.reflect.KProperty<*>) = sp.getLong(k, d)
        override fun setValue(thisRef: Any?, property: kotlin.reflect.KProperty<*>, value: Long) { sp.edit().putLong(k, value).apply() }
    }
}

data class GpsFix(
    val src: String,          // "cam" | "phone"
    val ts: Long,             // epoch sec
    val fix: Boolean,
    val lat: Double,
    val lon: Double,
    val speedKmh: Double?,
    val clip: String? = null, // 카메라 GPS 로그가 가리키는 현재 녹화 클립
    val raw: String? = null,
)

data class UiState(
    val running: Boolean = false,
    val camLinked: Boolean = false,
    val cellLinked: Boolean = false,
    val tunnel: String = "끊김",
    val paired: Boolean = false,
    val camGps: GpsFix? = null,
    val phoneGps: GpsFix? = null,
    /** 폰 GPS 상태와 안 될 때의 이유 */
    val gpsState: GpsLogic.State? = null,
    val gpsNote: String? = null,
    val recordingClip: String? = null,
    val downloaded: Int = 0,
    /** 원본으로 올린 수 */
    val uploaded: Int = 0,
    /** 720p 경량본으로 올린 수(서버가 라이브로 녹화하지 않는 쪽 화면) */
    val liteUp: Int = 0,
    val queue: Int = 0,
    /** 경량본을 만들거나 올리려고 기다리는 수 */
    val liteQueue: Int = 0,
    /** 서버가 알려 준 라이브 녹화·1초 캡처 상태(옛 서버면 null) */
    val srv: ServiceLogic.SrvRec? = null,
    val telemetry: Map<String, String> = emptyMap(),
    /** 상태 API 응답 원문(Result) — 홈의 대시캠 정보 카드가 해석 */
    val telemetryFull: Map<String, String> = emptyMap(),
    val probe: List<DiagItem> = emptyList(),
    val probing: Boolean = false,
    val wifiStatus: String = "대기",
    /** 블루투스로 대시캠 Wi-Fi 켜기 상태 */
    val ble: String = "대기",
    val nearby: List<String> = emptyList(),
    val needPassword: Boolean = false,
    /** 대시캠이 -6677(인증 필요)로 답함 → 페어링 필요 */
    val needPair: Boolean = false,
    val pairing: String? = null,
    /** 화면 하단 안내(스낵바) */
    val toast: String? = null,
    /** 서버에 새 앱 버전이 있을 때 */
    val update: AppUpdate? = null,
    val updating: String? = null,
    /** 지금 대시캠에서 받는 중인 클립(진행률 표시) */
    val dl: DlProgress? = null,
    /** 받기 대기열(파일 이름, 처리 순서대로) */
    val dlQueue: List<String> = emptyList(),
    /** 기능 10+1개의 현재 상태 */
    val feat: FeatState = FeatState(),
)

/** 기능 화면·서버 보고용 상태 */
data class FeatState(
    val parked: Boolean = false,
    val parkedSince: Long = 0,
    val parkGuard: String? = null,
    val adasProfile: String? = null,
    val quiet: Boolean = false,
    val clock: String? = null,
    val tpms: List<FeatLogic.Tire> = emptyList(),
    val tpmsWarn: String? = null,
    val sd: String? = null,
    val snap: SnapInfo? = null,
    val snapping: String? = null,
    val persons: List<SnapInfo> = emptyList(),
    val detector: String = "준비 전",
    val busy: String? = null,
    val rec: String? = null,
    val recWarn: Boolean = false,
    val volt: String? = null,
    val voltWarn: Boolean = false,
    val camGps: String? = null,
    val edog: Map<String, String> = emptyMap(),
    val edogVer: String? = null,
    val cfgBackup: String? = null,
    val motion: String? = null,
    val profile: String? = null,
    val home: String? = null,
    val sos: String? = null,
    val tl: String? = null,
    val lite: String? = null,
    val parkCheck: String? = null,
    val preserve: String? = null,
    // 5차
    val verify: String? = null,
    val data: String? = null,
)

/** 스냅샷·사람 감지 결과(폰에 저장한 JPEG) */
data class SnapInfo(val file: String, val ts: Long, val source: String, val persons: Int, val score: Int, val note: String,
                    val vehicles: Int = 0, val repeat: Boolean = false)

/** 다운로드 진행 상황. conns = 동시에 받는 연결 수 */
data class DlProgress(val name: String, val done: Long, val total: Long, val bytesPerSec: Double, val conns: Int) {
    val percent: Int get() = if (total > 0) (done * 100 / total).toInt().coerceIn(0, 100) else 0
    val etaSec: Long get() = if (bytesPerSec > 1) ((total - done) / bytesPerSec).toLong() else -1
}

/** [reinstall]: 서명 키가 지금 앱과 달라 덮어 설치할 수 없음(한 번 지우고 다시 설치) */
data class AppUpdate(val versionName: String, val versionCode: Int, val url: String, val size: Long, val reinstall: Boolean = false)

object BuildInfo { val VERSION: String = BuildConfig.VERSION_NAME; val CODE: Int = BuildConfig.VERSION_CODE }

/**
 * 데이터 사용량(셀룰러): 하루(KST 자정 초기화)와 이번 달(KST 1일 초기화).
 * 앱이 LTE로 보낸·받은 바이트(업로드·터널)를 메모리에서 세고 30초마다 저장해 재시작에도 이어진다. 여러 스레드에서 호출된다.
 */
class DataMeter(private val ctx: Context) {
    private val sp = ctx.getSharedPreferences("dashpic_meter", Context.MODE_PRIVATE)
    @Volatile private var day = sp.getString("day", "") ?: ""
    @Volatile private var month = sp.getString("month", "") ?: ""
    private val up = java.util.concurrent.atomic.AtomicLong(sp.getLong("up", 0))
    private val tun = java.util.concurrent.atomic.AtomicLong(sp.getLong("tun", 0))
    private val mUp = java.util.concurrent.atomic.AtomicLong(sp.getLong("mUp", 0))
    private val mTun = java.util.concurrent.atomic.AtomicLong(sp.getLong("mTun", 0))

    private fun roll() {
        val now = System.currentTimeMillis()
        val today = ServiceLogic.kstDay(now)
        if (today != day) synchronized(this) { if (today != day) { day = today; up.set(0); tun.set(0) } }
        val m = ServiceLogic.kstMonth(now)
        if (m != month) synchronized(this) { if (m != month) { month = m; mUp.set(0); mTun.set(0) } }
    }
    fun addUpload(n: Long) { roll(); up.addAndGet(n); mUp.addAndGet(n) }
    fun addTunnel(n: Long) { roll(); tun.addAndGet(n); mTun.addAndGet(n) }
    val uploadToday: Long get() { roll(); return up.get() }
    val tunnelToday: Long get() { roll(); return tun.get() }
    val uploadMonth: Long get() { roll(); return mUp.get() }
    val tunnelMonth: Long get() { roll(); return mTun.get() }
    /** 이번 달 앱 셀룰러 사용량: 직접 센 값과 OS 집계(NetworkStats, 자기 앱만) 중 큰 값 */
    val monthTotal: Long get() = maxOf(uploadMonth + tunnelMonth, osMonth)
    @Volatile var osMonth: Long = 0; private set
    private var osAt = 0L
    /** OS 집계(2시간 단위 버킷이라 늦게 반영) — 10분마다 */
    fun refreshOs() {
        val now = System.currentTimeMillis()
        if (now - osAt < 600_000) return
        osAt = now
        osMonth = runCatching {
            val nsm = ctx.getSystemService(android.app.usage.NetworkStatsManager::class.java)
            val start = ServiceLogic.kstMonthStartMs(now)
            val st = nsm.queryDetailsForUid(android.net.ConnectivityManager.TYPE_MOBILE, null, start, now, android.os.Process.myUid())
            val b = android.app.usage.NetworkStats.Bucket()
            var sum = 0L
            while (st.hasNextBucket()) { st.getNextBucket(b); sum += b.rxBytes + b.txBytes }
            st.close(); sum
        }.getOrDefault(osMonth)
    }
    fun persist() { roll(); synchronized(this) { sp.edit().putString("day", day).putLong("up", up.get()).putLong("tun", tun.get())
        .putString("month", month).putLong("mUp", mUp.get()).putLong("mTun", mTun.get()).apply() } }
}

/** 서비스 ↔ 화면 공유 상태 */
object Bus {
    val state = MutableStateFlow(UiState())
    val logs = MutableStateFlow<List<String>>(emptyList())
    // SimpleDateFormat은 스레드 안전하지 않다(여러 루프·OkHttp 스레드가 동시에 로그를 남김) → java.time 사용
    private val fmt = java.time.format.DateTimeFormatter.ofPattern("HH:mm:ss")

    /** 서버로 보낼 로그 대기열(관리 UI의 '폰 로그'). 서비스가 5초마다 비운다. */
    val outbox = java.util.concurrent.ConcurrentLinkedQueue<String>()

    fun log(msg: String) {
        val line = "${java.time.LocalTime.now().format(fmt)} $msg"
        runCatching { android.util.Log.i("DashPic", msg) }
        logs.update { (listOf(line) + it).take(300) }
        outbox.add(line)
        while (outbox.size > 1000) outbox.poll()
    }

    fun set(f: (UiState) -> UiState) = state.update(f)
}
