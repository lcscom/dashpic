package app.withpic.dashpic

/**
 * 대시캠 SD 카드의 GPSData000001.txt를 Range 요청으로 꼬리만 읽어 ~1초 단위 실시간 GPS를 얻는다.
 *
 * 줄 형식(근거: GPXSee txtparser.cpp, PyPI dashcam-gpx-converter, A800SE 실측):
 *   1739607152,A,-34.913266,-56.175650,34700,138,-2,84,46,0,0,0,0[,NO20240716-183414-006050F.MP4,...]
 *   [0] epoch(UTC초) [1] A=측위/V=미측위 [2] 위도 [3] 경도 [5] 속도(0.01 m/s)
 *   [4],[6..] 의미 미확인(가속도·고도 추정) → raw로 그대로 서버에 보낸다.
 *   "$V02" 줄 = 새 녹화 세그먼트 시작.
 * 한 줄마다 그 시점에 녹화 중인 전방 클립 이름이 붙는 펌웨어가 있다(A800SE·A810 계열). 이름이 바뀌는 순간이 = 직전 클립 완료.
 */
class GpsTail(private val api: CamApi) {
    companion object {
        val CANDIDATES = listOf(
            "///mnt/sd/GPSData000001.txt", "///mnt/sd/.GPS/GPSData000001.txt", "///mnt/sd/GPS/GPSData000001.txt",
            "/mnt/sd/GPSData000001.txt", "/mnt/sd/.GPS/GPSData000001.txt", "/sd/GPSData000001.txt",
            "///mnt/sdcard/GPSData000001.txt", "///tmp/SD0/GPSData000001.txt",
        )
    }
    private val candidates = CANDIDATES
    private var lastProbe = 0L
    private val clipRe = Regex("\\b(NO|PA|EV)(\\d{8}-\\d{6})-(\\d{6})F\\.MP4")

    var path: String? = null; private set
    private var offset = -1L
    private var carry = ""
    var currentClip: String? = null; private set

    /** 새로 읽힌 마지막 위치와 완료된 클립 목록을 돌려준다. */
    data class Result(val last: GpsFix?, val finished: List<String>, val segmentStarted: Boolean)

    fun poll(): Result? {
        if (path == null && System.currentTimeMillis() - lastProbe < 30_000) return null   // 못 찾았으면 30초마다만 다시 탐색
        val p = path ?: run { lastProbe = System.currentTimeMillis(); candidates.firstOrNull { api.size(it) != null } }?.also {
            path = it; Bus.log("카메라 GPS 로그 발견: $it")
        } ?: return null
        val size = api.size(p) ?: return null
        if (offset < 0 || size < offset) {          // 첫 실행이거나 카드 포맷·로그 회전
            offset = maxOf(0, size - 4096)
            carry = ""
        }
        if (size <= offset) return Result(null, emptyList(), false)
        val bytes = api.range(p, offset, size - 1) ?: return null
        offset += bytes.size
        val text = carry + String(bytes, Charsets.ISO_8859_1)
        val lines = text.split('\n')
        carry = lines.last()

        var last: GpsFix? = null
        val finished = mutableListOf<String>()
        var seg = false
        for (raw in lines.dropLast(1)) {
            val line = raw.trim()
            if (line.isEmpty()) continue
            if (line.startsWith("\$V")) { seg = true; continue }
            val f = line.split(',')
            if (f.size < 6) continue
            val ts = f[0].toLongOrNull() ?: continue
            val clip = clipRe.find(line)?.value
            if (clip != null && clip != currentClip) {
                currentClip?.let { finished += it }
                currentClip = clip
            }
            val lat = f[2].toDoubleOrNull() ?: continue
            val lon = f[3].toDoubleOrNull() ?: continue
            val fixed = f[1] == "A" && !(lat == 0.0 && lon == 0.0)
            val speed = f[5].toLongOrNull()?.let { it * 0.036 }   // 0.01 m/s → km/h
            last = GpsFix("cam", ts, fixed, lat, lon, speed, clip, line)
        }
        return Result(last, finished, seg)
    }
}
