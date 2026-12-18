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
}
