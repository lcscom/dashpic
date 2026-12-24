package app.withpic.dashpic

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Base64
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter

/**
 * 대시캠 API를 조합한 기능 10+1개.
 *  1 충격 즉시 확보(ClipSync가 받고·올림 + 여기서 사람 감지·즉시 알림)   2 원격 스냅샷(photo)
 *  3 전·후방 원격 라이브 전환(setwifistream)   4 주차 감시 매니저   5 ADAS 속도별 프로필   6 시계 자동 맞춤
 *  7 SD 카드 관리(삭제·포맷은 폰 화면에서 사람이 누를 때만)   8 TPMS 경보   9 조용한 모드   10 주행 리포트(서버)
 *  11 사람 감지(대시캠 보행자 경고 + 폰에서 영상·사진 분석)
 * 대시캠 설정을 바꾸는 명령은 모두 정차 중이거나 사람이 직접 누를 때만 보낸다(주행 중 경고음 등을 끄지 않게).
 */
/** 원본(4K) 사진을 서버에 올리는 직접 촬영: 앱 '지금 찍기'·웹 원격·미디어 버튼 */
private val ORIG_SOURCES = setOf("폰", "원격", "버튼")

class Features(
    private val ctx: Context,
    private val prefs: Prefs,
    private val api: CamApi,
    private val links: Links,
    private val clips: () -> ClipSync,
    private val send: (JSONObject) -> Unit,
) {
    val detector = PersonDetector(ctx)
    private val snapDir = File(ctx.getExternalFilesDir("Pictures") ?: ctx.filesDir, "DashPicSnaps").apply { mkdirs() }
    private val park = FeatLogic.ParkTracker()
    private val adas = FeatLogic.AdasTracker({ prefs.fAdasHighKmh }, { prefs.fAdasCityKmh })
    private val snapLock = Mutex()
    private var appliedProfile: String? = null
    private var guardedSession = 0L
    private var lastClock = 0L
    private var lastCamLink: android.net.Network? = null
    private var lastTpmsWarn = 0L
    private var lastPeopleCheck = 0L
    private var lastAutoSnap = 0L
    private var lastFeatSent = ""
    /** 원격·화면에서 직접 켠/끈 조용한 모드(다시 움직일 때까지 자동 판단보다 우선) */
    @Volatile var manualQuiet: Boolean? = null
    private var lastEventCount = -1
    // 2차
    private val bg = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val evidence: MutableSet<String> = java.util.Collections.synchronizedSet(LinkedHashSet(prefs.fEvidence.split(',').filter { it.isNotBlank() }))
    private var lastRecCheck = 0L
    private var lastRecIndex = 0L
    private var movingSince = 0L
    private var recAlertFor = 0L
    private var lastCfgBackup = 0L
    @Volatile private var touchedAt = 0L
    private var cfgLink: android.net.Network? = null
    private var parkStopped = false
    private var lowSince = 0L
    private var lowWarned = false
    private var lastCamGps = 0L
    private val seenPeople = ArrayList<FeatLogic.Seen>()
    @Volatile private var lastHitAt = 0L
    private var lastImpactSnap = 0L
    // 4차
    private val speedHist = ArrayDeque<Pair<Long, Double>>()
    @Volatile private var sosStage = ""        // "" | wait(충격 뒤 정지 대기) | check(60초 확인) | alert(연락함)
    private var sosImpactAt = 0L
    private var sosSpeed = 0.0
    private var sosCheckAt = 0L
    private var sosLat: Double? = null
    private var sosLon: Double? = null
    private val homeSet: MutableSet<String> = java.util.concurrent.ConcurrentHashMap.newKeySet()
    @Volatile private var homeRunning = false
    @Volatile private var tlRunning = false

    private fun set(f: (FeatState) -> FeatState) = Bus.set { it.copy(feat = f(it.feat)) }
    private val camOk get() = links.camHttp != null && prefs.camToken.isNotEmpty()
    private fun ok(body: String?) = Proto.resultCode(body) == Proto.RC_OK

    /** 서버에 기능 상태·사건 보고(관리 UI 알림·상태 표시) */
    private fun event(kind: String, title: String, detail: String = "", level: String = "info", silent: Boolean = true) {
        Bus.log("[$kind] $title ${detail.take(160)}")
        send(JSONObject().put("t", "feature").put("kind", kind).put("title", title).put("detail", detail)
            .put("level", level).put("silent", silent).put("ts", System.currentTimeMillis() / 1000))
    }

    // ======================= 5차 1 명령 검증표 =======================
    /** 설정 결과: ok = 대시캠이 받아들였고 다시 읽어 다르지 않음 */
    data class SetRes(val ok: Boolean, val text: String)
    private val vrecs: MutableMap<String, FeatLogic.VRec> = java.util.concurrent.ConcurrentHashMap(loadVerify())

    private fun loadVerify(): Map<String, FeatLogic.VRec> = runCatching {
        val o = JSONObject(prefs.camVerify)
        o.keys().asSequence().mapNotNull { k ->
            val x = o.optJSONObject(k) ?: return@mapNotNull null
            val v = runCatching { FeatLogic.Verdict.valueOf(x.optString("verdict")) }.getOrNull() ?: return@mapNotNull null
            k to FeatLogic.VRec(x.optString("cgi"), x.optString("key"), x.optString("value"), v, x.optInt("ok"), x.optInt("fail"),
                x.optInt("unk"), x.optInt("streak"), x.optLong("ts"), x.optBoolean("blocked"))
        }.toMap()
    }.getOrDefault(emptyMap())

    private fun vjson(r: FeatLogic.VRec) = JSONObject().put("cgi", r.cgi).put("key", r.key).put("value", r.value).put("verdict", r.verdict.name)
        .put("ok", r.ok).put("fail", r.fail).put("unk", r.unk).put("streak", r.streak).put("ts", r.ts).put("blocked", r.blocked)

    private fun saveVerify() {
        val o = JSONObject(); val a = JSONArray()
        for ((k, r) in vrecs.toSortedMap()) { o.put(k, vjson(r)); a.put(vjson(r)) }
        prefs.camVerify = o.toString()
        send(JSONObject().put("t", "camVerify").put("items", a))
        val bad = vrecs.values.count { it.blocked }
        set { it.copy(verify = "확인 ${vrecs.values.count { r -> r.verdict == FeatLogic.Verdict.VERIFIED }} · 확인 불가 ${vrecs.values.count { r -> r.verdict == FeatLogic.Verdict.UNCONFIRMED }} · 실패 ${vrecs.values.count { r -> r.verdict == FeatLogic.Verdict.MISMATCH || r.verdict == FeatLogic.Verdict.REJECTED }}" + if (bad > 0) " · 자동 중지 $bad" else "") }
    }

    /**
     * 대시캠 설정을 바꾸고 같은 값을 다시 읽어 확인한다.
     * auto = 자동 기능(조용한 모드·ADAS·장소 프로필·주차 감시)이 보낸 것 → 연속 실패로 막힌 명령은 보내지 않는다.
     * 사람이 직접 누르거나 원격으로 보낸 것은 막혀 있어도 보낸다(그 결과로 다시 풀릴 수 있음).
     */
    private fun setv(cgi: String, key: String, v: String, auto: Boolean = true): SetRes {
        val id = "$cgi|$key"
        if (auto && vrecs[id]?.blocked == true) return SetRes(false, "자동 사용 중지됨(검증 실패 반복)")
        val r = api.call(cgi, listOf(key to v))
        val verdict = if (!ok(r)) FeatLogic.Verdict.REJECTED else {
            Thread.sleep(400)   // 대시캠이 값을 반영할 시간
            FeatLogic.readBack(key, v, FeatLogic.readBackSources(key).map { api.call(it) })
        }
        val prev = vrecs[id]
        val rec = FeatLogic.nextRec(prev, cgi, key, v, verdict, System.currentTimeMillis() / 1000)
        vrecs[id] = rec
        if (rec.blocked && prev?.blocked != true)
            event("verify", "대시캠 명령 자동 사용 중지", "$cgi $key=$v — ${FeatLogic.BLOCK_STREAK}번 연속 적용 안 됨. 기능 탭 → 명령 검증표에서 다시 시도할 수 있습니다", "warn", silent = false)
        saveVerify()
        return when (verdict) {
            FeatLogic.Verdict.VERIFIED -> SetRes(true, "OK(다시 읽어 확인)")
            FeatLogic.Verdict.UNCONFIRMED -> SetRes(true, "OK(다시 읽을 수 없음)")
            FeatLogic.Verdict.MISMATCH -> SetRes(false, "적용 안 됨(다시 읽은 값이 다름)")
            FeatLogic.Verdict.REJECTED -> SetRes(false, Proto.rcText(Proto.resultCode(r)))
        }
    }

    /** 지금 값을 같은 값으로 다시 써서 모든 설정 명령을 검증(값이 바뀌지 않아 안전). 정차 중에만 */
    fun verifyAll(): String {
        val (kmh, _, _) = motion()
        if ((kmh ?: 0.0) >= 3) return "주행 중에는 검증하지 않습니다"
        touched()
        val bodies = listOf("getAllMenu.cgi", "getparkingattr.cgi", "getadasattr.cgi", "getedogattr.cgi").map { api.call(it) }
        val t = FeatLogic.verifyTargets(bodies)
        if (t.isEmpty()) return "대시캠 설정 값을 읽지 못했습니다"
        val res = t.map { (k, cv) -> setv(cv.first, k, cv.second, auto = false) }
        val msg = "${t.size}개 검증 — 통과 ${res.count { it.ok }}, 실패 ${res.count { !it.ok }}"
        event("verify", "대시캠 명령 검증", msg)
        return msg
    }

    /** 막힌 명령 풀기(id = "cgi|키", 빈 값이면 전부) */
    fun unblock(id: String): String {
        val keys = if (id.isBlank()) vrecs.keys.toList() else listOf(id)
        var n = 0
        for (k in keys) vrecs[k]?.takeIf { it.blocked }?.let { vrecs[k] = it.copy(blocked = false, streak = 0); n++ }
        saveVerify()
        return "${n}개 다시 허용"
    }
    fun verifyRecords(): List<FeatLogic.VRec> = vrecs.values.sortedWith(compareByDescending<FeatLogic.VRec> { it.blocked }.thenBy { it.cgi })

    /** 속도(km/h)·위치: 30초 안의 폰 GPS 우선, 없으면 대시캠 GPS */
    private fun motion(): Triple<Double?, Double?, Double?> {
        val st = Bus.state.value
        val now = System.currentTimeMillis() / 1000
        val g = st.phoneGps?.takeIf { now - it.ts < 30 } ?: st.camGps?.takeIf { it.fix && now - it.ts < 30 }
        return Triple(g?.speedKmh ?: if (g != null) 0.0 else null, g?.lat, g?.lon)
    }

    // ======================= 주기 루프 =======================
    suspend fun loop() {
        set { it.copy(detector = "확인 중") }
        // 모델 준비는 무거우니 시작 직후 한 번(실패해도 루프는 계속)
        runCatching { detector.detect(Bitmap.createBitmap(32, 32, Bitmap.Config.ARGB_8888), 1f) }
        set { it.copy(detector = detector.status) }
        while (true) {
            runCatching { tick() }.onFailure { Bus.log("기능 루프 오류: ${it.javaClass.simpleName} ${it.message ?: ""}") }
            reportState()
            delay(5000)
        }
    }

    private suspend fun tick() {
        val now = System.currentTimeMillis()
        val (kmh, lat, lon) = motion()
        if (kmh != null) synchronized(speedHist) { speedHist.addLast(now to kmh); while (speedHist.size > 20) speedHist.removeFirst() }
        sosTick(now, kmh, lat, lon)
        val stoppedMs = park.feed(kmh, now)
        val parked = stoppedMs != null && stoppedMs >= 180_000
        val st = Bus.state.value.feat
        if (parked != st.parked) {
            set { it.copy(parked = parked, parkedSince = if (parked) now - stoppedMs!! else 0, parkGuard = if (parked) it.parkGuard else null) }
            if (!parked) { guardedSession = 0; lastAutoSnap = 0; prevLuma = null; motionStreak = 0; loiter.clear() }
            else if (camOk) bg.launch { runCatching { onParked() }.onFailure { Bus.log("주차 직후 확인 오류: ${it.message}") } }
        }
        if (!camOk) { lastCamLink = null; return }
        // 4차 6: 출발하면 장소 프로필 되돌리기 / 3: 집 백업
        if (!parked && prefs.fProfileOn.isNotEmpty()) restoreProfile()
        homeTick(parked, lat, lon)

        // 6 시계: 대시캠이 새로 연결될 때 + 6시간마다
        if (prefs.fAutoTime && (links.cam != lastCamLink || now - lastClock > 6 * 3600_000L)) {
            lastCamLink = links.cam; lastClock = now
            val r = syncClock(manual = false)
            set { it.copy(clock = r) }
        }

        // 4 주차 감시 매니저: 주차(정차 3분)로 바뀐 세션마다 한 번
        if (prefs.fParkGuard && parked && guardedSession == 0L) {
            guardedSession = now
            val r = applyParking()
            set { it.copy(parkGuard = r) }
            event("park", "주차 감시 설정 적용", r)
        }

        // 5 ADAS 프로필(주행 중 자동). 11 보행자 경고 고정값
        if (prefs.fAdasAuto) {
            val target = adas.feed(kmh, now)
            if (target != null && target != appliedProfile) {
                val r = applyProfile(target)
                appliedProfile = target
                set { it.copy(adasProfile = "${profileName(target)} · $r") }
                event("adas", "ADAS 프로필: ${profileName(target)}", r)
            }
        } else if (prefs.fAdasOrig.isNotEmpty() && (kmh ?: 0.0) < 3) {
            val r = restoreAdas()
            appliedProfile = null; adas.reset()
            set { it.copy(adasProfile = null) }
            event("adas", "ADAS 원래 값으로 되돌림", r)
        } else if (prefs.fPeopleAdas in setOf("on", "off") && now - lastPeopleCheck > 60_000) {
            lastPeopleCheck = now
            val cur = FeatLogic.adasSwitches(api.call("getadasattr.cgi"))
            val ch = FeatLogic.adasChanges(cur, FeatLogic.withPeople(emptyMap(), prefs.fPeopleAdas))
            if (ch.isNotEmpty()) event("person", "대시캠 보행자 경고 ${if (prefs.fPeopleAdas == "on") "켬" else "끔"}", setAdas(ch))
        }

        // 9 조용한 모드: 정차 1분 이상 + (시간대 또는 지오펜스). 움직이면 바로 풀기
        val hour = LocalDateTime.now().hour
        val zones = FeatLogic.parseZones(prefs.fQuietZones)
        if ((kmh ?: 0.0) >= 10) manualQuiet = null
        val wantQuiet = manualQuiet ?: (prefs.fQuiet && stoppedMs != null && stoppedMs >= 60_000 &&
            (FeatLogic.inHours(hour, prefs.fQuietStart.toInt(), prefs.fQuietEnd.toInt()) || FeatLogic.inZones(lat, lon, zones)))
        if (wantQuiet != prefs.fQuietApplied) {
            val r = setv("setspeakermute.cgi", "volum_mute_enable", if (wantQuiet) "1" else "0")
            if (r.ok) {
                prefs.fQuietApplied = wantQuiet
                event("quiet", if (wantQuiet) "조용한 모드 켬(대시캠 음소거)" else "조용한 모드 끔(소리 복구)")
            } else Bus.log("조용한 모드 전환 실패: ${r.text}")
        }
        set { it.copy(quiet = prefs.fQuietApplied) }

        // 1 충격 즉시 확보: 충격·주차 녹화 개수가 늘면 바로 목록을 훑어 받기 시작(텔레메트리 주기를 기다리지 않음)
        val tel = Bus.state.value.telemetryFull
        val cnt = FeatLogic.counts(tel["getfilecount"]).let { m -> listOf("1", "2", "6").sumOf { m[it] ?: 0 } }
        if (lastEventCount in 0 until cnt) {
            // 4차 4: 주행 중 큰 충격 → 안전 확인 대기
            if (!parked && prefs.fSos && sosStage.isEmpty()) {
                val vmax = synchronized(speedHist) { speedHist.filter { now - it.first <= 30_000 }.maxOfOrNull { it.second } } ?: 0.0
                if (vmax >= prefs.fSosMinKmh) { sosStage = "wait"; sosImpactAt = now; sosSpeed = vmax; set { it.copy(sos = "충격 감지(직전 ${vmax.toInt()}km/h) — 정지가 이어지면 확인") } }
            }
            event("impact", "새 충격·주차 녹화 감지", "대시캠에서 바로 받기 시작")
            runCatching { clips().sweepWithList() }
            // P4 주차 중 충격 → 순간 사진(1분에 한 번)
            if (parked && prefs.fParkImpactSnap && now - lastImpactSnap > 60_000) { lastImpactSnap = now; bg.launch { snapshot("주차 충격") } }
        }
        if (cnt > 0 || lastEventCount < 0) lastEventCount = cnt

        // 8 TPMS · 7 SD: 텔레메트리 응답을 해석
        val tires = FeatLogic.parseTpms(tel["gettpmsinfo"])
        val warn = FeatLogic.tpmsWarn(tires, prefs.fTpmsLow, prefs.fTpmsHigh, prefs.fTpmsTemp)
        if (warn != null && now - lastTpmsWarn > 30 * 60_000L) {
            lastTpmsWarn = now
            event("tpms", "타이어 이상", warn, level = "warn", silent = false)
        }
        val sd = FeatLogic.sdUsage(tel["getsdstate"])
        set { it.copy(tpms = tires, tpmsWarn = warn, sd = sd?.let { (u, t) -> "${u * 100 / t}% 사용 (${u}/${t})" } ?: tel["getsdstate"]?.take(120)) }

        // 7 단속 안내 상태
        set { it.copy(edog = FeatLogic.switches("edog_", tel["getedogattr"]),
            edogVer = tel["getEdogVersion"]?.let { v -> Regex("[0-9][0-9A-Za-z._-]{2,30}").find(v)?.value ?: v.take(30) }) }

        recHealth(now, kmh)
        battery(now, parked, stoppedMs)
        if (!parked) { parkStopped = false; lowSince = 0; lowWarned = false; synchronized(seenPeople) { seenPeople.clear() } }

        // 4 설정 백업: 대시캠이 새로 연결될 때·하루 한 번·대시픽이 설정을 바꾼 30초 뒤
        if (links.cam != cfgLink) { cfgLink = links.cam; cfgBackup("connect") }
        else if (now - lastCfgBackup > 24 * 3600_000L) cfgBackup("daily")
        else if (touchedAt > 0 && now - touchedAt > 30_000) { touchedAt = 0; cfgBackup("after-change") }

        // 9 대시캠 GPS 기록으로 궤적 보완(10분마다)
        if (prefs.fCamGps && now - lastCamGps > 10 * 60_000L) { lastCamGps = now; camGpsSync() }

        // M1~M5 모션 감지(주차 중): 모션 직후 3분은 15초마다
        if (parked && prefs.fMotion) {
            val iv = if (now - lastMotionAt < 3 * 60_000L) 15_000L else prefs.fMotionSec * 1000
            if (now - lastMotionCheck >= iv) { lastMotionCheck = now; motionCheck(now) }
        }

        // 11·5 주차 중 주기 스냅샷: 사람·가까운 차량. 감지 직후 5분은 20초마다(모션 감지를 켜면 그쪽이 대신함)
        val every = if (now - lastHitAt < 5 * 60_000L) 20_000L else prefs.fPersonSnapSec * 1000
        if (parked && !prefs.fMotion && prefs.fPersonSnapSec > 0 && now - lastAutoSnap >= every) {
            lastAutoSnap = now
            snapshot("주차 감시", personAlertOnly = true)
        }
    }

    /** 대시캠 설정을 바꾼 뒤 부른다 → 30초 뒤 '대시픽이 바꾼 것'으로 백업(변경 감지 알림에서 제외) */
    private fun touched() { touchedAt = System.currentTimeMillis() }

    // ======================= 1 녹화 건강 =======================
    private fun recHealth(now: Long, kmh: Double?) {
        if ((kmh ?: 0.0) >= 10) { if (movingSince == 0L) movingSince = now } else movingSince = 0
        if (!prefs.fRecHealth || now - lastRecCheck < 60_000) return
        lastRecCheck = now
        val fr = runCatching { clips().ends("4") }.getOrDefault(emptyList())
        val rr = runCatching { clips().ends("8") }.getOrDefault(emptyList())
        val fs = fr.mapNotNull { FeatLogic.clipEpoch(it.name) }.sorted()
        val rs = rr.mapNotNull { FeatLogic.clipEpoch(it.name) }.sorted()
        val nowSec = now / 1000
        val moving = if (movingSince == 0L) 0 else (now - movingSince) / 1000
        val newestF = fs.lastOrNull(); val newestR = rs.lastOrNull()
        val stallF = FeatLogic.recStalled(moving, newestF, nowSec)
        val stallR = !stallF && newestF != null && newestR != null && newestF - newestR > 180 && moving >= 180
        val hm = { t: Long -> java.time.LocalTime.ofSecondOfDay(((t + java.util.TimeZone.getDefault().getOffset(t * 1000) / 1000) % 86400 + 86400) % 86400).toString().take(8) }
        val msg = when {
            fs.isEmpty() -> "녹화 목록 없음"
            stallF -> "전방 녹화 멈춤 의심 · 마지막 ${hm(newestF!!)}"
            stallR -> "후방 녹화 멈춤 의심 · 마지막 ${hm(newestR!!)}"
            else -> "녹화 정상 · 최신 ${hm(newestF!!)}"
        }
        set { it.copy(rec = msg, recWarn = stallF || stallR) }
        val key = if (stallF) newestF!! else if (stallR) -newestR!! else 0
        if ((stallF || stallR) && key != recAlertFor) {
            recAlertFor = key
            event("rec", msg, "주행 중인데 대시캠에 새 녹화 파일이 생기지 않습니다. SD 카드·전원을 확인하세요. 폰·웹에서 '녹화 다시 시작'을 누를 수 있습니다.", level = "warn", silent = false)
        }
        if (now - lastRecIndex > 10 * 60_000L && (fs.isNotEmpty() || rs.isNotEmpty())) {
            lastRecIndex = now
            send(JSONObject().put("t", "recindex").put("F", JSONArray(fs)).put("R", JSONArray(rs)))
        }
    }

    fun restartRecording(): String {
        val r = api.call("record.cgi", listOf("cmd" to "start"))
        val msg = if (ok(r)) "녹화 시작 요청 완료" else "녹화 시작 실패: ${Proto.rcText(Proto.resultCode(r))} ${r?.take(80) ?: ""}"
        event("rec", "녹화 다시 시작", msg)
        lastRecCheck = 0
        return msg
    }

    // ======================= 8 배터리 보호 =======================
    private fun battery(now: Long, parked: Boolean, stoppedMs: Long?) {
        val v = FeatLogic.voltage(Bus.state.value.telemetryFull["getusbsupplystate"])
        val th = prefs.fLowVolt.toDoubleOrNull()
        val low = v != null && th != null && v < th
        set { it.copy(volt = v?.let { x -> "%.1fV".format(x) }, voltWarn = low) }
        if (!parked || parkStopped) return
        val hours = prefs.fParkMaxHours
        if (hours > 0 && (stoppedMs ?: 0) >= hours * 3600_000L) {
            stopParking("주차 ${hours}시간이 지나 주차 녹화를 끝냈습니다(차 배터리 보호)")
            return
        }
        if (low) {
            if (lowSince == 0L) lowSince = now
            if (!lowWarned && now - lowSince >= 10 * 60_000L) { lowWarned = true; event("battery", "차 배터리 전압 낮음 ${"%.1f".format(v)}V", "30분 더 낮으면 주차 녹화를 끝냅니다", level = "warn", silent = false) }
            if (now - lowSince >= 40 * 60_000L) stopParking("배터리 전압이 40분째 ${th}V 아래라 주차 녹화를 끝냈습니다")
        } else lowSince = 0
    }

    private fun stopParking(why: String) {
        val r = api.call("stopparkingrec.cgi")
        parkStopped = true
        event("battery", if (ok(r)) "주차 녹화 종료" else "주차 녹화 종료 실패", if (ok(r)) why else "${Proto.rcText(Proto.resultCode(r))} — $why", level = "warn", silent = false)
    }

    // ======================= 4 설정 백업·복원 =======================
    fun cfgBackup(reason: String): String {
        lastCfgBackup = System.currentTimeMillis()
        val data = JSONObject()
        for (cgi in listOf("getAllMenu.cgi", "getadasattr.cgi", "getparkingattr.cgi", "getedogattr.cgi", "getspeedunit.cgi", "getgpswartermarkctrl.cgi")) {
            val b = api.call(cgi) ?: continue
            if (ok(b)) data.put(cgi, b.take(20_000))
        }
        if (data.length() == 0) return "대시캠 설정을 읽지 못함"
        send(JSONObject().put("t", "camcfg").put("reason", reason).put("data", data))
        val msg = "${data.length()}종 백업(${if (reason == "manual") "수동" else reason})"
        set { it.copy(cfgBackup = msg) }
        return msg
    }

    /** 서버에서 고른 항목만 되돌린다(정차 중에만). 모르는 키·형식 오류는 건너뜀 */
    fun restore(items: JSONArray): String {
        val (kmh, _, _) = motion()
        if ((kmh ?: 0.0) >= 3) return "주행 중에는 복원하지 않습니다"
        val out = ArrayList<String>()
        for (i in 0 until items.length()) {
            val o = items.optJSONObject(i) ?: continue
            val k = o.optString("key"); val v = o.optString("value")
            val cgi = FeatLogic.restoreCgi(k)
            if (cgi == null || !Regex("^[\\w.-]{0,16}$").matches(v)) { out += "$k 건너뜀"; continue }
            out += "$k=$v ${setv(cgi, k, v, auto = false).text}"
        }
        touched()
        val msg = out.joinToString(", ")
        event("camcfg", "대시캠 설정 복원", msg)
        return msg
    }

    // ======================= 7 단속 안내 =======================
    fun setEdog(key: String, on: Boolean): String {
        if (key !in setOf("edog_on", "edog_photo_enable", "edog_ratelimit_enable", "edog_roadconditions_enable")) return "알 수 없는 항목"
        val r = setv("setedogattr.cgi", key, if (on) "1" else "0", auto = false)
        touched()
        if (r.ok) set { it.copy(edog = it.edog + (key to if (on) "1" else "0")) }
        return if (r.ok) "$key ${if (on) "켬" else "끔"} · ${r.text}" else "실패: ${r.text}"
    }

    // ======================= 9 대시캠 GPS 보완 =======================
    private fun camGpsSync() {
        val body = api.call("getgpsfilelist.cgi")
        var files = FeatLogic.gpsFiles(body)
        if (files.isEmpty()) {
            files = Proto.parseFileList(body).files.map { it.url }
        }
        if (files.isEmpty()) { set { it.copy(camGps = "GPS 기록 파일 없음") }; Bus.log("대시캠 GPS 목록: ${body?.take(200) ?: "응답 없음"}"); return }
        var pts = 0
        val batch = JSONArray()
        for (path in files.sorted().takeLast(2)) {
            val bytes = api.range(if (path.startsWith("/")) path else "/$path", 0, 4L shl 20) ?: continue
            for (line in String(bytes, Charsets.ISO_8859_1).lineSequence()) {
                val p = FeatLogic.parseRmc(line)
                val g = if (p != null) null else Proto.parseGpsLine(line)
                val o = when {
                    p != null -> JSONObject().put("t", "gps").put("src", "cam").put("ts", p.ts).put("fix", true).put("lat", p.lat).put("lon", p.lon)
                        .put("kmh", p.kmh ?: JSONObject.NULL).put("clip", JSONObject.NULL).put("raw", JSONObject.NULL)
                    g != null && g.fix -> JSONObject().put("t", "gps").put("src", "cam").put("ts", g.ts).put("fix", true).put("lat", g.lat).put("lon", g.lon)
                        .put("kmh", g.speedKmh ?: JSONObject.NULL).put("clip", g.clip ?: JSONObject.NULL).put("raw", JSONObject.NULL)
                    else -> null
                } ?: continue
                batch.put(o); pts++
                if (batch.length() >= 300) { send(JSONObject().put("t", "batch").put("items", JSONArray(batch.toString()))); while (batch.length() > 0) batch.remove(0) }
                if (pts >= 5000) break
            }
        }
        if (batch.length() > 0) send(JSONObject().put("t", "batch").put("items", batch))
        val msg = if (pts > 0) "${pts}점 보완(파일 ${files.size}개)" else "기록 형식을 읽지 못함(파일 ${files.size}개)"
        if (pts == 0) Bus.log("대시캠 GPS 파일 형식 미확인: ${files.take(2)}")
        set { it.copy(camGps = msg) }
    }

    // ======================= 2·10 증거 =======================
    private fun saveEvidence() { prefs.fEvidence = synchronized(evidence) { evidence.toList().takeLast(300).joinToString(",") } }

    /** 시각 [a,b](epoch 초)와 겹치는 주행 클립(전·후방)을 바로 받고, 받으면 정책·한도와 상관없이 서버로 */
    private fun fetchRange(a: Long, b: Long, codes: List<String> = listOf("4", "8")): Int {
        var n = 0
        for (code in codes) {
            for (f in runCatching { clips().ends(code) }.getOrDefault(emptyList())) {
                val t = FeatLogic.clipEpoch(f.name) ?: continue
                if (t + 60 < a || t > b) continue
                if (!evidence.add(f.name)) continue
                n++
                val local = clips().localFile(f.name)
                if (local.exists() && (f.size == null || local.length() == f.size)) clips().requestUpload(listOf(f.name)) else clips().fetchNow(f)
            }
        }
        saveEvidence()
        return n
    }

    /** 10 지금 보존: 앞 2분·뒤 1분 주행 영상. 녹화 중인 파일은 끝난 뒤(75초 후) 한 번 더 */
    fun preserve(source: String): String {
        if (!camOk) return "대시캠 미연결 — 서버에 보존 시각만 기록"
            .also { send(JSONObject().put("t", "preserve").put("ts", System.currentTimeMillis() / 1000).put("source", source)) }
        val t = System.currentTimeMillis() / 1000
        send(JSONObject().put("t", "preserve").put("ts", t).put("source", source))
        val n = fetchRange(t - 120, t)
        bg.launch { delay(75_000); val m = fetchRange(t - 120, t + 60); if (m > 0) Bus.log("지금 보존: 이어서 ${m}개 받기") }
        val msg = "지금 보존: ${n}개 받는 중(1분 뒤 이어서)"
        set { it.copy(preserve = msg) }
        Bus.set { it.copy(toast = "앞뒤 영상을 보존합니다") }
        return msg
    }


    private fun reportState() {
        val f = Bus.state.value.feat
        val o = JSONObject().put("t", "featstate").put("parked", f.parked).put("adas", f.adasProfile ?: JSONObject.NULL)
            .put("quiet", f.quiet).put("clock", f.clock ?: JSONObject.NULL).put("parkGuard", f.parkGuard ?: JSONObject.NULL)
            .put("tpms", JSONArray(f.tpms.map { JSONObject().put("pos", it.pos).put("press", it.press ?: JSONObject.NULL).put("temp", it.temp ?: JSONObject.NULL) }))
            .put("tpmsWarn", f.tpmsWarn ?: JSONObject.NULL).put("sd", f.sd ?: JSONObject.NULL).put("detector", f.detector)
            .put("rec", f.rec ?: JSONObject.NULL).put("recWarn", f.recWarn).put("volt", f.volt ?: JSONObject.NULL).put("voltWarn", f.voltWarn)
            .put("motion", f.motion ?: JSONObject.NULL).put("parkCheck", f.parkCheck ?: JSONObject.NULL)
            .put("camGps", f.camGps ?: JSONObject.NULL).put("edog", JSONObject(f.edog as Map<*, *>)).put("edogVer", f.edogVer ?: JSONObject.NULL)
        val key = o.toString()
        if (key != lastFeatSent) { lastFeatSent = key; send(o) }
    }

    // ======================= 6 시계 =======================
    fun syncClock(manual: Boolean): String {
        val body = api.call("getsystime.cgi")
        val cam = FeatLogic.parseCamTime(body) ?: return "대시캠 시각을 읽지 못함: ${body?.take(80) ?: "응답 없음"}"
        val diff = FeatLogic.clockDiff(cam - System.currentTimeMillis(), prefs.camClockOff)
        if (diff == 0L) return "맞음(대시캠이 시각을 다른 기준으로 답함 · 화면·파일 시각은 정상)"
        if (!FeatLogic.clockAction(diff, manual)) {
            return if (kotlin.math.abs(diff) <= 5_000) "맞음(차이 ${diff / 1000}초)"
            else "차이가 커서(${diff / 3600_000}시간) 자동으로 바꾸지 않음 — '지금 맞추기'를 누르세요"
        }
        val arg = FeatLogic.camTimeArg(System.currentTimeMillis())
        val r = api.call("setsystime.cgi", listOf("time" to arg))
        if (!ok(r)) return "맞추기 실패: ${r?.take(80) ?: "응답 없음"}"
        val after = FeatLogic.parseCamTime(api.call("getsystime.cgi"))?.let { it - System.currentTimeMillis() }
        after?.let { FeatLogic.learnClockOffset(diff, it) }?.let { off ->
            prefs.camClockOff = off
            val m = "맞음(대시캠이 시각을 ${off / 3600_000}시간 다른 기준으로 답함 — 다음부터 감안)"
            Bus.log("대시캠 시계: $m"); return m
        }
        prefs.camClockOff = 0L
        val msg = "맞춤: ${diff / 1000}초 차이 → ${after?.let { it / 1000 } ?: "?"}초"
        event("clock", "대시캠 시계 맞춤", msg)
        return msg
    }

    // ======================= 4 주차 감시 =======================
    fun applyParking(): String {
        touched()
        val notes = ArrayList<String>()
        val wire = api.call("getparkingwire.cgi")
        notes += "상시전원선 ${Proto.jsonField(wire ?: "", "parkingwire").ifEmpty { wire?.take(40) ?: "?" }}"
        notes += "주차 충격 감지 켬 ${setv("setparkingenable.cgi", "collision_detection_enable", "1").text}"
        prefs.fParkSens.takeIf { it.isNotBlank() }?.let { v -> notes += "감도 $v ${setv("setparkingsens.cgi", "collision_detection_sens", v).text}" }
        prefs.fParkVoltage.takeIf { it.isNotBlank() }?.let { v -> notes += "차단 전압 $v ${setv("setvoltagethreshold.cgi", "voltage_threshold", v).text}" }
        return notes.joinToString(" · ")
    }

    // ======================= 5 ADAS =======================
    fun profileName(p: String) = when (p) { "highway" -> "고속도로"; "city" -> "시내"; else -> p }

    private fun setAdas(ch: Map<String, String>): String {
        if (ch.isEmpty()) return "바꿀 항목 없음"
        touched()
        val res = ch.map { (k, v) ->
            "$k=$v ${setv("setadasattr.cgi", k, v).text}"
        }
        return res.joinToString(", ")
    }

    fun applyProfile(p: String): String {
        val cur = FeatLogic.adasSwitches(api.call("getadasattr.cgi"))
        if (cur.isEmpty()) return "대시캠 ADAS 값을 읽지 못함"
        if (prefs.fAdasOrig.isEmpty()) prefs.fAdasOrig = FeatLogic.encodeKv(cur)
        val want = FeatLogic.withPeople(if (p == "highway") FeatLogic.HIGHWAY else FeatLogic.CITY, prefs.fPeopleAdas)
        return setAdas(FeatLogic.adasChanges(cur, want))
    }

    fun restoreAdas(): String {
        val orig = FeatLogic.decodeKv(prefs.fAdasOrig)
        if (orig.isEmpty()) return "저장된 원래 값 없음"
        val cur = FeatLogic.adasSwitches(api.call("getadasattr.cgi"))
        val r = setAdas(FeatLogic.adasChanges(cur, FeatLogic.withPeople(orig, prefs.fPeopleAdas)))
        prefs.fAdasOrig = ""
        return r
    }

    // ======================= 3 라이브 전환 =======================
    fun live(rear: Boolean): String {
        api.enableLive(true)
        return api.setLiveSensor(rear)
    }

    // ======================= 2·11 스냅샷 + 사람 감지 =======================
    /**
     * photo.cgi로 찍고, getfilecount에서 늘어난 종류를 찾아 새 사진(JPG)을 받는다.
     * 사진이 나오지 않으면(사진 기능이 없는 펌웨어) 수동 요청일 때만 최근 클립 썸네일로 대신한다.
     * personAlertOnly: 주기 감시 — 사람이 없으면 서버로 보내지 않는다.
     */
    /** 대시캠 사진(photo.cgi) → getfilecount에서 늘어난 종류의 새 JPG(전·후방). 사진 기능이 없으면 빈 목록 */
    /** (사진, 설명, 후방이면 true) — 대시캠이 찍은 그대로의 원본 JPG(전방 4K) */
    private suspend fun photoImages(): List<Triple<ByteArray, String, Boolean?>> {
        val before = FeatLogic.counts(api.call("getfilecount.cgi"))
        val pr = api.call("photo.cgi")
        if (!ok(pr)) { Bus.log("photo.cgi 응답: ${pr?.take(120) ?: "없음"}"); return emptyList() }
        val photos = ArrayList<Proto.CamFile>()
        set { it.copy(snapping = "사진 저장 대기") }
        for (i in 0 until 8) {
            delay(1500)
            val grown = FeatLogic.grown(before, FeatLogic.counts(api.call("getfilecount.cgi")))
            if (grown.isEmpty()) continue
            for (code in grown) {
                val files = api.fileList(code, maxPages = 20).filter { FeatLogic.isPhoto(it.name) }
                val newest = files.maxOfOrNull { it.name.filter(Char::isDigit) } ?: continue
                photos += files.filter { it.name.filter(Char::isDigit) == newest }.ifEmpty { files.sortedByDescending { it.name }.take(2) }
            }
            if (photos.isNotEmpty()) break
        }
        set { it.copy(snapping = "사진 받는 중") }
        return photos.distinctBy { it.url }.take(2).mapNotNull { p ->
            val rear = p.rear || p.name.contains("R.")
            api.range(p.url, 0, null)?.takeIf { it.size > 1000 }?.let { Triple(it, (if (rear) "후방" else "전방") + " 사진", rear) }
        }
    }

    /** 가장 최근 녹화의 썸네일(.THM, A810 실측 JPEG). maxAgeSec 안의 것만(0 = 나이 무관) */
    private fun thumbImages(rear: Boolean, maxAgeSec: Long = 0): List<Pair<ByteArray, String>> {
        val nowSec = System.currentTimeMillis() / 1000
        val codes = if (rear) listOf("8") else listOf("4", "2")
        val f = codes.flatMap { runCatching { clips().ends(it) }.getOrDefault(emptyList()) }
            .filter { (it.rear || it.name.endsWith("R.MP4")) == rear }
            .maxByOrNull { FeatLogic.clipEpoch(it.name) ?: 0 } ?: return emptyList()
        val t = FeatLogic.clipEpoch(f.name) ?: return emptyList()
        if (maxAgeSec > 0 && nowSec - t > maxAgeSec) return emptyList()
        val b = api.range(Proto.thumbUrl(f), 0, null)?.takeIf { it.size > 500 } ?: return emptyList()
        return listOf(b to "${if (rear) "후방" else "전방"} 최근 녹화 썸네일(${f.name.substring(11, 17)})")
    }

    suspend fun snapshot(source: String, personAlertOnly: Boolean = false): JSONObject {
        if (!camOk) return JSONObject().put("ok", false).put("error", "대시캠 미연결 또는 페어링 전")
        if (!snapLock.tryLock()) return JSONObject().put("ok", false).put("error", "이미 촬영 중")
        try {
            set { it.copy(snapping = "촬영 요청") }
            val images = ArrayList(photoImages())
            // 대체: 사진이 안 되면 가장 최근 녹화 썸네일(주기 감시는 사진만 — 같은 썸네일을 반복 분석하지 않게)
            if (images.isEmpty() && !personAlertOnly) images += (thumbImages(false) + thumbImages(true)).map { Triple(it.first, it.second, null) }
            if (images.isEmpty()) return JSONObject().put("ok", false).put("error", "대시캠 사진·썸네일을 얻지 못함")
            val out = JSONArray()
            // 직접 찍은 사진(앱 '지금 찍기'·웹 원격·버튼)은 대시캠 원본(4K) 그대로 서버에도 올린다. 미리보기·감지는 1280으로
            val keepOrig = source in ORIG_SOURCES
            val stamp = LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss-SSS"))
            var origs = 0
            for ((bytes, note, rear) in images) {
                val origName = if (keepOrig && rear != null) "ORIG_${stamp}_${if (rear) "R" else "F"}.jpg" else null
                val info = analyzeAndSend(bytes, source, note, personAlertOnly, origName) ?: continue
                if (origName != null) {
                    val f = File(File(ctx.filesDir, "orig").apply { mkdirs() }, origName)
                    if (runCatching { f.writeBytes(bytes) }.isSuccess) { clips().uploadSide(f, origName, "photo") { f.delete() }; origs++ }
                }
                out.put(JSONObject().put("file", info.file).put("persons", info.persons).put("note", info.note))
            }
            if (origs > 0) Bus.log("원본 사진 ${origs}장(${images.filter { it.third != null }.sumOf { it.first.size } / 1_000_000}MB) 서버로 올리는 중")
            return JSONObject().put("ok", true).put("images", out).put("originals", origs)
        } finally {
            set { it.copy(snapping = null) }
            snapLock.unlock()
        }
    }

    // ======================= 3차 P1·P3 주차 직후 =======================
    private suspend fun onParked() {
        val (_, plat, plon) = motion()
        applyProfileAt(plat, plon)
        if (prefs.fParkSpot) snapshot("주차 위치")
        if (prefs.fParkCheck) {
            val attr = api.call("getparkingattr.cgi")
            val wire = api.call("getparkingwire.cgi")
            val en = Proto.jsonField(attr ?: "", "collision_detection_enable")
            val wireTxt = wire?.let { Regex("\"Result\"\\s*:\\s*(\\{[^}]*\\}|\"[^\"]*\"|-?\\d+)").find(it)?.groupValues?.get(1) } ?: "?"
            val msg = when (en) {
                "0" -> "주차 충격 감지 꺼짐 · 상시전원 $wireTxt"
                "1" -> "주차 충격 감지 켜짐 · 상시전원 $wireTxt"
                else -> "주차 감시 설정을 읽지 못함(${attr?.take(60) ?: "응답 없음"})"
            }
            set { it.copy(parkCheck = msg) }
            if (en == "0") event("park", "주차 감시가 꺼져 있습니다", "대시캠 주차 충격 감지가 꺼진 채 주차했습니다. 기능 탭 → 주차 감시 매니저로 켤 수 있습니다.", level = "warn", silent = false)
        }
    }

    // ======================= 3차 M1~M5 모션 감지 =======================
    private var prevLuma: IntArray? = null
    private var lastMotionCheck = 0L
    private var lastMotionAt = 0L
    private var lastMotionAlert = 0L
    private var motionStreak = 0
    private val loiter = FeatLogic.LoiterTracker(180)

    /** 64×36 흑백 밝기 */
    private fun luma(bytes: ByteArray): IntArray? {
        val b = decode(bytes, 320) ?: return null
        val sm = Bitmap.createScaledBitmap(b, 64, 36, true)
        val px = IntArray(64 * 36); sm.getPixels(px, 0, 64, 0, 0, 64, 36)
        if (sm !== b) sm.recycle(); b.recycle()
        return IntArray(px.size) { val c = px[it]; (((c shr 16) and 255) * 299 + ((c shr 8) and 255) * 587 + (c and 255) * 114) / 1000 }
    }

    private suspend fun motionCheck(now: Long) {
        if (!snapLock.tryLock()) return
        try {
            // 화면 얻기: 2분 안 녹화 썸네일이 있으면 그것(SD에 새 파일을 만들지 않음), 없으면 대시캠 사진
            val img = (thumbImages(false, 150).ifEmpty { photoImages().filter { it.second.startsWith("전방") }.map { it.first to it.second } }).firstOrNull()
            if (img == null) { set { it.copy(motion = "화면을 얻지 못함(사진·썸네일 없음)") }; return }
            val (bytes, note) = img
            val cur = luma(bytes) ?: return
            val prev = prevLuma
            prevLuma = cur
            val roi = prefs.fMotionRoi
            val pct = if (prev == null) 0.0 else FeatLogic.motionRatio(prev, cur, 64, 36, roi) * 100
            val moved = pct >= prefs.fMotionPct
            motionStreak = if (moved) motionStreak + 1 else 0
            set { it.copy(motion = "${FeatLogic.roiName(roi)} ${"%.1f".format(pct)}% 변화 (기준 ${prefs.fMotionPct}%) · ${note.substringBefore("(")}") }
            if (!moved && now - lastMotionAt > 3 * 60_000L) return
            if (moved) lastMotionAt = now
            // 바뀐 곳이 있거나 모션 직후 3분 동안: 사람·차량 인식(영역 안만)
            val bmp = decode(bytes) ?: return
            try {
                val base = prefs.fPersonScore / 100f
                val hits = detector.detect(bmp, FeatLogic.nightScore(base, LocalDateTime.now().hour)).filter { h ->
                    FeatLogic.boxInRoi(roi, h.box.centerX() / bmp.width, h.box.centerY() / bmp.height) &&
                        (h.isPerson || (prefs.fApproachVehicles && FeatLogic.nearVehicle(h.box.left, h.box.top, h.box.right, h.box.bottom, bmp.width, bmp.height)))
                }
                val nowSec = now / 1000
                var stay = 0L
                for (h in hits.filter { it.isPerson }) stay = maxOf(stay, loiter.feed(nowSec, h.box.centerX() / bmp.width, h.box.centerY() / bmp.height))
                val loitering = stay >= prefs.fLoiterSec
                val confirmed = hits.isNotEmpty() || motionStreak >= 2
                if (!confirmed || (now - lastMotionAlert < 60_000 && !loitering)) return
                lastMotionAlert = now
                sendHits(bmp, hits, "모션", "${FeatLogic.roiName(roi)} ${"%.0f".format(pct)}% 변화 · $note", motion = pct.toInt(), loiterSec = if (loitering) stay.toInt() else 0)
                if (prefs.fMotionClips) {
                    send(JSONObject().put("t", "motion").put("ts", nowSec).put("ratio", pct.toInt()))
                    val n = fetchRange(nowSec - 60, nowSec + 60, listOf("2", "4", "8"))
                    bg.launch { delay(75_000); fetchRange(nowSec - 60, nowSec + 60, listOf("2", "4", "8")) }
                    if (n > 0) Bus.log("모션 앞뒤 녹화 ${n}개 받기")
                }
            } finally { bmp.recycle() }
        } finally { snapLock.unlock() }
    }

    private fun decode(bytes: ByteArray, maxW: Int = 1600): Bitmap? {
        val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, o)
        if (o.outWidth <= 0) return null
        var s = 1
        while (o.outWidth / (s * 2) >= maxW) s *= 2
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = s })
    }

    private fun analyzeAndSend(bytes: ByteArray, source: String, note: String, personOnly: Boolean, orig: String? = null): SnapInfo? {
        val bmp = decode(bytes) ?: return null
        return sendImage(bmp, source, note, personOnly, orig = orig).also { bmp.recycle() }
    }

    /** 감지(사람 + 주차 감시면 가까운 차량) → 있으면 상자 그림 → 폰에 저장 → 서버로 */
    private fun sendImage(bmp: Bitmap, source: String, note: String, personOnly: Boolean, clip: String? = null, orig: String? = null): SnapInfo? {
        val parkWatch = source == "주차 감시"
        val base = prefs.fPersonScore / 100f
        val min = if (parkWatch) FeatLogic.nightScore(base, LocalDateTime.now().hour) else base
        val hits = detector.detect(bmp, min).filter { h ->
            h.isPerson || (prefs.fApproachVehicles && (parkWatch || source == "폰" || source == "원격") &&
                FeatLogic.nearVehicle(h.box.left, h.box.top, h.box.right, h.box.bottom, bmp.width, bmp.height))
        }
        set { it.copy(detector = detector.status) }
        if (personOnly && hits.isEmpty()) return null
        return sendHits(bmp, hits, source, note, clip, orig = orig)
    }

    private fun sendHits(bmp: Bitmap, hits: List<PersonDetector.Hit>, source: String, note: String, clip: String? = null,
                         motion: Int = 0, loiterSec: Int = 0, orig: String? = null): SnapInfo? {
        val people = hits.filter { it.isPerson }
        val vehicles = hits.size - people.size
        // 5 반복 접근: 같은 자리(화면 비율)에 10분 안 3번째
        val nowSec = System.currentTimeMillis() / 1000
        var repeat = false
        synchronized(seenPeople) {
            for (h in people) {
                val cx = h.box.centerX() / bmp.width; val cy = h.box.centerY() / bmp.height
                if (FeatLogic.isRepeat(seenPeople, nowSec, cx, cy)) repeat = true
                seenPeople += FeatLogic.Seen(nowSec, cx, cy)
            }
            seenPeople.removeAll { nowSec - it.ts > 600 }
        }
        if (hits.isNotEmpty()) lastHitAt = System.currentTimeMillis()
        val img = if (hits.isNotEmpty()) detector.annotate(bmp, hits) else bmp
        val scaled = if (img.width > 1280) Bitmap.createScaledBitmap(img, 1280, img.height * 1280 / img.width, true) else img
        val bos = ByteArrayOutputStream()
        scaled.compress(Bitmap.CompressFormat.JPEG, 78, bos)
        if (scaled !== img && scaled !== bmp) scaled.recycle()
        if (img !== bmp) img.recycle()
        val jpg = bos.toByteArray()
        val ts = System.currentTimeMillis()
        val name = "SNAP_" + LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss-SSS")) + ".jpg"
        runCatching { File(snapDir, name).writeBytes(jpg) }
        pruneSnaps()
        val best = hits.maxOfOrNull { it.score } ?: 0f
        val info = SnapInfo(File(snapDir, name).absolutePath, ts / 1000, source, people.size, (best * 100).toInt(), note, vehicles, repeat)
        set { f -> f.copy(snap = if (source == "사람 감지(클립)") f.snap ?: info else info,
            persons = if (hits.isNotEmpty()) (listOf(info) + f.persons).take(30) else f.persons) }
        send(JSONObject().put("t", "snap").put("ts", ts / 1000).put("source", source).put("note", note)
            .put("persons", people.size).put("vehicles", vehicles).put("repeat", repeat).put("motion", motion).put("loiter", loiterSec).put("score", (best * 100).toInt()).put("clip", clip ?: JSONObject.NULL)
            .put("orig", orig ?: JSONObject.NULL).put("jpg", Base64.encodeToString(jpg, Base64.NO_WRAP)))
        if (hits.isNotEmpty()) Bus.log("감지: 사람 ${people.size} · 차량 $vehicles${if (repeat) " · 반복 접근" else ""}(최고 ${(best * 100).toInt()}%) — $source $note")
        return info
    }

    private fun pruneSnaps() {
        val list = snapDir.listFiles()?.filter { it.name.startsWith("SNAP_") }?.sortedByDescending { it.name } ?: return
        list.drop(300).forEach { it.delete() }
    }

    fun snaps(limit: Int = 60): List<File> =
        snapDir.listFiles()?.filter { it.name.startsWith("SNAP_") }?.sortedByDescending { it.name }?.take(limit) ?: emptyList()

    /** 1·11 충격·주차 클립을 받은 직후: 영상에서 사람 찾기 → 있으면 장면을 서버로(알림) */
    fun onClipDownloaded(f: File) {
        if (f.name in evidence) { if (prefs.fLiteUpload) clips().liteThenUpload(f, true) else clips().requestUpload(listOf(f.name)) }
        if (homeSet.remove(f.name)) clips().requestUpload(listOf(f.name))   // 집 백업: 한도와 상관없이 원본
        val k = f.name.take(2)
        // 2 충격(전방)을 받으면 같은 시각 앞뒤 주행 클립도 바로 받아 증거로 묶는다(루프 녹화로 지워지기 전에)
        if (k == "EV" && f.name.endsWith("F.MP4") && camOk) {
            FeatLogic.clipEpoch(f.name)?.let { t ->
                val n = fetchRange(t - 90, t + 60)
                if (n > 0) Bus.log("충격 앞뒤 주행 클립 ${n}개 받기(증거 패키지)")
                bg.launch { delay(75_000); fetchRange(t - 90, t + 60) }
            }
        }
        if (!prefs.fPersonClips || (k != "EV" && k != "PA")) return
        val vehicles = k == "PA" && prefs.fApproachVehicles
        val r = detector.scanVideo(f, prefs.fPersonScore / 100f) { h, w, hh ->
            h.isPerson || (vehicles && FeatLogic.nearVehicle(h.box.left, h.box.top, h.box.right, h.box.bottom, w, hh))
        } ?: return
        val (frame, hits) = r
        sendHits(frame, hits, "사람 감지(클립)", "${if (k == "EV") "충격" else "주차"} 클립 ${f.name}", clip = f.name)
        frame.recycle()
    }

    // ======================= 7 SD =======================
    /** 서버에 올린 충격·주차 클립 중 대시캠에 남아 있는 것(지워도 되는 것) */
    fun sdCleanCandidates(): List<Proto.CamFile> {
        val up = ClipStore.list(ctx, 5000).filter { it.uploaded }.map { it.file.name }.toHashSet()
        return clips().albumAll(true).first.filter { (it.name.startsWith("EV") || it.name.startsWith("PA")) && it.name in up }
    }

    /** 사람이 확인한 뒤에만 부른다(폰 화면 대화상자). 서버 원격 명령으로는 열지 않는다. */
    fun sdDelete(files: List<Proto.CamFile>): String {
        var n = 0; var fail = 0
        for (f in files) {
            val r = api.call("delete.cgi", listOf("path" to f.path, "name" to f.name))
            if (ok(r)) n++ else { fail++; if (fail == 1) Bus.log("대시캠 삭제 실패 ${f.name}: ${r?.take(100)}") }
        }
        clips().albumAll(true)
        val msg = "대시캠에서 ${n}개 삭제" + if (fail > 0) ", ${fail}개 실패" else ""
        event("sd", "SD 정리", msg)
        return msg
    }

    fun sdFormat(): String {
        val r = api.call("sdcommand.cgi", listOf("format" to "1"))
        val msg = if (ok(r)) "SD 포맷 요청 완료" else "포맷 실패: ${r?.take(100) ?: "응답 없음"}"
        event("sd", "SD 포맷", msg, level = "warn")
        return msg
    }

    // ======================= 4차 4 사고 후 안전 확인 =======================
    private val nm get() = ctx.getSystemService(android.app.NotificationManager::class.java)
    private fun sosNotify(title: String, text: String, okLabel: String, okAction: String) {
        runCatching {
            nm.createNotificationChannel(android.app.NotificationChannel("sos", "사고 후 안전 확인", android.app.NotificationManager.IMPORTANCE_HIGH).apply {
                enableVibration(true); vibrationPattern = longArrayOf(0, 600, 300, 600, 300, 600)
            })
            val pi = android.app.PendingIntent.getService(ctx, 6, android.content.Intent(ctx, RelayService::class.java).setAction(okAction), android.app.PendingIntent.FLAG_IMMUTABLE)
            val n = android.app.Notification.Builder(ctx, "sos").setContentTitle(title).setContentText(text)
                .setStyle(android.app.Notification.BigTextStyle().bigText(text))
                .setSmallIcon(android.R.drawable.stat_sys_warning).setCategory(android.app.Notification.CATEGORY_ALARM)
                .addAction(android.app.Notification.Action.Builder(null, okLabel, pi).build())
                .setContentIntent(pi).setAutoCancel(true).build()
            nm.notify(9, n)
        }
        runCatching { android.media.ToneGenerator(android.media.AudioManager.STREAM_ALARM, 100).startTone(android.media.ToneGenerator.TONE_CDMA_EMERGENCY_RINGBACK, 3000) }
    }

    private fun sosTick(now: Long, kmh: Double?, lat: Double?, lon: Double?) {
        when (sosStage) {
            "wait" -> {
                if ((kmh ?: 0.0) >= 10) { sosStage = ""; set { it.copy(sos = "충격 뒤 다시 움직여 확인 안 함") }; return }
                if (now - sosImpactAt >= prefs.fSosStopSec * 1000 && kmh != null && kmh < 3) startSosCheck(lat, lon, test = false)
            }
            "check" -> if (now - sosCheckAt >= 60_000) {
                sosStage = "alert"
                send(JSONObject().put("t", "sos").put("stage", "alert").put("ts", sosImpactAt / 1000).put("lat", sosLat ?: JSONObject.NULL).put("lon", sosLon ?: JSONObject.NULL)
                    .put("kmh", sosSpeed).put("stopS", (now - sosImpactAt) / 1000))
                sosNotify("비상 연락을 보냈습니다", "60초 동안 응답이 없어 등록된 연락처에 위치와 영상 링크를 보냈습니다. 괜찮다면 눌러서 정정하세요.", "괜찮아요(정정)", RelayService.ACTION_SOS_OK)
                set { it.copy(sos = "응답 없음 → 비상 연락 보냄") }
                Bus.log("안전 확인: 응답 없음 → 비상 연락")
            }
        }
    }

    private fun startSosCheck(lat: Double?, lon: Double?, test: Boolean) {
        sosStage = "check"; sosCheckAt = System.currentTimeMillis(); sosLat = lat; sosLon = lon
        if (test) { sosImpactAt = sosCheckAt; sosSpeed = 0.0 }
        send(JSONObject().put("t", "sos").put("stage", "check").put("ts", sosImpactAt / 1000).put("lat", lat ?: JSONObject.NULL).put("lon", lon ?: JSONObject.NULL).put("kmh", sosSpeed))
        sosNotify(if (test) "안전 확인 시험" else "괜찮으세요?", "60초 안에 '괜찮아요'를 누르지 않으면 등록된 연락처에 위치와 사고 영상 링크를 보냅니다.", "괜찮아요", RelayService.ACTION_SOS_OK)
        set { it.copy(sos = "확인 중 — 60초 안에 '괜찮아요'") }
        Bus.log("안전 확인 시작${if (test) "(시험)" else ""}")
    }

    /** 알림의 '괜찮아요' */
    fun sosOk() {
        when (sosStage) {
            "check" -> { send(JSONObject().put("t", "sos").put("stage", "cancel")); set { it.copy(sos = "괜찮다고 응답함") } }
            "alert" -> { send(JSONObject().put("t", "sos").put("stage", "false")); set { it.copy(sos = "정정 알림 보냄") } }
        }
        sosStage = ""
        runCatching { nm.cancel(9) }
    }

    fun sosTest(): String {
        if (sosStage == "check" || sosStage == "alert") return "이미 진행 중"
        val (_, lat, lon) = motion()
        startSosCheck(lat, lon, test = true)
        return "시험 시작 — 60초 안에 폰 알림의 '괜찮아요'를 누르면 연락하지 않습니다"
    }

    // ======================= 4차 6 장소별 프로필 =======================
    private suspend fun applyProfileAt(lat: Double?, lon: Double?) {
        if (lat == null || lon == null || prefs.fProfileOn.isNotEmpty()) return
        val arr = runCatching { JSONArray(prefs.fProfiles) }.getOrNull() ?: return
        var hit: JSONObject? = null
        for (i in 0 until arr.length()) {
            val z = arr.optJSONObject(i) ?: continue
            if (FeatLogic.distM(lat, lon, z.optDouble("lat"), z.optDouble("lon")) <= z.optDouble("r")) { hit = z; break }
        }
        val z = hit ?: return
        val pr = z.optJSONObject("profile") ?: return
        val orig = LinkedHashMap<String, String>()
        val notes = ArrayList<String>()
        val parking = api.call("getparkingattr.cgi") ?: ""
        val menu = Bus.state.value.telemetryFull["getAllMenu"] ?: api.call("getAllMenu.cgi") ?: ""
        val edog = api.call("getedogattr.cgi") ?: ""
        fun camSet(key: String, cgi: String, param: String, cur: String) {
            val v = pr.optString(key).takeIf { it.isNotEmpty() } ?: return
            if (cur.isNotEmpty()) orig[key] = cur
            notes += "$key=$v ${setv(cgi, param, v).text}"
        }
        camSet("parkSens", "setparkingsens.cgi", "collision_detection_sens", Proto.jsonField(parking, "collision_detection_sens"))
        camSet("volume", "setspeakervolume.cgi", "volume_level", Proto.jsonField(menu, "volume_level"))
        camSet("mute", "setspeakermute.cgi", "volum_mute_enable", Proto.jsonField(menu, "volum_mute_enable"))
        camSet("edog", "setedogattr.cgi", "edog_on", Proto.jsonField(edog, "edog_on"))
        pr.optString("motion").takeIf { it.isNotEmpty() }?.let { orig["motion"] = if (prefs.fMotion) "1" else "0"; prefs.fMotion = it == "1"; notes += "모션 ${if (it == "1") "켬" else "끔"}" }
        pr.optString("motionRoi").takeIf { it.isNotEmpty() }?.let { orig["motionRoi"] = prefs.fMotionRoi; prefs.fMotionRoi = it; notes += "모션 영역 $it" }
        pr.optString("parkSpot").takeIf { it.isNotEmpty() }?.let { orig["parkSpot"] = if (prefs.fParkSpot) "1" else "0"; prefs.fParkSpot = it == "1" }
        prefs.fProfileOn = z.optString("name")
        prefs.fProfileOrig = orig.entries.joinToString(",") { "${it.key}=${it.value}" }
        touched()
        val msg = "${z.optString("name")} 프로필: ${notes.joinToString(", ")}"
        set { it.copy(profile = msg) }
        event("profile", "장소 프로필 적용 · ${z.optString("name")}", notes.joinToString(", "))
    }

    private fun restoreProfile() {
        val orig = prefs.fProfileOrig.split(',').mapNotNull { p -> p.split('=', limit = 2).takeIf { it.size == 2 }?.let { it[0] to it[1] } }.toMap()
        val notes = ArrayList<String>()
        var fail = false
        for ((k, v) in orig) {
            val (cgi, param) = when (k) {
                "parkSens" -> "setparkingsens.cgi" to "collision_detection_sens"
                "volume" -> "setspeakervolume.cgi" to "volume_level"
                "mute" -> "setspeakermute.cgi" to "volum_mute_enable"
                "edog" -> "setedogattr.cgi" to "edog_on"
                "motion" -> { prefs.fMotion = v == "1"; continue }
                "motionRoi" -> { prefs.fMotionRoi = v; continue }
                "parkSpot" -> { prefs.fParkSpot = v == "1"; continue }
                else -> continue
            }
            val r = setv(cgi, param, v, auto = false)
            if (!r.ok) fail = true
            notes += "$k=$v ${r.text}"
        }
        if (fail && orig.isNotEmpty()) { Bus.log("장소 프로필 되돌리기 일부 실패 — 다음에 다시: ${notes.joinToString()}"); return }
        val name = prefs.fProfileOn
        prefs.fProfileOn = ""; prefs.fProfileOrig = ""
        touched()
        set { it.copy(profile = null) }
        event("profile", "장소 프로필 해제 · $name", notes.joinToString(", "))
    }

    // ======================= 4차 3 집 도착 일괄 백업 =======================
    private fun charging() = runCatching { ctx.getSystemService(android.os.BatteryManager::class.java).isCharging }.getOrDefault(false)
    private fun today() = java.time.LocalDate.now().format(DateTimeFormatter.BASIC_ISO_DATE)

    private fun homeTick(parked: Boolean, lat: Double?, lon: Double?) {
        if (!prefs.fHomeBackup || homeRunning || !parked || prefs.fHomeDone == today()) return
        if (!FeatLogic.inZones(lat, lon, FeatLogic.parseZones(prefs.fHomeZones)) || !charging()) return
        bg.launch { homeBackup("집 도착") }
    }

    /** 오늘(아직 안 했으면 어제도) 주행 클립을 모두 받아 서버로(한도 무시). 끝나면 타임랩스(설정 시) */
    suspend fun homeBackup(why: String): String {
        if (!camOk) return "대시캠 미연결"
        if (homeRunning) return "이미 진행 중"
        homeRunning = true
        try {
            val days = setOf(today(), java.time.LocalDate.now().minusDays(1).format(DateTimeFormatter.BASIC_ISO_DATE)).filter { it > prefs.fHomeDone }
            set { it.copy(home = "목록 확인 중") }
            val all = listOf("4", "8").flatMap { code -> runCatching { api.fileList(code, 60) }.getOrDefault(emptyList()) }
                .filter { it.name.length > 10 && it.name.substring(2, 10) in days && it.name.startsWith("NO") }
            var fetch = 0; var up = 0
            val uploaded = ClipStore.list(ctx, 20_000).filter { it.uploaded }.map { it.file.name }.toHashSet()
            for (f in all) {
                if (f.name in uploaded) continue
                val local = clips().localFile(f.name)
                if (local.exists() && (f.size == null || local.length() == f.size)) { clips().requestUpload(listOf(f.name)); up++ }
                else { homeSet.add(f.name); clips().fetchNow(f); fetch++ }
            }
            prefs.fHomeDone = today()
            val msg = "$why: 받기 ${fetch}개 · 올리기 ${up}개(${days.joinToString()})"
            set { it.copy(home = msg) }
            event("home", "집 백업 시작", msg)
            if (prefs.fTimelapseAuto) bg.launch { delay(5_000); timelapse(java.time.LocalDate.now().toString()) }
            return msg
        } finally { homeRunning = false }
    }

    // ======================= 타임랩스 =======================
    /** day: yyyy-MM-dd. 그날 전방 주행 클립(폰에 있으면 파일, 없으면 대시캠)으로 만들어 서버에 올린다 */
    fun timelapse(day: String): String {
        if (tlRunning) return "이미 만드는 중"
        val d = day.replace("-", "")
        if (!Regex("^\\d{8}$").matches(d)) return "날짜 형식 오류"
        tlRunning = true
        bg.launch {
            try {
                set { it.copy(tl = "$day 클립 찾는 중") }
                val cam = if (camOk) runCatching { api.fileList("4", 60) }.getOrDefault(emptyList()).filter { it.name.startsWith("NO") && it.name.substring(2, 10) == d } else emptyList()
                val localOnly = ClipStore.list(ctx, 20_000).filter { it.kind == "NO" && it.cam == "F" && it.file.name.substring(2, 10) == d }.map { it.file }
                val byName = LinkedHashMap<String, Timelapse.Source>()
                for (f in cam) byName[f.name] = Timelapse.Source(f.name, clips().localFile(f.name).takeIf { it.exists() && (f.size == null || it.length() == f.size) }, f.url, f.size)
                for (f in localOnly) if (f.name !in byName) byName[f.name] = Timelapse.Source(f.name, f, null, f.length())
                val list = byName.values.sortedBy { it.name.substring(2) }
                if (list.isEmpty()) { set { it.copy(tl = "$day 주행 클립 없음(대시캠 연결 필요)") }; return@launch }
                val out = Timelapse(ctx, api).build(list, prefs.fTlEverySec.toInt()) { i, n, name ->
                    set { it.copy(tl = "$day 만드는 중 ${i + 1}/$n · ${name.substring(11, 17)}") }
                }
                if (out == null) { set { it.copy(tl = "$day 만들기 실패") }; return@launch }
                clips().uploadSide(out, out.name, "tl")
                set { it.copy(tl = "$day 완성 ${out.length() / 1_000_000}MB · 서버로 올리는 중") }
                event("timelapse", "타임랩스 완성", "$day · 클립 ${list.size}개 · ${out.length() / 1_000_000}MB")
            } catch (e: Exception) {
                set { it.copy(tl = "타임랩스 오류: ${e.message}") }
            } finally { tlRunning = false }
        }
        return "$day 타임랩스 만드는 중(클립 수에 따라 수 분)"
    }

    // ======================= 4차 5 가림본용 사람 상자 =======================
    /** 폰에 있는 클립에서 1초마다 사람 상자를 찾아 서버로({t:boxes}). 서버가 그 자리를 흐리게 한 720p 사본을 만든다 */
    fun blurScan(names: List<String>): String {
        val have = names.filter { clips().localFile(it).exists() }
        bg.launch {
            for (n in have) {
                val f = clips().localFile(n)
                val boxes = JSONArray()
                val mmr = android.media.MediaMetadataRetriever()
                try {
                    mmr.setDataSource(f.absolutePath)
                    val dur = mmr.extractMetadata(android.media.MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 60_000L
                    var t = 0L
                    while (t < dur && t < 120_000) {
                        val bmp = runCatching { mmr.getScaledFrameAtTime(t * 1000, android.media.MediaMetadataRetriever.OPTION_CLOSEST_SYNC, 960, 540) }.getOrNull()
                        if (bmp != null) {
                            for (h in detector.detect(bmp, 0.35f).filter { it.isPerson }) {
                                val pw = h.box.width() * .15f; val ph = h.box.height() * .1f   // 여유를 두고 넉넉히
                                boxes.put(JSONArray().put(t / 1000.0).put(((h.box.left - pw) / bmp.width).coerceIn(0f, 1f)).put(((h.box.top - ph) / bmp.height).coerceIn(0f, 1f))
                                    .put(((h.box.width() + 2 * pw) / bmp.width).coerceIn(0f, 1f)).put(((h.box.height() + 2 * ph) / bmp.height).coerceIn(0f, 1f)))
                            }
                            bmp.recycle()
                        }
                        t += 1000
                    }
                } catch (e: Exception) { Bus.log("가림 분석 실패 $n: ${e.message}") } finally { runCatching { mmr.release() } }
                send(JSONObject().put("t", "boxes").put("name", n).put("boxes", boxes))
                Bus.log("가림 분석 $n: 사람 상자 ${boxes.length()}개")
            }
        }
        return "폰에 있는 ${have.size}/${names.size}개 분석"
    }

    // ======================= 서버 원격 명령 =======================
    suspend fun onRemote(op: String, o: JSONObject): JSONObject? = when (op) {
        "snapshot" -> snapshot("원격")
        "live" -> if (!camOk) err() else JSONObject().put("ok", true).put("result", live(o.optBoolean("rear")))
        "clock" -> if (!camOk) err() else JSONObject().put("ok", true).put("result", syncClock(manual = true).also { r -> set { it.copy(clock = r) } })
        "adas" -> if (!camOk) err() else {
            val p = o.optString("profile")
            val r = when (p) {
                "highway", "city" -> applyProfile(p).also { appliedProfile = p; set { s -> s.copy(adasProfile = "${profileName(p)}(수동) · $it") } }
                "restore" -> restoreAdas().also { appliedProfile = null; adas.reset(); set { s -> s.copy(adasProfile = null) } }
                else -> null
            }
            if (r == null) JSONObject().put("ok", false).put("error", "프로필: highway | city | restore")
            else JSONObject().put("ok", true).put("result", r)
        }
        "parking" -> if (!camOk) err() else JSONObject().put("ok", true).put("result", applyParking().also { r -> set { it.copy(parkGuard = r) } })
        "quiet" -> if (!camOk) err() else {
            val on = o.optBoolean("on")
            val r = setv("setspeakermute.cgi", "volum_mute_enable", if (on) "1" else "0", auto = false)
            if (r.ok) { prefs.fQuietApplied = on; manualQuiet = on; set { it.copy(quiet = on) } }
            JSONObject().put("ok", r.ok).put("result", r.text)
        }
        "preserve" -> JSONObject().put("ok", true).put("result", preserve("원격"))
        "record" -> if (!camOk) err() else JSONObject().put("ok", true).put("result", restartRecording())
        "edog" -> if (!camOk) err() else JSONObject().put("ok", true).put("result", setEdog(o.optString("key"), o.optBoolean("on")))
        "restore" -> if (!camOk) err() else JSONObject().put("ok", true).put("result", restore(o.optJSONArray("items") ?: JSONArray()))
        "cfgbackup" -> if (!camOk) err() else JSONObject().put("ok", true).put("result", cfgBackup("manual"))
        "sostest" -> JSONObject().put("ok", true).put("result", sosTest())
        "verify" -> if (!camOk) err() else JSONObject().put("ok", true).put("result", verifyAll())
        "unblock" -> JSONObject().put("ok", true).put("result", unblock(o.optString("item")))
        "homebackup" -> if (!camOk) err() else JSONObject().put("ok", true).put("result", homeBackup("원격"))
        "timelapse" -> JSONObject().put("ok", true).put("result", timelapse(o.optString("day")))
        "blurscan" -> {
            val a = o.optJSONArray("names") ?: JSONArray()
            JSONObject().put("ok", true).put("result", blurScan((0 until a.length()).map { a.getString(it) }.filter { Proto.clipEpochSec(it) != null }.take(12)))
        }
        else -> null
    }

    private fun err() = JSONObject().put("ok", false).put("error", "대시캠 미연결 또는 페어링 전")
}
