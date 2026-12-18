package app.withpic.dashpic

import java.nio.ByteBuffer
import java.security.MessageDigest

/**
 * 안드로이드에 의존하지 않는 순수 로직(단위 테스트 대상: app/src/test).
 *  - 70mai 서명: 페어링 키 md5(값 + SALT), 일반 요청 md5("<cgi>?<params>&-timestamp=<ts>" + token)
 *  - GPS 로그 한 줄 해석·꼬리 읽기 위치 계산
 *  - 서버 터널 프레임 [type:1][id:4 BE][payload]
 *  - 재연결 백오프, HTTP Range 응답 해석, 대시캠 Wi-Fi 판별, 파일 목록·SDP 해석
 */
object Proto {
    const val SALT = "73VpsAfdety8FDd0"
    val CLIP_RE = Regex("\\b(NO|PA|EV)(\\d{8}-\\d{6})-(\\d{6})F\\.MP4")
    val FILE_RE = Regex("^(NO|PA|EV)(\\d{8})-(\\d{6})-(\\d{6})([FR])\\.MP4$")
    /** 서버가 넘겨주는 폰 토큰(16진 48자 — 서버 rotateAgentToken) */
    fun validToken(t: String) = t.length in 32..128 && t.all { it in '0'..'9' || it in 'a'..'f' }
    val CAM_SSID_RE = Regex("^70mai", RegexOption.IGNORE_CASE)

    fun md5(s: String): String = MessageDigest.getInstance("MD5").digest(s.toByteArray()).joinToString("") { "%02x".format(it) }

    /** 페어링(BindByBanya·UserconfirmByBanya) 키 */
    fun pairKey(v: String) = md5(v + SALT)

    /** 페어링용 사용자 ID: 16자리 16진수(공식 앱·A810 실측 형식) */
    fun newUserId(rnd: java.util.Random = java.security.SecureRandom()): String =
        (1..16).joinToString("") { Integer.toHexString(rnd.nextInt(16)) }

    /**
     * 서명된 요청의 쿼리 부분(A810 공식 앱 디컴파일 기준):
     *   paramStr = "-k=v&…&-source=wifi" (앞에 '&' 없음, -source=wifi는 항상 마지막)
     *   "?<paramStr>&-timestamp=<ts>&-signkey=md5(<cgi>?<paramStr>&-timestamp=<ts><token>)"
     * 값은 인코딩하지 않은 원문 그대로 해시한다.
     */
    fun signedQuery(cgi: String, params: List<Pair<String, String>>, ts: Long, token: String): String {
        val p = paramStr(params)
        val q = "$p&-timestamp=$ts"
        return "?$q&-signkey=${md5("$cgi?$q$token")}"
    }

    fun paramStr(params: List<Pair<String, String>>): String {
        val list = params.map { it.first.removePrefix("-") to it.second }.filter { it.first.isNotEmpty() && it.first != "source" }
        return (list + ("source" to "wifi")).joinToString("&") { "-${it.first}=${it.second}" }
    }

    // ---------- 대시캠 응답 코드 ----------

    const val RC_OK = "0"
    const val RC_UNSUPPORTED = "-5555"
    const val RC_NOT_IN_MODEL = "-4444"
    const val RC_BAD_PAIR_STATE = "-6674"
    const val RC_REJECTED = "-6675"
    const val RC_NOT_REGISTERED = "-6677"
    const val RC_BAD_SIGN = "-6678"
    const val RC_BAD_TOKEN = "-6679"

    /** 본문에서 ResultCode만 뽑는다(JSON이 깨져 있어도). 없으면 null */
    fun resultCode(body: String?): String? {
        body ?: return null
        return Regex("\"ResultCode\"\\s*:\\s*\"?(-?\\d+)").find(body.take(4096))?.groupValues?.get(1)
    }

    fun rcText(rc: String?): String = when (rc) {
        null -> "응답 없음"
        RC_OK -> "정상"
        RC_UNSUPPORTED -> "이 모델·펌웨어에서 지원 안 함(-5555)"
        RC_NOT_IN_MODEL -> "이 모델에 없음(-4444)"
        RC_BAD_PAIR_STATE -> "페어링 상태 아님(-6674)"
        RC_REJECTED -> "대시캠에서 연결을 거부함(-6675)"
        RC_NOT_REGISTERED -> "등록 안 됨 — 페어링·등록 필요(-6677)"
        RC_BAD_SIGN -> "서명 불일치(-6678)"
        RC_BAD_TOKEN -> "토큰 무효 — 다시 페어링 필요(-6679)"
        else -> "ResultCode $rc"
    }

    data class PairResp(val rc: String?, val token: String?, val ts: String?)

