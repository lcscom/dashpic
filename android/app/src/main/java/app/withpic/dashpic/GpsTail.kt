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
 *
 * 안정성:
 *  - 파일이 줄어들거나(회전·포맷) 앞부분이 바뀌면(같은 이름의 새 파일) 끝에서 다시 읽기 시작한다.
 *  - 오래 끊겼다 다시 붙어 밀린 양이 많으면(64KB 초과) 건너뛴다(오래된 줄·클립 완료 폭주 방지).
 *  - 중간 위치에서 읽기 시작하면 첫 조각 줄은 버린다(잘린 숫자를 시각·좌표로 오인하지 않게).
 *  - 파일이 계속 안 보이면 경로를 다시 찾는다(SD 교체·다른 대시캠).
 */
class GpsTail(private val api: CamApi) {
    companion object {
        val CANDIDATES = listOf(
            "///mnt/sd/GPSData000001.txt", "///mnt/sd/.GPS/GPSData000001.txt", "///mnt/sd/GPS/GPSData000001.txt",
            "/mnt/sd/GPSData000001.txt", "/mnt/sd/.GPS/GPSData000001.txt", "/sd/GPSData000001.txt",
            "///mnt/sdcard/GPSData000001.txt", "///tmp/SD0/GPSData000001.txt",
        )
        private const val WINDOW = 4096L
        private const val MAX_GAP = 64L * 1024
        private const val HEAD = 64L
        private const val MAX_MISSES = 10
    }
    private val candidates = CANDIDATES
    private var lastProbe = 0L

    @Volatile var path: String? = null; private set
    private var offset = -1L
    private var carry = ""
    private var dropPartial = false
    private var misses = 0
    private var head: ByteArray? = null
    private var lastHeadCheck = 0L
    @Volatile var currentClip: String? = null; private set

    /** 새로 읽힌 마지막 위치와 완료된 클립 목록을 돌려준다. */
    data class Result(val last: GpsFix?, val finished: List<String>, val segmentStarted: Boolean)

    private fun resetTail() { offset = -1; carry = ""; dropPartial = false; head = null }

    fun poll(): Result? {
        val now = System.currentTimeMillis()
        if (path == null && now - lastProbe < 30_000) return null   // 못 찾았으면 30초마다만 다시 탐색
        val p = path ?: run { lastProbe = now; candidates.firstOrNull { api.size(it) != null } }?.also {
            path = it; resetTail(); misses = 0; Bus.log("카메라 GPS 로그 발견: $it")
        } ?: return null
        val size = api.size(p)
        if (size == null) {
            if (++misses >= MAX_MISSES) {
                Bus.log("카메라 GPS 로그를 ${MAX_MISSES}번 연속 못 읽음 → 경로 다시 탐색")
                path = null; resetTail(); misses = 0; lastProbe = 0
            }
            return null
        }
        misses = 0

        // 같은 이름의 새 파일(포맷·회전 후 다시 커진 경우) 감지: 30초마다 앞부분 비교
        if (offset >= 0 && now - lastHeadCheck > 30_000) {
            lastHeadCheck = now
            val h = api.range(p, 0, HEAD - 1)
            val old = head
            if (h != null && old != null && !Proto.sameHead(old, h)) {
                Bus.log("카메라 GPS 로그가 새 파일로 바뀜 → 끝에서 다시 읽음")
                resetTail()
            } else if (h != null && (old == null || h.size >= old.size)) head = h
        }

        Proto.tailResync(size, offset, WINDOW, MAX_GAP)?.let { start ->
            if (offset >= 0 && size > offset) Bus.log("카메라 GPS 로그 ${(size - offset) / 1024}KB 밀림 → 최근 부분만 읽음")
            offset = start; carry = ""; dropPartial = start > 0
        }
        if (size <= offset) return Result(null, emptyList(), false)
        val bytes = api.range(p, offset, size - 1) ?: return null
        if (bytes.isEmpty()) return Result(null, emptyList(), false)
        offset += bytes.size
        val split = Proto.splitLines(carry, String(bytes, Charsets.ISO_8859_1))
        carry = split.carry
        var lines = split.lines
        if (dropPartial && lines.isNotEmpty()) { lines = lines.drop(1); dropPartial = false }

        var last: GpsFix? = null
        val finished = mutableListOf<String>()
        var seg = false
        for (raw in lines) {
            if (raw.trim().startsWith("\$V")) { seg = true; continue }
            val g = Proto.parseGpsLine(raw) ?: continue
            if (g.clip != null && g.clip != currentClip) {
                currentClip?.let { finished += it }
                currentClip = g.clip
            }
            last = GpsFix("cam", g.ts, g.fix, g.lat, g.lon, g.speedKmh, g.clip, g.raw)
        }
        return Result(last, finished, seg)
    }
}
