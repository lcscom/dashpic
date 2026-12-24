package app.withpic.dashpic

import java.time.LocalDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * 기능 판단 로직(안드로이드·org.json 없이 단위 테스트 가능).
 * 명령·매개변수 이름은 공식 앱 디컴파일(HisiCommand.java) 기준:
 *  setsystime -time=yyyyMMddHHmmss(폰 현지 시각), setadasattr -<키>=<값>(키 하나씩),
 *  setspeakermute -volum_mute_enable, setparkingenable -collision_detection_enable,
 *  setparkingsens -collision_detection_sens, setvoltagethreshold -voltage_threshold,
 *  delete -path -name, sdcommand -format=1, photo(매개변수 없음)
 */
object FeatLogic {

    // ---------- 6 시계 ----------
    private val CAM_FMT = DateTimeFormatter.ofPattern("yyyyMMddHHmmss")

    /** 폰 현지 시각을 대시캠 setsystime 형식으로(공식 앱과 같은 방식) */
    fun camTimeArg(epochMs: Long, zone: ZoneId = ZoneId.systemDefault()): String =
        LocalDateTime.ofInstant(java.time.Instant.ofEpochMilli(epochMs), zone).format(CAM_FMT)

    /**
     * getsystime 응답에서 시각(epoch ms). 형식을 모르는 펌웨어가 있어 여러 꼴을 받는다:
     * 14자리(yyyyMMddHHmmss), "yyyy-MM-dd HH:mm:ss"/"yyyy/MM/dd HH:mm:ss", 10자리 epoch 초.
     */
    fun parseCamTime(body: String?, zone: ZoneId = ZoneId.systemDefault()): Long? {
        val b = body ?: return null
        Regex("(?<!\\d)(20\\d{2})[-/.]?(\\d{2})[-/.]?(\\d{2})[ T_-]?(\\d{2}):?(\\d{2}):?(\\d{2})(?!\\d)").find(b)?.let { m ->
            val g = m.groupValues
            return runCatching {
                LocalDateTime.of(g[1].toInt(), g[2].toInt(), g[3].toInt(), g[4].toInt(), g[5].toInt(), g[6].toInt())
                    .atZone(zone).toInstant().toEpochMilli()
            }.getOrNull()
        }
        Regex("(?<!\\d)(1[6-9]\\d{8})(?!\\d)").find(b)?.let { return it.groupValues[1].toLong() * 1000 }
        return null
    }

    /** 맞춰야 하는지(5초 넘게 차이, 단 하루 넘게 차이 나면 시각 해석이 틀렸을 수 있어 사람이 누를 때만) */
    fun clockAction(diffMs: Long, manual: Boolean): Boolean =
        kotlin.math.abs(diffMs) > 5_000 && (manual || kotlin.math.abs(diffMs) < 2 * 86_400_000L)

    /**
     * 맞춘 직후에도 차이가 거의 그대로면(15초 안) 대시캠이 시각을 '다른 기준'으로 답하는 것이다(A810: 화면·파일 이름은 맞는데 getsystime만 8시간 다름).
     * 그 차이를 기준값으로 기억해 다음부터 빼고 비교한다. 차이가 10분도 안 되면 진짜 못 맞춘 것이므로 기억하지 않는다.
     */
    fun learnClockOffset(beforeMs: Long, afterMs: Long): Long? =
        if (kotlin.math.abs(afterMs) >= 600_000 && kotlin.math.abs(afterMs - beforeMs) <= 15_000) afterMs else null

    /** 기억한 기준값을 뺀 실제 차이. 기준값과 1분 넘게 다르면 기준값이 틀린 것이므로 그대로 둔다 */
    fun clockDiff(rawMs: Long, offsetMs: Long): Long =
        if (offsetMs != 0L && kotlin.math.abs(rawMs - offsetMs) <= 60_000) 0L else rawMs

    // ---------- 5·11 ADAS ----------
    /** 응답에서 0/1 값인 ADAS 항목만(켬·끔을 바꿀 수 있는 것) */
    fun adasSwitches(result: String?): Map<String, String> =
        Regex("\"(adas_[a-z_]+)\"\\s*:\\s*\"?([01])\"?").findAll(result ?: "").associate { it.groupValues[1] to it.groupValues[2] }