    /** BindByBanya·UserconfirmByBanya 응답에서 토큰·타임스탬프를 찾는다(펌웨어마다 키 이름이 다름). */
    fun parsePair(body: String?): PairResp {
        val rc = resultCode(body)
        fun pick(vararg keys: String): String? {
            body ?: return null
            for (k in keys) {
                val v = Regex("\"$k\"\\s*:\\s*\"?([^\",}\\s]+)").find(body.take(8192))?.groupValues?.get(1)
                if (!v.isNullOrBlank() && v != "null") return v
            }
            return null
        }
        return PairResp(rc, pick("Token", "token", "bindkey"), pick("timestamp", "Timestamp"))
    }

    // ---------- GPS ----------

    data class GpsLine(val ts: Long, val fix: Boolean, val lat: Double, val lon: Double, val speedKmh: Double?, val clip: String?, val raw: String)

    /** 2010-01-01 ~ 2100-01-01 밖의 시각은 잘린 줄·쓰레기로 본다 */
    private const val TS_MIN = 1_262_304_000L
    private const val TS_MAX = 4_102_444_800L

    /**
     * GPSData000001.txt 한 줄. [0] epoch(UTC초) [1] A=측위/V=미측위 [2] 위도 [3] 경도 [5] 속도(0.01 m/s)
     * 근거: GPXSee txtparser.cpp, PyPI dashcam-gpx-converter(둘 다 [5]를 0.01 m/s로 해석), A800SE 실측(줄 끝 클립 이름)
     * 중간부터 읽힌 줄·깨진 값(시각·좌표 범위 밖)은 버린다.
     */
    fun parseGpsLine(raw: String): GpsLine? {
        val line = raw.trim()
        if (line.isEmpty() || line.startsWith("\$") || line.length > 1024) return null
        val f = line.split(',')
        if (f.size < 6) return null
        val ts = f[0].toLongOrNull() ?: return null
        if (ts !in TS_MIN..TS_MAX) return null
        val lat = f[2].toDoubleOrNull() ?: return null
        val lon = f[3].toDoubleOrNull() ?: return null
        if (lat.isNaN() || lon.isNaN() || lat !in -90.0..90.0 || lon !in -180.0..180.0) return null
        val fix = f[1] == "A" && !(lat == 0.0 && lon == 0.0)
        val kmh = f[5].toLongOrNull()?.let { it * 0.036 }?.takeIf { it in 0.0..400.0 }
        return GpsLine(ts, fix, lat, lon, kmh, CLIP_RE.find(line)?.value, line)
    }

    /**
     * GPS 로그 꼬리 읽기 위치. 다시 맞춰야 하면 새 시작 위치, 아니면 null.
     *  - 처음(offset<0) / 파일이 줄어듦(회전·포맷) / 밀린 양이 maxGap 초과(오래 끊겼다 재연결) → 끝에서 window만큼 앞
     */
    fun tailResync(size: Long, offset: Long, window: Long = 4096, maxGap: Long = 64 * 1024): Long? =
        if (offset < 0 || size < offset || size - offset > maxGap) maxOf(0L, size - window) else null

    data class Lines(val lines: List<String>, val carry: String)

    /** 이전에 남은 조각 + 새 바이트를 줄 단위로 자른다. 줄바꿈 없이 너무 길게 쌓이는 조각(쓰레기)은 버린다. */
    fun splitLines(carry: String, chunk: String, maxCarry: Int = 4096): Lines {
        val parts = (carry + chunk).split('\n')
        val rest = parts.last()
        return Lines(parts.dropLast(1), if (rest.length > maxCarry) "" else rest)
    }

    /** 두 파일 머리 부분이 같은 파일인지(짧은 쪽 길이만큼 비교). 비교할 게 없으면 같다고 본다. */
    fun sameHead(a: ByteArray, b: ByteArray): Boolean {
        val n = minOf(a.size, b.size)
        for (i in 0 until n) if (a[i] != b[i]) return false
        return true
    }

    // ---------- HTTP Range ----------

    data class ContentRange(val start: Long, val end: Long, val total: Long?)

    /** "bytes 0-0/1234" 또는 전체 크기를 모르는 "bytes 10-20/(별표)" 해석. 형식이 틀리면 null */
    fun parseContentRange(h: String?): ContentRange? {
        val m = Regex("^\\s*bytes\\s+(\\d+)-(\\d+)/(\\d+|\\*)\\s*$", RegexOption.IGNORE_CASE).find(h ?: return null) ?: return null
        val s = m.groupValues[1].toLongOrNull() ?: return null
        val e = m.groupValues[2].toLongOrNull() ?: return null
        if (e < s) return null
        return ContentRange(s, e, m.groupValues[3].toLongOrNull())
    }

