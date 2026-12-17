package app.withpic.dashpic

import java.nio.ByteBuffer
import java.security.MessageDigest

/**
 * 안드로이드에 의존하지 않는 순수 로직(단위 테스트 대상: app/src/test).
 *  - 70mai 서명: 페어링 키 md5(값 + SALT), 일반 요청 md5("<cgi>?&-k=v…&-timestamp=<ts>" + token)
 *  - GPS 로그 한 줄 해석
 *  - 서버 터널 프레임 [type:1][id:4 BE][payload]
 */
object Proto {
    const val SALT = "73VpsAfdety8FDd0"
    val CLIP_RE = Regex("\\b(NO|PA|EV)(\\d{8}-\\d{6})-(\\d{6})F\\.MP4")
    val FILE_RE = Regex("^(NO|PA|EV)(\\d{8})-(\\d{6})-(\\d{6})([FR])\\.MP4$")

    fun md5(s: String): String = MessageDigest.getInstance("MD5").digest(s.toByteArray()).joinToString("") { "%02x".format(it) }

    /** 페어링(BindByBanya·UserconfirmByBanya) 키 */
    fun pairKey(v: String) = md5(v + SALT)

    /** 서명된 요청의 쿼리 부분: "?&-k=v…&-timestamp=ts&-signkey=…" */
    fun signedQuery(cgi: String, params: List<Pair<String, String>>, ts: Long, token: String): String {
        val q = (params + ("timestamp" to ts.toString())).joinToString("") { "&-${it.first}=${it.second}" }
        return "?$q&-signkey=${md5("$cgi?$q$token")}"
    }

    data class GpsLine(val ts: Long, val fix: Boolean, val lat: Double, val lon: Double, val speedKmh: Double?, val clip: String?, val raw: String)

    /**
     * GPSData000001.txt 한 줄. [0] epoch(UTC초) [1] A=측위/V=미측위 [2] 위도 [3] 경도 [5] 속도(0.01 m/s)
     * 근거: GPXSee txtparser.cpp, PyPI dashcam-gpx-converter(둘 다 [5]를 0.01 m/s로 해석), A800SE 실측(줄 끝 클립 이름)
     */
    fun parseGpsLine(raw: String): GpsLine? {
        val line = raw.trim()
        if (line.isEmpty() || line.startsWith("\$")) return null
        val f = line.split(',')
        if (f.size < 6) return null
        val ts = f[0].toLongOrNull() ?: return null
        val lat = f[2].toDoubleOrNull() ?: return null
        val lon = f[3].toDoubleOrNull() ?: return null
        val fix = f[1] == "A" && !(lat == 0.0 && lon == 0.0)
        return GpsLine(ts, fix, lat, lon, f[5].toLongOrNull()?.let { it * 0.036 }, CLIP_RE.find(line)?.value, line)
    }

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

    /** 업로드 순서: 충격·주차(0) → 서버 요청(1) → 일반(2), 같은 등급은 녹화 시각 오래된 것부터 */
    fun uploadOrder(name: String, force: Boolean): String =
        (if (!name.startsWith("NO")) "0" else if (force) "1" else "2") + name.drop(2)

    /** 폰 공간 정리 순서: 올린 일반(0) → 안 올린 일반(1) → 올린 이벤트(2) → 안 올린 이벤트(3), 같은 등급은 오래된 것부터 */
    fun pruneOrder(name: String, uploaded: Boolean): String =
        ((if (name.startsWith("NO")) 0 else 2) + (if (uploaded) 0 else 1)).toString() + name.drop(2)
}
