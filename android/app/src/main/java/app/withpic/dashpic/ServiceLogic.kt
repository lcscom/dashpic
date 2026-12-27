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
    /** KST 기준 달(yyyy-MM)과 그 달 1일 0시(ms) */
    fun kstMonth(epochMs: Long): String = kstDay(epochMs).take(7)
    fun kstMonthStartMs(epochMs: Long): Long = Instant.ofEpochMilli(epochMs).atZone(KST).toLocalDate().withDayOfMonth(1).atStartOfDay(KST).toInstant().toEpochMilli()

    // ---------- 5차 3 서버 장애 감시 ----------
    /**
     * 서버 불통 판단: 터널이 끊긴 지 afterMin분 이상 + 지금 서버 /healthz도 실패 → 알림.
     * 같은 장애 동안에는 6시간마다 한 번만. 복구되면 "복구" 한 번.
     * @return "alert" | "recovered" | ""
     */
    fun watchStep(downSinceMs: Long?, nowMs: Long, afterMin: Long, healthOk: Boolean?, lastAlertMs: Long): String = when {
        healthOk == true && lastAlertMs > 0 -> "recovered"
        downSinceMs == null || healthOk != false -> ""
        nowMs - downSinceMs < afterMin * 60_000 -> ""
        lastAlertMs > 0 && nowMs - lastAlertMs < 6 * 3_600_000 -> ""
        else -> "alert"
    }

    // ---------- 5차 2 월 데이터 예산 ----------
    /** 예산 대비 단계: normal(80% 미만) | events(80% 이상: 일반 클립·후방 업로드 멈춤) | lite(100% 이상: 충격·주차도 경량본만) */
    fun dataStage(monthBytes: Long, budgetMb: Long): String {
        if (budgetMb <= 0) return "normal"
        val pct = monthBytes * 100.0 / (budgetMb * 1_000_000.0)
        return when { pct >= 100 -> "lite"; pct >= 80 -> "events"; else -> "normal" }
    }
    /** 단계에 따른 실제 업로드 범위(관리자 설정보다 좁히기만 한다) */
    fun effectivePolicy(policy: String, stage: String): String = if (stage != "normal" && policy == "all") "events" else policy
    fun stageText(stage: String) = when (stage) { "events" -> "예산 80% — 일반·후방 업로드 멈춤"; "lite" -> "예산 초과 — 충격·주차도 경량본만"; else -> "정상" }

    /** 서버 쪽 상태: 폰이 중계한 라이브를 서버가 녹화·캡처하고 있는지. ageS = 마지막 기록이 몇 초 전인지(-1 없음) */
    data class SrvRec(val on: Boolean, val rear: Boolean, val recAgeS: Int, val shotAgeS: Int, val why: String, val at: Long)
    /** (제목, 설명, 정상 여부) */
    fun srvText(s: SrvRec?, camLinked: Boolean, connected: Boolean, nowMs: Long): Triple<String, String, Boolean> = when {
        !connected -> Triple("서버 연결 안 됨", "서버에 연결되면 라이브를 보내고 서버가 녹화합니다", false)
        !camLinked -> Triple("대시캠 연결 대기", "대시캠 Wi-Fi에 붙으면 저절로 시작합니다", false)
        s == null || nowMs - s.at > 120_000 -> Triple("서버 상태 확인 중", "서버가 녹화 상태를 알려 주기를 기다립니다", false)
        !s.on -> Triple("서버 녹화 멈춤", s.why.ifEmpty { "이유를 알 수 없음" }, false)
        s.recAgeS in 0..90 && s.shotAgeS in 0..30 -> Triple("서버가 녹화 중", "${if (s.rear) "후방" else "전방"} 라이브를 받아 녹화하고 1초마다 캡처합니다", true)
        s.recAgeS in 0..90 -> Triple("녹화 중 · 캡처 멈춤", "서버 녹화는 되지만 1초 캡처가 ${if (s.shotAgeS < 0) "2분 넘게" else "${s.shotAgeS}초째"} 없습니다", false)
        else -> Triple("라이브가 서버에 안 옴", if (s.recAgeS < 0) "서버에 저장된 녹화가 아직 없습니다" else "마지막 녹화 ${s.recAgeS / 60}분 전", false)
    }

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
    /**
     * 다운로드 순서: 사용자가 고른 것 → 충격·주차(최신 먼저) → 주행(최신 먼저). 작을수록 먼저.
     * 주행이 녹화 속도를 못 따라가도(4K 1분 약 260MB, 대시캠 Wi-Fi 약 3MB/s) 지금 막 끝난 영상이 늘 먼저 나가게.
     */
    fun downloadRank(name: String, urgent: Boolean): Pair<Int, String> {
        val group = when { urgent -> 0; name.startsWith("NO") -> 2; else -> 1 }
        val key = clipSortKey(name)
        return group to key.map { (0xFFFF - it.code).toChar() }.joinToString("")   // 시각 내림차순
    }
    /** 밀린 주행 클립이 너무 많으면 오래된 것부터 대기열에서 뺀다(대시캠 SD에는 그대로 남아 앨범에서 받을 수 있음) */
    fun backlogDrop(normalPending: List<String>, keep: Int = 60): List<String> =
        if (normalPending.size <= keep) emptyList() else normalPending.sortedByDescending { clipSortKey(it) }.drop(keep)
    /** 연결 직후 거슬러 받을 주행 클립인지: 녹화 시각이 지금부터 hours시간 안 */
    fun withinBacklog(name: String, nowMs: Long, hours: Long): Boolean {
        if (name.length < 17) return false
        val t = runCatching { java.time.LocalDateTime.parse(name.substring(2, 17), java.time.format.DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss")).atZone(KST).toInstant().toEpochMilli() }.getOrNull() ?: return false
        return nowMs - t in 0..(hours * 3_600_000L)
    }

    /** 클립 이름의 녹화 시작 시각(초, epoch). 이름의 시각은 한국 시간 */
    fun clipStartSec(name: String): Long? {
        if (name.length < 17) return null
        return runCatching { java.time.LocalDateTime.parse(name.substring(2, 17), java.time.format.DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss")).atZone(KST).toEpochSecond() }.getOrNull()
    }
    /** 이 시각(초)을 담은 클립: 그 시각 이전에 시작한 것 중 가장 늦은 것(시작 뒤 75초 안). 전방 F / 후방 R */
    fun clipAt(names: List<String>, tsSec: Long, rear: Boolean): String? =
        names.filter { it.endsWith(if (rear) "R.MP4" else "F.MP4") }
            .mapNotNull { n -> clipStartSec(n)?.let { n to it } }
            .filter { (_, st) -> st <= tsSec && tsSec - st < 75 }
            .maxByOrNull { it.second }?.first

    fun clipSortKey(name: String): String =
        if (name.length >= 17) name.substring(2, 17) + (if (name.endsWith("F.MP4")) "1" else "0") else name

    /** 다운로드 직전 필요한 여유 공간(클립 + 200MB 여유) */
    fun spaceNeeded(clipBytes: Long): Long = clipBytes + 200L * 1_000_000
}