    val HIGHWAY = mapOf("adas_lane_departure" to "1", "adas_limber_crash" to "1", "adas_limber_launch" to "0", "adas_nonmotor_vehicle" to "0")
    val CITY = mapOf("adas_lane_departure" to "0", "adas_limber_crash" to "1", "adas_limber_launch" to "1", "adas_people_crash" to "1", "adas_nonmotor_vehicle" to "1")

    /** 프로필에 사람 경고 설정을 덧붙인다(on/off면 항상 그 값) */
    fun withPeople(profile: Map<String, String>, people: String): Map<String, String> = when (people) {
        "on" -> profile + ("adas_people_crash" to "1")
        "off" -> profile + ("adas_people_crash" to "0")
        else -> profile
    }

    /** 바꿔야 할 키만(대시캠에 있고 값이 다른 것) */
    fun adasChanges(current: Map<String, String>, want: Map<String, String>): Map<String, String> =
        want.filter { (k, v) -> current[k] != null && current[k] != v }

    fun encodeKv(m: Map<String, String>) = m.entries.joinToString(",") { "${it.key}=${it.value}" }
    fun decodeKv(s: String): Map<String, String> =
        s.split(',').mapNotNull { p -> p.split('=', limit = 2).takeIf { it.size == 2 && it[0].startsWith("adas_") }?.let { it[0] to it[1] } }.toMap()

    /**
     * 속도 기록으로 프로필 결정. 고속 기준 이상이 60초 계속되면 highway, 시내 기준 미만(정차 제외 5km/h 이상)이 120초 계속되면 city.
     * 그 사이면 지금 프로필 유지.
     */
    class AdasTracker(private val highKmh: () -> Long, private val cityKmh: () -> Long) {
        private var highSince: Long? = null
        private var citySince: Long? = null
        var profile: String? = null; private set
        fun feed(kmh: Double?, nowMs: Long): String? {
            if (kmh == null) return profile
            if (kmh >= highKmh()) { if (highSince == null) highSince = nowMs } else highSince = null
            if (kmh >= 5 && kmh < cityKmh()) { if (citySince == null) citySince = nowMs } else if (kmh >= cityKmh()) citySince = null
            val h = highSince; val c = citySince
            if (h != null && nowMs - h >= 60_000) profile = "highway"
            else if (c != null && nowMs - c >= 120_000) profile = "city"
            return profile
        }
        fun reset() { highSince = null; citySince = null; profile = null }
    }

    // ---------- 4 주차 판단 ----------
    /** 정차 판정: 최근(30초 안) 속도가 3km/h 미만인 상태가 since부터 이어짐. 속도를 모르면 판단하지 않음(null) */
    class ParkTracker {
        var stoppedSince: Long? = null; private set
        fun feed(kmh: Double?, nowMs: Long): Long? {
            if (kmh == null) return null
            if (kmh < 3) { if (stoppedSince == null) stoppedSince = nowMs } else stoppedSince = null
            return stoppedSince?.let { nowMs - it } ?: 0
        }
    }

    // ---------- 9 조용한 모드 ----------
    /** start~end 시(자정 넘김 허용). 같으면 시간 조건 없음(false) */
    fun inHours(hour: Int, start: Int, end: Int): Boolean = when {
        start == end -> false
        start < end -> hour in start until end
        else -> hour >= start || hour < end
    }

    data class Zone(val lat: Double, val lon: Double, val r: Double)
    fun parseZones(s: String): List<Zone> = s.split(';').mapNotNull { p ->
        val a = p.split(',').mapNotNull { it.trim().toDoubleOrNull() }
        if (a.size == 3 && a[2] > 0) Zone(a[0], a[1], a[2]) else null
    }

    fun distM(lat1: Double, lon1: Double, lat2: Double, lon2: Double): Double {
        val r = 6_371_000.0
        val dLat = Math.toRadians(lat2 - lat1); val dLon = Math.toRadians(lon2 - lon1)
        val a = sin(dLat / 2).pow(2) + cos(Math.toRadians(lat1)) * cos(Math.toRadians(lat2)) * sin(dLon / 2).pow(2)
        return 2 * r * asin(sqrt(a))
    }

    fun inZones(lat: Double?, lon: Double?, zones: List<Zone>): Boolean =
        lat != null && lon != null && zones.any { distM(lat, lon, it.lat, it.lon) <= it.r }

    // ---------- 8 TPMS ----------
    data class Tire(val pos: String, val press: Double?, val temp: Double?, val id: String)

