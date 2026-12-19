package app.withpic.dashpic

import java.util.UUID

/**
 * 블루투스로 대시캠 Wi-Fi 켜기 — 화면·안드로이드 API와 무관한 순수 로직(단위 테스트 대상).
 *
 * 켜는 명령(steps)은 문자열 하나로 받는다(서버 관리 화면 또는 btsnoop 학습 결과):
 *   w:<특성>:<hex>   응답 있는 쓰기     c:<특성>:<hex>  응답 없는 쓰기
 *   n:<특성>         알림 켜기(CCCD)    r:<특성>        읽기     d:<ms>  잠깐 기다림
 * <특성> = 128비트 UUID, 16비트 축약(fff1), 또는 #핸들(#42, #0x2a — 안드로이드 instanceId = 값 핸들)
 * 앞에 '<서비스>/'를 붙이면 그 서비스 안에서만 찾는다. 단계는 ';' 또는 줄바꿈으로 구분.
 */
object BleLogic {
    data class Step(val op: Char, val svc: UUID?, val chr: UUID?, val handle: Int?, val value: ByteArray = ByteArray(0), val ms: Long = 0) {
        override fun equals(other: Any?) = other is Step && op == other.op && svc == other.svc && chr == other.chr && handle == other.handle && value.contentEquals(other.value) && ms == other.ms
        override fun hashCode() = op.hashCode() * 31 + (chr?.hashCode() ?: handle ?: 0)
        fun target() = handle?.let { "#$it" } ?: chr.toString()
    }

    val DEFAULT_NAME_RE = Regex("^(70mai|70MAI|A810|A800|A510|Omni|Dash ?Cam)", RegexOption.IGNORE_CASE)
    val CCCD: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")

    /** fff1 / 0xfff1 / 0000fff1-… → UUID. 잘못되면 null */
    fun uuid(s: String): UUID? {
        val t = s.trim().lowercase().removePrefix("0x")
        return when {
            Regex("^[0-9a-f]{4}$").matches(t) -> UUID.fromString("0000$t-0000-1000-8000-00805f9b34fb")
            Regex("^[0-9a-f]{8}$").matches(t) -> UUID.fromString("$t-0000-1000-8000-00805f9b34fb")
            Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$").matches(t) -> UUID.fromString(t)
            else -> null
        }
    }

    fun hex(s: String): ByteArray? {
        val t = s.replace(Regex("[\\s:-]"), "").lowercase().removePrefix("0x")
        if (t.length % 2 != 0 || !Regex("^[0-9a-f]*$").matches(t) || t.length > 1024) return null
        return ByteArray(t.length / 2) { t.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
    }

    fun toHex(b: ByteArray, max: Int = 64) = b.take(max).joinToString("") { "%02x".format(it) } + if (b.size > max) "…" else ""

    /** 단계 문자열 → 단계 목록. 하나라도 틀리면 예외(서버에서 저장 전에 같은 규칙으로 검사) */
    fun parse(spec: String): List<Step> = spec.split(';', '\n').map { it.trim() }.filter { it.isNotEmpty() && !it.startsWith("//") }.take(40).map { raw ->
        val op = raw.first().lowercaseChar()
        require(raw.length > 2 && raw[1] == ':') { "형식 오류: $raw" }
        val rest = raw.substring(2)
        if (op == 'd') return@map Step('d', null, null, null, ms = rest.trim().toLongOrNull()?.coerceIn(0, 10_000) ?: throw IllegalArgumentException("기다림(ms) 오류: $raw"))
        require(op in "wcnr") { "알 수 없는 동작 '$op': $raw" }
        val parts = rest.split(':')
        val target = parts[0].trim()
        val (svcS, chrS) = if ('/' in target) target.substringBefore('/') to target.substringAfter('/') else null to target
        val svc = svcS?.let { uuid(it) ?: throw IllegalArgumentException("서비스 UUID 오류: $raw") }
        var handle: Int? = null; var chr: UUID? = null
        if (chrS.startsWith("#")) {
            val h = chrS.substring(1).lowercase()
            handle = (if (h.startsWith("0x")) h.substring(2).toIntOrNull(16) else h.toIntOrNull()) ?: throw IllegalArgumentException("핸들 오류: $raw")
            require(handle in 1..0xffff) { "핸들 범위 오류: $raw" }
        } else chr = uuid(chrS) ?: throw IllegalArgumentException("특성 UUID 오류: $raw")
        val value = if (op == 'w' || op == 'c') {
            require(parts.size >= 2) { "보낼 값(hex)이 없음: $raw" }
            hex(parts[1]) ?: throw IllegalArgumentException("hex 오류: $raw")
        } else ByteArray(0)
        Step(op, svc, chr, handle, value)
    }

    fun parseOrNull(spec: String): List<Step>? = runCatching { parse(spec) }.getOrNull()

    /** 이 BLE 기기가 대시캠인가: 저장된 주소가 같거나 이름이 규칙에 맞음 */
    fun isCam(name: String?, addr: String?, savedAddr: String, namePat: String): Boolean {
        if (addr != null && savedAddr.isNotBlank() && addr.equals(savedAddr, true)) return true
        if (name.isNullOrBlank()) return false
        val re = namePat.takeIf { it.isNotBlank() }?.let { runCatching { Regex(it, RegexOption.IGNORE_CASE) }.getOrNull() } ?: DEFAULT_NAME_RE
        return re.containsMatchIn(name)
    }

    /** 같은 기기에 다시 붙기까지 기다릴 시간: 실패가 이어지면 늘림(최대 5분) */
    fun cooldownMs(fails: Int) = (20_000L shl fails.coerceIn(0, 4)).coerceAtMost(300_000L)
}
