package app.withpic.dashpic

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Base64
import kotlinx.coroutines.delay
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

    private fun set(f: (FeatState) -> FeatState) = Bus.set { it.copy(feat = f(it.feat)) }
    private val camOk get() = links.camHttp != null && prefs.camToken.isNotEmpty()
    private fun ok(body: String?) = Proto.resultCode(body) == Proto.RC_OK

    /** 서버에 기능 상태·사건 보고(관리 UI 알림·상태 표시) */
    private fun event(kind: String, title: String, detail: String = "", level: String = "info", silent: Boolean = true) {
        Bus.log("[$kind] $title ${detail.take(160)}")
        send(JSONObject().put("t", "feature").put("kind", kind).put("title", title).put("detail", detail)
            .put("level", level).put("silent", silent).put("ts", System.currentTimeMillis() / 1000))
    }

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
        val stoppedMs = park.feed(kmh, now)
        val parked = stoppedMs != null && stoppedMs >= 180_000
        val st = Bus.state.value.feat
        if (parked != st.parked) {
            set { it.copy(parked = parked, parkedSince = if (parked) now - stoppedMs!! else 0, parkGuard = if (parked) it.parkGuard else null) }
            if (!parked) { guardedSession = 0; lastAutoSnap = 0 }
        }
        if (!camOk) { lastCamLink = null; return }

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
            val r = api.call("setspeakermute.cgi", listOf("volum_mute_enable" to if (wantQuiet) "1" else "0"))
            if (ok(r)) {
                prefs.fQuietApplied = wantQuiet
                event("quiet", if (wantQuiet) "조용한 모드 켬(대시캠 음소거)" else "조용한 모드 끔(소리 복구)")
            } else Bus.log("조용한 모드 전환 실패: ${r?.take(100)}")
        }
        set { it.copy(quiet = prefs.fQuietApplied) }

        // 1 충격 즉시 확보: 충격·주차 녹화 개수가 늘면 바로 목록을 훑어 받기 시작(텔레메트리 주기를 기다리지 않음)
        val tel = Bus.state.value.telemetryFull
        val cnt = FeatLogic.counts(tel["getfilecount"]).let { m -> listOf("1", "2", "6").sumOf { m[it] ?: 0 } }
        if (lastEventCount in 0 until cnt) {
            event("impact", "새 충격·주차 녹화 감지", "대시캠에서 바로 받기 시작")
            runCatching { clips().sweepWithList() }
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

        // 11 주차 중 주기 스냅샷으로 사람 감지
        val every = prefs.fPersonSnapSec * 1000
        if (parked && every > 0 && now - lastAutoSnap >= every) {
            lastAutoSnap = now
            snapshot("주차 감시", personAlertOnly = true)
        }
    }

    private fun reportState() {
        val f = Bus.state.value.feat
        val o = JSONObject().put("t", "featstate").put("parked", f.parked).put("adas", f.adasProfile ?: JSONObject.NULL)
            .put("quiet", f.quiet).put("clock", f.clock ?: JSONObject.NULL).put("parkGuard", f.parkGuard ?: JSONObject.NULL)
            .put("tpms", JSONArray(f.tpms.map { JSONObject().put("pos", it.pos).put("press", it.press ?: JSONObject.NULL).put("temp", it.temp ?: JSONObject.NULL) }))
            .put("tpmsWarn", f.tpmsWarn ?: JSONObject.NULL).put("sd", f.sd ?: JSONObject.NULL).put("detector", f.detector)
        val key = o.toString()
        if (key != lastFeatSent) { lastFeatSent = key; send(o) }
    }

    // ======================= 6 시계 =======================
    fun syncClock(manual: Boolean): String {
        val body = api.call("getsystime.cgi")
        val cam = FeatLogic.parseCamTime(body) ?: return "대시캠 시각을 읽지 못함: ${body?.take(80) ?: "응답 없음"}"
        val diff = cam - System.currentTimeMillis()
        if (!FeatLogic.clockAction(diff, manual)) {
            return if (kotlin.math.abs(diff) <= 5_000) "맞음(차이 ${diff / 1000}초)"
            else "차이가 커서(${diff / 3600_000}시간) 자동으로 바꾸지 않음 — '지금 맞추기'를 누르세요"
        }
        val arg = FeatLogic.camTimeArg(System.currentTimeMillis())
        val r = api.call("setsystime.cgi", listOf("time" to arg))
        if (!ok(r)) return "맞추기 실패: ${r?.take(80) ?: "응답 없음"}"
        val after = FeatLogic.parseCamTime(api.call("getsystime.cgi"))?.let { (it - System.currentTimeMillis()) / 1000 }
        val msg = "맞춤: ${diff / 1000}초 차이 → ${after ?: "?"}초"
        event("clock", "대시캠 시계 맞춤", msg)
        return msg
    }

    // ======================= 4 주차 감시 =======================
    fun applyParking(): String {
        val notes = ArrayList<String>()
        val wire = api.call("getparkingwire.cgi")
        notes += "상시전원선 ${Proto.jsonField(wire ?: "", "parkingwire").ifEmpty { wire?.take(40) ?: "?" }}"
        api.call("setparkingenable.cgi", listOf("collision_detection_enable" to "1")).let { notes += "주차 충격 감지 켬 ${Proto.rcText(Proto.resultCode(it))}" }
        prefs.fParkSens.takeIf { it.isNotBlank() }?.let { v ->
            api.call("setparkingsens.cgi", listOf("collision_detection_sens" to v)).let { notes += "감도 $v ${Proto.rcText(Proto.resultCode(it))}" }
        }
        prefs.fParkVoltage.takeIf { it.isNotBlank() }?.let { v ->
            api.call("setvoltagethreshold.cgi", listOf("voltage_threshold" to v)).let { notes += "차단 전압 $v ${Proto.rcText(Proto.resultCode(it))}" }
        }
        return notes.joinToString(" · ")
    }

    // ======================= 5 ADAS =======================
    fun profileName(p: String) = when (p) { "highway" -> "고속도로"; "city" -> "시내"; else -> p }

    private fun setAdas(ch: Map<String, String>): String {
        if (ch.isEmpty()) return "바꿀 항목 없음"
        val res = ch.map { (k, v) ->
            val r = api.call("setadasattr.cgi", listOf(k to v))
            "$k=$v ${if (ok(r)) "OK" else Proto.rcText(Proto.resultCode(r))}"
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
    suspend fun snapshot(source: String, personAlertOnly: Boolean = false): JSONObject {
        if (!camOk) return JSONObject().put("ok", false).put("error", "대시캠 미연결 또는 페어링 전")
        if (!snapLock.tryLock()) return JSONObject().put("ok", false).put("error", "이미 촬영 중")
        try {
            set { it.copy(snapping = "촬영 요청") }
            val before = FeatLogic.counts(api.call("getfilecount.cgi"))
            val pr = api.call("photo.cgi")
            val photos = ArrayList<Proto.CamFile>()
            if (ok(pr)) {
                set { it.copy(snapping = "사진 저장 대기") }
                for (i in 0 until 8) {
                    delay(1500)
                    val grown = FeatLogic.grown(before, FeatLogic.counts(api.call("getfilecount.cgi")))
                    if (grown.isEmpty()) continue
                    for (code in grown) {
                        val files = api.fileList(code, maxPages = 20).filter { FeatLogic.isPhoto(it.name) }
                        val newest = files.maxOfOrNull { it.name.filter(Char::isDigit) } ?: continue
                        photos += files.filter { it.name.filter(Char::isDigit) == newest }
                            .ifEmpty { files.sortedByDescending { it.name }.take(2) }
                    }
                    if (photos.isNotEmpty()) break
                }
            } else Bus.log("photo.cgi 응답: ${pr?.take(120) ?: "없음"}")
            val images = ArrayList<Pair<ByteArray, String>>()
            set { it.copy(snapping = "사진 받는 중") }
            for (p in photos.distinctBy { it.url }.take(2)) {
                api.range(p.url, 0, null)?.takeIf { it.size > 1000 }?.let { images += it to (if (p.rear || p.name.contains("R.")) "후방" else "전방") + " 사진" }
            }
            if (images.isEmpty() && !personAlertOnly) {
                // 대체: 가장 최근 주행 클립의 썸네일(.THM, A810 실측 JPEG)
                val recent = clips().albumAll(false).first.filter { it.name.startsWith("NO") }.sortedByDescending { it.name.substring(2) }
                for (f in listOfNotNull(recent.firstOrNull { !it.rear }, recent.firstOrNull { it.rear })) {
                    api.range(Proto.thumbUrl(f), 0, null)?.takeIf { it.size > 500 }?.let { images += it to "${if (f.rear) "후방" else "전방"} 최근 클립 썸네일(${f.name.substring(11, 17)})" }
                }
            }
            if (images.isEmpty()) {
                val why = if (ok(pr)) "대시캠이 사진을 만들지 않았거나 목록에 나오지 않음" else "photo.cgi 거부: ${Proto.rcText(Proto.resultCode(pr))}"
                return JSONObject().put("ok", false).put("error", why)
            }
            val out = JSONArray()
            for ((bytes, note) in images) {
                val info = analyzeAndSend(bytes, source, note, personAlertOnly) ?: continue
                out.put(JSONObject().put("file", info.file).put("persons", info.persons).put("note", info.note))
            }
            return JSONObject().put("ok", true).put("images", out)
        } finally {
            set { it.copy(snapping = null) }
            snapLock.unlock()
        }
    }

    private fun decode(bytes: ByteArray, maxW: Int = 1600): Bitmap? {
        val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, o)
        if (o.outWidth <= 0) return null
        var s = 1
        while (o.outWidth / (s * 2) >= maxW) s *= 2
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = s })
    }

    private fun analyzeAndSend(bytes: ByteArray, source: String, note: String, personOnly: Boolean): SnapInfo? {
        val bmp = decode(bytes) ?: return null
        return sendImage(bmp, source, note, personOnly).also { bmp.recycle() }
    }

    /** 감지 → (사람 있으면 상자 그림) → 폰에 저장 → 서버로 */
    private fun sendImage(bmp: Bitmap, source: String, note: String, personOnly: Boolean, clip: String? = null): SnapInfo? {
        val hits = detector.detect(bmp, prefs.fPersonScore / 100f)
        set { it.copy(detector = detector.status) }
        if (personOnly && hits.isEmpty()) return null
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
        val info = SnapInfo(File(snapDir, name).absolutePath, ts / 1000, source, hits.size, (best * 100).toInt(), note)
        set { f -> f.copy(snap = if (source == "사람 감지(클립)") f.snap ?: info else info,
            persons = if (hits.isNotEmpty()) (listOf(info) + f.persons).take(30) else f.persons) }
        send(JSONObject().put("t", "snap").put("ts", ts / 1000).put("source", source).put("note", note)
            .put("persons", hits.size).put("score", (best * 100).toInt()).put("clip", clip ?: JSONObject.NULL)
            .put("jpg", Base64.encodeToString(jpg, Base64.NO_WRAP)))
        if (hits.isNotEmpty()) Bus.log("사람 감지 ${hits.size}명(최고 ${(best * 100).toInt()}%) — $source $note")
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
        if (!prefs.fPersonClips) return
        val k = f.name.take(2)
        if (k != "EV" && k != "PA") return
        val r = detector.scanVideo(f, prefs.fPersonScore / 100f) ?: return
        val (frame, _) = r
        sendImage(frame, "사람 감지(클립)", "${if (k == "EV") "충격" else "주차"} 클립 ${f.name}", personOnly = true, clip = f.name)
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
            val r = api.call("setspeakermute.cgi", listOf("volum_mute_enable" to if (on) "1" else "0"))
            if (ok(r)) { prefs.fQuietApplied = on; manualQuiet = on; set { it.copy(quiet = on) } }
            JSONObject().put("ok", ok(r)).put("result", Proto.rcText(Proto.resultCode(r)))
        }
        else -> null
    }

    private fun err() = JSONObject().put("ok", false).put("error", "대시캠 미연결 또는 페어링 전")
}