    /** Range 요청에서 받아야 할 바이트 수(상한 적용) */
    fun rangeLength(from: Long, to: Long?, max: Long): Long =
        if (to == null) max else (to - from + 1).coerceIn(0L, max)

    // ---------- 재연결 ----------

    /**
     * 지수 백오프 + 지터. attempt 0 → base/2~base, 1 → base~2base … cap에서 멈춤.
     * rnd(0~1)를 넘겨 받아 테스트에서 결정적으로 검증한다.
     */
    fun backoffMs(attempt: Int, baseMs: Long, capMs: Long, rnd: Double): Long {
        val exp = minOf(capMs, baseMs shl attempt.coerceIn(0, 20))
        val half = exp / 2
        return half + ((exp - half) * rnd.coerceIn(0.0, 1.0)).toLong()
    }

    // ---------- 대시캠 Wi-Fi 판별 ----------

    fun isCamSsid(ssid: String?, manual: String = ""): Boolean =
        ssid != null && (CAM_SSID_RE.containsMatchIn(ssid) || (manual.isNotBlank() && ssid == manual))

    /**
     * 시스템 Wi-Fi가 대시캠인지.
     *  - SSID를 알면: 70mai* / 수동 지정 SSID / 예전에 대시캠으로 쓴 SSID만 인정(집 공유기 192.168.0.1 오인 방지)
     *  - SSID를 모르면(위치 권한 없음): 게이트웨이가 알려진 대시캠 IP이고 인터넷 검증이 안 된 망
     */
    fun looksLikeCam(ssid: String?, manual: String, lastCamSsid: String, host: String?, validated: Boolean, knownIps: Set<String>): Boolean {
        val s = ssid?.takeIf { it.isNotBlank() }
        if (s != null) return isCamSsid(s, manual) || (lastCamSsid.isNotBlank() && s == lastCamSsid && !validated)
        return host != null && host in knownIps && !validated
    }

    // ---------- 터널 프레임 ----------

    fun frame(type: Int, id: Int, payload: ByteArray = ByteArray(0), off: Int = 0, len: Int = payload.size): ByteArray {
        val b = ByteBuffer.allocate(5 + len)
        b.put(type.toByte()); b.putInt(id); b.put(payload, off, len)
        return b.array()
    }

    data class Frame(val type: Int, val id: Int, val payload: ByteArray)

    fun unframe(bytes: ByteArray): Frame? {
        if (bytes.size < 5) return null
        val bb = ByteBuffer.wrap(bytes)
        val type = bb.get().toInt() and 0xff
        val id = bb.getInt()
        return Frame(type, id, ByteArray(bb.remaining()).also { bb.get(it) })
    }

    // ---------- 파일 목록 ----------

    /** getfilelist.cgi 한 항목. url = path + "/" + name (카메라 기준 경로) */
    data class CamFile(val name: String, val path: String, val size: Long?, val type: String, val time: String, val rear: Boolean) {
        val url: String get() = path.trimEnd('/') + "/" + name
    }

    /** 공식 앱 앨범의 썸네일: 같은 폴더 옆 ".s_<폴더>"의 <파일명>.THM (JPEG) — 예: //mnt/sd/Normal/Front → //mnt/sd/Normal/.s_Front/NO…F.THM */
    fun thumbUrl(f: CamFile): String {
        val p = f.path.trimEnd('/')
        val i = p.lastIndexOf('/')
        return p.substring(0, i + 1) + ".s_" + p.substring(i + 1) + "/" + f.name.substringBeforeLast('.') + ".THM"
    }

    /** 이름 → 응답의 숫자 type 코드(A810 공식 앱) */
    val FILE_TYPE_CODES = mapOf("Normal" to "4", "Event" to "1", "Parking" to "2", "Lapse" to "8")

    /**
     * getfilelist.cgi 응답({"ResultCode":"0","Result":[…]}) 해석. 썸네일·저화질(.s_) 항목은 버린다.
     * expectType(숫자 코드)이 있고 항목에 type이 있으면 다른 종류는 거른다(카메라가 -type을 무시하는 경우).
     * rc가 0이 아니거나 형식이 틀리면 files는 비어 있다. rawCount = 거르기 전 항목 수(페이지 판단용).
     */
    data class FileList(val rc: String?, val files: List<CamFile>, val rawCount: Int)

