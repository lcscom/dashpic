package app.withpic.dashpic

import java.time.Instant
import java.time.ZoneId

/**
 * 서비스·저장·업로드의 안드로이드 비의존 판단 로직(단위 테스트: app/src/test TeamB*).
 */
object ServiceLogic {
    private val KST: ZoneId = ZoneId.of("Asia/Seoul")

    /** KST 기준 날짜 "yyyy-MM-dd" (하루 업로드 한도 초기화 기준) */
    fun kstDay(epochMs: Long): String = Instant.ofEpochMilli(epochMs).atZone(KST).toLocalDate().toString()

    /** 상시 알림 본문 */
    fun statusLine(downloaded: Int, uploaded: Int, waiting: Int): String =
        "받음 ${downloaded} · 올림 ${uploaded} · 대기 ${waiting}"

    /** 알림 갱신 여부: 내용이 바뀌었고 마지막 갱신 뒤 minGapMs 이상 지났을 때만 */
    fun shouldRefresh(last: String?, next: String, lastAt: Long, now: Long, minGapMs: Long = 10_000): Boolean =
        last != next && now - lastAt >= minGapMs

    /** Range 응답 판정 */
    enum class RangeResult { APPEND, FULL_BODY, EMPTY, TOO_LONG }

    /**
     * 요청한 구간 [have, end]에 대해 받은 바이트 수가 맞는지.
     *  - 정확히 같거나 짧으면(일부만 옴) APPEND, 0이면 EMPTY(무한 반복 방지)
     *  - Range를 무시하고 파일 전체(200)를 준 경우 FULL_BODY → 처음부터 다시 써야 함
     *  - 그 외 더 길면 TOO_LONG(손상 위험 → 실패 처리)
     */
    fun judgeRange(have: Long, end: Long, total: Long, got: Int): RangeResult {
        val want = end - have + 1
        return when {
            got <= 0 -> RangeResult.EMPTY
            got.toLong() <= want -> RangeResult.APPEND
            got.toLong() == total -> RangeResult.FULL_BODY
            else -> RangeResult.TOO_LONG
        }
    }

    /** 업로드 HTTP 응답 분류 */
    enum class UpAction { OK, RESYNC, AUTH, BAD_REQUEST, RETRY }

    fun uploadAction(code: Int): UpAction = when (code) {
        in 200..299 -> UpAction.OK
        409, 416 -> UpAction.RESYNC          // 서버 크기와 어긋남 → 서버 크기부터 다시
        401, 403 -> UpAction.AUTH            // 폰 토큰 거부 → 토큰이 바뀔 때까지 중단
        400, 404, 405, 413 -> UpAction.BAD_REQUEST
        else -> UpAction.RETRY               // 5xx, 429 등
    }

    /** 재시도 대기: 3초·6초·… 최대 60초 */
    fun backoffMs(tries: Int): Long = minOf(60_000L, 3000L * maxOf(1, tries))

    /**
     * 폰 저장 공간 정리 계획: 정리 순서(Proto.pruneOrder)대로 cap 이하가 될 때까지 지울 이름 목록.
     * keep에 든 이름(방금 받은 클립 등)은 지우지 않는다.
     */
    data class Entry(val name: String, val size: Long, val uploaded: Boolean)

    fun planPrune(entries: List<Entry>, cap: Long, keep: Set<String> = emptySet()): List<Entry> {
        var total = entries.sumOf { it.size }
        if (total <= cap) return emptyList()
        val out = ArrayList<Entry>()
        for (e in entries.sortedBy { Proto.pruneOrder(it.name, it.uploaded) }) {
            if (total <= cap) break
            if (e.name in keep) continue
            out += e; total -= e.size
        }
        return out
    }

    /** 클립 목록 정렬 키(최신 먼저, 같은 시각은 전방 먼저): "YYYYMMDD-HHMMSS" + (F=1, R=0) 내림차순 */
    fun clipSortKey(name: String): String =
        if (name.length >= 17) name.substring(2, 17) + (if (name.endsWith("F.MP4")) "1" else "0") else name

    /** 다운로드 직전 필요한 여유 공간(클립 + 200MB 여유) */
    fun spaceNeeded(clipBytes: Long): Long = clipBytes + 200L * 1_000_000
}