    /**
     * gettpmsinfo 응답 해석. 펌웨어마다 키 이름이 달라서 "press"/"temp"/"id"가 들어간 키를 위치(fl·fr·rl·rr 또는 숫자)로 묶는다.
     * ID가 모두 비었거나 0이면 센서가 없는 것으로 본다(빈 목록).
     */
    fun parseTpms(body: String?): List<Tire> {
        val b = body ?: return emptyList()
        val kv = Regex("\"([A-Za-z0-9_]+)\"\\s*:\\s*\"?([-0-9.A-Fa-f]*)\"?").findAll(b).associate { it.groupValues[1].lowercase() to it.groupValues[2] }
        val pos = Regex("(?:^|_)(lf|rf|lr|rr|fl|fr|rl|[0-9])$")
        val tires = LinkedHashMap<String, Triple<Double?, Double?, String>>()
        for ((k, v) in kv) {
            val p = pos.find(k)?.groupValues?.get(1) ?: continue
            val cur = tires[p] ?: Triple(null, null, "")
            tires[p] = when {
                "press" in k -> cur.copy(first = v.toDoubleOrNull())
                "temp" in k -> cur.copy(second = v.toDoubleOrNull())
                "id" in k -> cur.copy(third = v)
                else -> cur
            }
        }
        val out = tires.map { (p, t) -> Tire(p, t.first, t.second, t.third) }
        return if (out.none { it.id.isNotBlank() && it.id.trim('0').isNotEmpty() }) emptyList() else out
    }

    fun tpmsWarn(t: List<Tire>, low: Long, high: Long, temp: Long): String? {
        val msgs = t.mapNotNull { x ->
            when {
                x.press != null && x.press > 0 && x.press < low -> "${x.pos} 공기압 낮음 ${x.press.toInt()}kPa"
                x.press != null && x.press > high -> "${x.pos} 공기압 높음 ${x.press.toInt()}kPa"
                x.temp != null && x.temp > temp -> "${x.pos} 온도 높음 ${x.temp.toInt()}℃"
                else -> null
            }
        }
        return msgs.takeIf { it.isNotEmpty() }?.joinToString(", ")
    }

    // ---------- 2 스냅샷: 새로 생긴 파일 찾기 ----------
    /** getfilecount 응답 → 종류 코드별 개수 */
    fun counts(body: String?): Map<String, Int> =
        Regex("\\{\\s*\"type\"\\s*:\\s*\"?(\\d+)\"?\\s*,\\s*\"count\"\\s*:\\s*\"?(\\d+)\"?").findAll(body ?: "")
            .associate { it.groupValues[1] to (it.groupValues[2].toIntOrNull() ?: 0) }

    /** 개수가 늘어난 종류 코드(0 = 전체 합계는 뺀다) */
    fun grown(before: Map<String, Int>, after: Map<String, Int>): List<String> =
        after.filter { (k, v) -> k != "0" && v > (before[k] ?: 0) }.keys.sortedBy { it.toIntOrNull() ?: 99 }

    fun isPhoto(name: String) = name.endsWith(".JPG", true) || name.endsWith(".JPEG", true)

    // ---------- 7 SD ----------
    /** getsdstate 응답에서 용량(MB 단위로 보이는 total·free/used 키). 못 찾으면 null */
    fun sdUsage(body: String?): Pair<Long, Long>? {
        val kv = Regex("\"([A-Za-z_]+)\"\\s*:\\s*\"?(\\d+)\"?").findAll(body ?: "").associate { it.groupValues[1].lowercase() to it.groupValues[2].toLong() }
        val total = kv.entries.firstOrNull { "total" in it.key || "capacity" in it.key }?.value ?: return null
        val free = kv.entries.firstOrNull { "free" in it.key || "remain" in it.key || "left" in it.key }?.value
        val used = kv.entries.firstOrNull { "used" in it.key }?.value
        val u = used ?: free?.let { total - it } ?: return null
        return if (total > 0) u.coerceIn(0, total) to total else null
    }

    // ================= 2차 =================