    fun parseFileList(body: String?, expectType: String? = null): FileList {
        val rc = resultCode(body)
        body ?: return FileList(rc, emptyList(), 0)
        // org.json은 JVM 단위 테스트에서 동작하지 않으므로(안드로이드 스텁) 평평한 객체만 직접 해석한다
        val key = body.indexOf("\"Result\"")
        val arrStart = if (key < 0) -1 else body.indexOf('[', key)
        if (arrStart < 0) return FileList(rc, emptyList(), 0)
        val objs = OBJ_RE.findAll(body, arrStart).map { it.value }.toList()
        val out = ArrayList<CamFile>()
        for (o in objs) {
            val name = jsonField(o, "name").trim()
            val path = jsonField(o, "path").trim()
            if (name.isEmpty() || path.isEmpty()) continue
            if (path.contains("/.s_") || name.startsWith(".s_") || name.contains("/") || name.contains("..")) continue
            val type = jsonField(o, "type")
            if (expectType != null && type.isNotEmpty() && type != expectType) continue
            out += CamFile(name, path, jsonField(o, "size").toLongOrNull(), type, jsonField(o, "time"), jsonField(o, "rs") == "1")
        }
        return FileList(rc, out, objs.size)
    }

    private val OBJ_RE = Regex("\\{[^{}]*\\}")

    /** 평평한 JSON 객체에서 문자열/숫자 필드 하나(없으면 "") */
    fun jsonField(obj: String, k: String): String {
        val m = Regex("\"" + Regex.escape(k) + "\"\\s*:\\s*(?:\"((?:[^\"\\\\]|\\\\.)*)\"|(-?[0-9.]+))").find(obj) ?: return ""
        val v = m.groups[1]?.value ?: m.groups[2]?.value ?: ""
        return v.replace("\\/", "/").replace("\\\"", "\"").replace("\\\\", "\\")
    }

    // ---------- RTSP SDP ----------

    /** SDP에 비디오 트랙이 있으면 코덱 이름(H264/H265/MJPEG…, 모르면 "video"), 없으면 null */
    fun sdpVideo(sdp: String): String? {
        val media = sdp.lines().map { it.trim() }.filter { it.startsWith("m=") }
        if (media.none { it.startsWith("m=video") }) return null
        return Regex("a=rtpmap:\\d+ ([A-Za-z0-9-]+)/").findAll(sdp).map { it.groupValues[1] }
            .firstOrNull { val u = it.uppercase(); u.startsWith("H26") || u == "MJPEG" || u == "JPEG" } ?: "video"
    }

    fun sdpTracks(sdp: String): Int = sdp.lines().count { it.trim().startsWith("m=") }

    // ---------- 업로드·정리 순서 ----------

    /** 업로드 순서: 충격·주차(0) → 서버 요청(1) → 일반(2), 같은 등급은 녹화 시각 오래된 것부터 */
    fun uploadOrder(name: String, force: Boolean): String =
        (if (!name.startsWith("NO")) "0" else if (force) "1" else "2") + name.drop(2)

    /** 폰 공간 정리 순서: 올린 일반(0) → 안 올린 일반(1) → 올린 이벤트(2) → 안 올린 이벤트(3), 같은 등급은 오래된 것부터 */
    fun pruneOrder(name: String, uploaded: Boolean): String =
        ((if (name.startsWith("NO")) 0 else 2) + (if (uploaded) 0 else 1)).toString() + name.drop(2)

    /** 클립 이름의 녹화 시작 시각(초). 예: NO20261218-165016-054150F.MP4 → 2026-12-18 16:50:16 */
    fun clipEpochSec(name: String): Long? = runCatching {
        java.time.LocalDateTime.parse(name.substring(2, 17), java.time.format.DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss"))
            .toEpochSecond(java.time.ZoneOffset.UTC)
    }.getOrNull()

    /**
     * 같은 시각의 전방·후방 짝짓기. A810은 전방·후방 파일의 번호·초가 조금씩 달라 이름으로는 안 맞는다(실기기)
     * → 같은 종류(NO/EV/PA)에서 시작 시각이 가장 가까운(±tolSec) 후방을 고른다. 한 후방은 한 번만 쓴다.
     */
    fun matchRear(fronts: List<String>, rears: List<String>, tolSec: Long = 30): Map<String, String> {
        val free = rears.mapNotNull { r -> clipEpochSec(r)?.let { r to it } }.toMutableList()
        val out = HashMap<String, String>()
        for (f in fronts.sortedBy { it.substring(2) }) {
            val t = clipEpochSec(f) ?: continue
            val best = free.filter { it.first.take(2) == f.take(2) }.minByOrNull { kotlin.math.abs(it.second - t) } ?: continue
            if (kotlin.math.abs(best.second - t) <= tolSec) { out[f] = best.first; free.remove(best) }
        }
        return out
    }
}