    /** 클립 이름(NO20261218-174005-…)의 녹화 시작 시각(대시캠 시계 = 폰 현지 시각 기준) → epoch 초 */
    fun clipEpoch(name: String, zone: ZoneId = ZoneId.systemDefault()): Long? = runCatching {
        LocalDateTime.parse(name.substring(2, 17), DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss")).atZone(zone).toEpochSecond()
    }.getOrNull()

    /** 1 녹화 멈춤 판단: 주행 3분 이상인데 최신 녹화 시작이 3분 넘게 지남 */
    fun recStalled(movingForSec: Long, newestStart: Long?, nowSec: Long): Boolean =
        movingForSec >= 180 && newestStart != null && nowSec - newestStart > 180

    /** 4 복원: 설정 키 → 그 값을 쓰는 대시캠 명령(공식 앱 HisiCommand 매개변수 이름). 모르는 키는 null */
    fun restoreCgi(key: String): String? = when {
        !Regex("^[A-Za-z_]{1,40}$").matches(key) -> null
        key.startsWith("adas_") -> "setadasattr.cgi"
        key.startsWith("edog_") -> "setedogattr.cgi"
        else -> mapOf(
            "collision_detection_enable" to "setparkingenable.cgi",
            "collision_detection_sens" to "setparkingsens.cgi", "collision_response_strategy" to "setparkingsens.cgi",
            "nomove_autoshutdown_time" to "setparkingsens.cgi",
            "voltage_threshold" to "setvoltagethreshold.cgi",
            "volume_level" to "setspeakervolume.cgi", "volum_mute_enable" to "setspeakermute.cgi",
            "speedUnit" to "setspeedunit.cgi",
            "emergency_video_enable" to "setemergencyenable.cgi", "emergency_video_sens" to "setemergencysens.cgi",
            "parking_activity_enable" to "setparkingactivityenable.cgi", "parking_activity_sens" to "setparkingactivitysens.cgi",
            "parking_light_enable" to "setparkinglightenable.cgi",
        )[key]
    }

    /** 0/1 스위치 값(접두어로 고름) — 단속 안내 edog_* 등 */
    fun switches(prefix: String, body: String?): Map<String, String> =
        Regex("\"(" + Regex.escape(prefix) + "[a-z_]+)\"\\s*:\\s*\"?([01])\"?").findAll(body ?: "").associate { it.groupValues[1] to it.groupValues[2] }

    // ---------- 5 접근 감시 ----------
    /** 차량이 화면 아래쪽(내 차 쪽)에 크게 잡힘: 아래 끝이 높이의 2/3 아래 + 면적 10% 이상 */
    fun nearVehicle(left: Float, top: Float, right: Float, bottom: Float, w: Int, h: Int): Boolean =
        w > 0 && h > 0 && bottom > h * 2f / 3 && (right - left) * (bottom - top) >= 0.10f * w * h

    data class Seen(val ts: Long, val cx: Float, val cy: Float)
    /** 같은 자리(화면 비율 0.15 안)에 10분 안 2번 이상 잡혔던 사람 → 이번이 3번째면 반복 접근 */
    fun isRepeat(history: List<Seen>, now: Long, cx: Float, cy: Float): Boolean =
        history.count { now - it.ts <= 600 && kotlin.math.hypot(it.cx - cx, it.cy - cy) <= 0.15f } >= 2

    /** 밤(19시~6시)에는 확신도 기준을 10%p 낮춘다(어두워 점수가 낮게 나옴) */
    fun nightScore(base: Float, hour: Int): Float = if (hour >= 19 || hour < 6) (base - 0.10f).coerceAtLeast(0.2f) else base

    // ---------- 8 전압 ----------
    /** 전원 상태 응답에서 전압(V). "volt"가 들어간 키의 숫자, 100 넘으면 mV로 본다 */
    fun voltage(body: String?): Double? {
        val m = Regex("\"[A-Za-z_]*volt[A-Za-z_]*\"\\s*:\\s*\"?(\\d+(?:\\.\\d+)?)\"?", RegexOption.IGNORE_CASE).find(body ?: "") ?: return null
        val v = m.groupValues[1].toDoubleOrNull() ?: return null
        val volts = if (v > 100) v / 1000 else v
        return volts.takeIf { it in 5.0..30.0 }
    }

    // ---------- 9 대시캠 GPS ----------
    data class Pt(val ts: Long, val lat: Double, val lon: Double, val kmh: Double?, val bearing: Double?)

    /** NMEA RMC($GPRMC/$GNRMC) 한 줄 → 점(유효 A만) */
    fun parseRmc(line: String): Pt? {
        val f = line.trim().substringBefore('*').split(',')
        if (f.size < 10 || !(f[0].endsWith("RMC")) || f[2] != "A") return null
        fun deg(v: String, hemi: String, d: Int): Double? {
            if (v.length < d + 2) return null
            val x = v.substring(0, d).toDoubleOrNull() ?: return null
            val mm = v.substring(d).toDoubleOrNull() ?: return null
            val r = x + mm / 60
            return if (hemi == "S" || hemi == "W") -r else r
        }
        val lat = deg(f[3], f[4], 2) ?: return null
        val lon = deg(f[5], f[6], 3) ?: return null
        val t = f[1]; val d = f[9]
        if (t.length < 6 || d.length != 6) return null
        val ts = runCatching {
            LocalDateTime.of(2000 + d.substring(4, 6).toInt(), d.substring(2, 4).toInt(), d.substring(0, 2).toInt(),
                t.substring(0, 2).toInt(), t.substring(2, 4).toInt(), t.substring(4, 6).toInt()).atZone(java.time.ZoneOffset.UTC).toEpochSecond()
        }.getOrNull() ?: return null
        return Pt(ts, lat, lon, f[7].toDoubleOrNull()?.let { it * 1.852 }, f[8].toDoubleOrNull())
    }

    /** getgpsfilelist 응답에서 GPS 기록 파일 경로들 */
    fun gpsFiles(body: String?): List<String> =
        Regex("\"((?:\\\\?/)[^\"]{1,200}\\.(?:txt|TXT|gps|GPS|nmea|NMEA|log|LOG))\"").findAll(body ?: "").map { it.groupValues[1].replace("\\/", "/") }.distinct().toList()

    // ================= 3차: 모션 =================
    /** 감시 영역(M2): all | bottom(아래 절반) | center(가운데 1/2) | left | right */
    fun inRoi(roi: String, x: Int, y: Int, w: Int, h: Int): Boolean = when (roi) {
        "bottom" -> y >= h / 2
        "center" -> x >= w / 4 && x < w * 3 / 4 && y >= h / 4 && y < h * 3 / 4
        "left" -> x < w / 2
        "right" -> x >= w / 2
        else -> true
    }
    fun roiName(roi: String) = when (roi) { "bottom" -> "아래 절반"; "center" -> "가운데"; "left" -> "왼쪽"; "right" -> "오른쪽"; else -> "전체" }

    /**
     * M1·M3 화면 변화 비율(0~1). 작은 흑백 그림(w×h 밝기 0~255) 두 장을 칸마다 비교한다.
     * 조명 보정: 영역 안 평균 밝기 차이를 먼저 빼서 구름·가로등·전조등처럼 화면 전체가 밝아지거나 어두워진 것은 무시.
     */
    fun motionRatio(prev: IntArray, cur: IntArray, w: Int, h: Int, roi: String, thr: Int = 25): Double {
        if (prev.size != w * h || cur.size != w * h) return 0.0
        var n = 0; var sum = 0L
        for (y in 0 until h) for (x in 0 until w) if (inRoi(roi, x, y, w, h)) { val i = y * w + x; sum += cur[i] - prev[i]; n++ }
        if (n == 0) return 0.0
        val shift = (sum / n).toInt()
        var changed = 0
        for (y in 0 until h) for (x in 0 until w) if (inRoi(roi, x, y, w, h)) { val i = y * w + x; if (kotlin.math.abs(cur[i] - prev[i] - shift) > thr) changed++ }
        return changed.toDouble() / n
    }

    /** 감지 상자 중심이 감시 영역 안인가(비율 좌표) */
    fun boxInRoi(roi: String, cx: Float, cy: Float): Boolean = inRoi(roi, (cx * 1000).toInt(), (cy * 1000).toInt(), 1000, 1000)

    /**
     * M4 배회: 같은 자리(화면 비율 0.15 안)에 사람이 끊기지 않고(직전 확인과 maxGapSec 안) 잡힌 시간.
     * feed는 이번에 잡힌 사람마다 부르고, 이어진 시간(초)을 돌려준다.
     */
    class LoiterTracker(private val maxGapSec: Long = 120) {
        private data class C(var first: Long, var last: Long, var cx: Float, var cy: Float)
        private val cs = ArrayList<C>()
        fun feed(ts: Long, cx: Float, cy: Float): Long {
            cs.removeAll { ts - it.last > maxGapSec }
            val c = cs.firstOrNull { kotlin.math.hypot(it.cx - cx, it.cy - cy) <= 0.15f }
                ?: C(ts, ts, cx, cy).also { cs += it }
            c.last = ts; c.cx = (c.cx + cx) / 2; c.cy = (c.cy + cy) / 2
            return ts - c.first
        }
        fun clear() = cs.clear()
    }

    // ======================= 5차 1 명령 검증표 =======================
    enum class Verdict { VERIFIED, UNCONFIRMED, MISMATCH, REJECTED }

    /** 설정 키를 다시 읽을 대시캠 명령(공식 앱 응답 구조 기준). 앞의 것부터 찾아 본다 */
    fun readBackSources(key: String): List<String> = when {
        key.startsWith("adas_") -> listOf("getadasattr.cgi")
        key.startsWith("edog_") -> listOf("getedogattr.cgi")
        key.startsWith("collision_") || key.startsWith("nomove_") || key.startsWith("parking_") || key == "voltage_threshold" ->
            listOf("getparkingattr.cgi", "getAllMenu.cgi")
        else -> listOf("getAllMenu.cgi")
    }

    /** 응답 JSON 문자열에서 키의 값(문자열·숫자 모두). 없으면 null */
    fun fieldOf(body: String?, key: String): String? =
        Regex("\"" + Regex.escape(key) + "\"\\s*:\\s*\"?([^\",}\\s]*)\"?").find(body ?: "")?.groupValues?.get(1)

    private fun same(a: String, b: String): Boolean {
        val x = a.trim().toDoubleOrNull(); val y = b.trim().toDoubleOrNull()
        return if (x != null && y != null) x == y else a.trim().equals(b.trim(), ignoreCase = true)
    }

    /** 다시 읽은 값으로 판정: 값이 같으면 확인됨, 다르면 적용 안 됨, 키를 못 찾으면 확인 불가 */
    fun readBack(key: String, want: String, bodies: List<String?>): Verdict {
        for (b in bodies) { val v = fieldOf(b, key) ?: continue; return if (same(v, want)) Verdict.VERIFIED else Verdict.MISMATCH }
        return Verdict.UNCONFIRMED
    }

    const val BLOCK_STREAK = 2
    data class VRec(val cgi: String, val key: String, val value: String, val verdict: Verdict,
                    val ok: Int, val fail: Int, val unk: Int, val streak: Int, val ts: Long, val blocked: Boolean)

    /** 기록 갱신: 실패(거절·다름)가 BLOCK_STREAK번 연속이면 자동 기능에서 막는다. 확인되면 풀림. 확인 불가는 연속 횟수를 바꾸지 않음 */
    fun nextRec(prev: VRec?, cgi: String, key: String, value: String, v: Verdict, ts: Long): VRec {
        val bad = v == Verdict.MISMATCH || v == Verdict.REJECTED
        val streak = when { bad -> (prev?.streak ?: 0) + 1; v == Verdict.VERIFIED -> 0; else -> prev?.streak ?: 0 }
        val blocked = when { v == Verdict.VERIFIED -> false; streak >= BLOCK_STREAK -> true; else -> prev?.blocked ?: false }
        return VRec(cgi, key, value, v, (prev?.ok ?: 0) + if (v == Verdict.VERIFIED) 1 else 0, (prev?.fail ?: 0) + if (bad) 1 else 0,
            (prev?.unk ?: 0) + if (v == Verdict.UNCONFIRMED) 1 else 0, streak, ts, blocked)
    }

    /** 현재 설정을 같은 값으로 다시 써서 검증할 항목들(값을 바꾸지 않으므로 안전). 키 → (명령, 현재 값) */
    fun verifyTargets(bodies: List<String?>): Map<String, Pair<String, String>> {
        val out = LinkedHashMap<String, Pair<String, String>>()
        val keys = listOf("collision_detection_enable", "collision_detection_sens", "voltage_threshold", "volume_level", "volum_mute_enable",
            "speedUnit", "emergency_video_enable", "emergency_video_sens", "parking_activity_enable", "parking_activity_sens", "parking_light_enable")
        val all = bodies.joinToString("\n") { it ?: "" }
        for (k in keys) { val v = fieldOf(all, k) ?: continue; val c = restoreCgi(k) ?: continue; if (v.isNotEmpty()) out[k] = c to v }
        for ((k, v) in switches("adas_", all) + switches("edog_", all)) restoreCgi(k)?.let { out[k] = it to v }
        return out
    }
}
