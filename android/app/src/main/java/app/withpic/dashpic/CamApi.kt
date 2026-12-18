package app.withpic.dashpic

import kotlinx.coroutines.delay
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okio.Buffer
import okio.BufferedSource
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * 70mai 대시캠 로컬 HTTP API.
 *
 * 근거(조사 결과):
 *  - 페어링 솔트·서명: alu.dog의 A500S 캡처 로그로 검증
 *      md5("1935132"+SALT) = b2426fa0…, md5("1609430587"+SALT) = 6a75e504… (로그 값과 일치)
 *  - A810 공식 앱(com.banyac.dashcam) 디컴파일 기반 구현(ClanSlum_Kino dashcamApi.ts)과 맞춤:
 *      BindByBanya.cgi?-usr=<16hex>&-signkey=md5(usr+SALT) → (토큰 바로 옴 | timestamp → UserconfirmByBanya 승인 대기)
 *      일반 요청: <cgi>?-k=v&…&-source=wifi&-timestamp=<ts>&-signkey=md5("<cgi>?-k=v&…&-source=wifi&-timestamp=<ts>"+token)
 *      토큰을 받으면 바로 client.cgi(-operation=register&-ip=<폰 IP>) 등록, 이후 같은 호출로 연결 유지
 *      응답 코드: -6677 등록 안 됨, -6678 서명 불일치, -6679 토큰 무효, -6675 사용자 거부, -5555 미지원
 *  - 명령 목록: 공식 앱 디컴파일(XuZhen86/70MaiM300Toolbox HisiCommand.java)
 *  - 파일 직접 경로·GPS 로그: A800SE 실측(davewins/70mai-dashcam-sync)
 */
class CamApi(private val prefs: Prefs, private val http: () -> OkHttpClient?) {

    companion object {
        const val SALT = Proto.SALT

        /** 주기적으로 읽는 읽기 전용 상태 API */
        val TELEMETRY = listOf(
            "getdeviceattr.cgi", "getdvrstate.cgi", "getsdstate.cgi", "getfilecount.cgi",
            "getgpsstatus.cgi", "getsatelitestatus.cgi", "getadasattr.cgi", "getcapability.cgi",
            "getusbsupplystate.cgi", "getparkingattr.cgi", "getparkingwire.cgi", "getbacksensor.cgi",
            "getsystime.cgi", "getspeedunit.cgi", "getedogattr.cgi", "gettpmsinfo.cgi",
        )
        /** 무거워서 드물게 읽는 API */
        val SLOW = listOf("getAllMenu.cgi", "getdvrlog.cgi", "getEdogVersion.cgi")

        /** 서버(원격)에서 실행을 허용하는 명령. 설정 변경·포맷·리셋·삭제는 막는다. Wi-Fi 비밀번호가 담긴 getwifi도 제외. */
        val REMOTE_ALLOW = (TELEMETRY + SLOW + listOf(
            "getfilelist.cgi", "getgpsfilelist.cgi", "getgpsstoragedata.cgi",
            "photo.cgi", "setrearview.cgi", "setwifistream.cgi", "setremoteliveenable.cgi", "getrearstatus.cgi",
        )).toSet()

        /** 텍스트 응답 최대 크기(잘못된 경로가 영상 파일을 돌려줘도 메모리가 터지지 않게) */
        const val MAX_TEXT_BYTES = 1L shl 20
        /** Range 한 번에 받는 최대 크기 */
        const val MAX_RANGE_BYTES = 16L shl 20
        /** Range를 무시하는 펌웨어(200 전체 응답)에서 앞부분을 버리며 읽어 줄 최대 위치 */
        const val MAX_SKIP_BYTES = 32L shl 20

        fun md5(s: String): String = Proto.md5(s)

        fun json(body: String?): JSONObject? = body?.let {
            runCatching { JSONObject(it.replace(",\n]}", "]}").replace(",]}", "]}")) }.getOrNull()
        }

        fun ok(body: String?): Boolean = Proto.resultCode(body) == Proto.RC_OK

        /** 실기기(A810, 2026-12) 확인: 인증 없는 요청·잘못된 서명에 ResultCode -6677로 답한다. */
        const val RC_AUTH = Proto.RC_NOT_REGISTERED
        /** 인증 계열 거부(-6677 등록 안 됨 / -6678 서명 불일치 / -6679 토큰 무효) */
        fun needsAuth(body: String?): Boolean =
            Proto.resultCode(body).let { it == Proto.RC_NOT_REGISTERED || it == Proto.RC_BAD_SIGN || it == Proto.RC_BAD_TOKEN }

        fun rcText(body: String?): String = Proto.rcText(Proto.resultCode(body))
    }

    private val base get() = "http://${prefs.camHost}"

    private fun client() = http() ?: throw IOException("대시캠 Wi-Fi 미연결")

    /** 본문을 최대 MAX_TEXT_BYTES까지만 읽는다 */
    private fun text(r: Response): String? = if (r.isSuccessful) r.peekBody(MAX_TEXT_BYTES).string() else null

    fun getText(url: String, timeoutOk: Boolean = true): String? = try {
        client().newCall(Request.Builder().url(url).header("User-Agent", "70mai").build()).execute().use { text(it) }
    } catch (e: IOException) {
        if (!timeoutOk) throw e; null
    } catch (e: Exception) {
        null   // 잘못된 URL(IllegalArgumentException) 등 — 호출한 루프가 죽지 않게
    }

    /** register()로 받은 폰의 대시캠 망 IP(재등록에 사용) */
    @Volatile private var lastLocalIp = ""
    /** 토큰이 있는데 등록(client.cgi)이 연속으로 인증 거부된 횟수 */
    private val regFails = AtomicInteger(0)
    private val lastReRegister = AtomicLong(0)
    private val lastSignWarn = AtomicLong(0)

    private fun signedUrl(cgi: String, params: List<Pair<String, String>>, token: String) =
        "$base/cgi-bin/$cgi" + Proto.signedQuery(cgi, params, System.currentTimeMillis() / 1000, token)

    /**
     * 와이파이 라이브로 내보낼 카메라 선택. 공식 앱(HisiCommand.java 디컴파일)의 setwifistream.cgi -sensor=<0|1>.
     * A810 실기기: RTSP는 주소와 상관없이 한 화면만 주므로(/livestream/13도 전방) 이 설정으로 후방을 고른다.
     * 거부되면 setrearview.cgi -enable=<0|1>도 시도. (응답 요약)
     */
    fun setLiveSensor(rear: Boolean): String {
        val v = if (rear) "1" else "0"
        val a = call("setwifistream.cgi", listOf("sensor" to v))
        var note = "setwifistream -sensor=$v → ${a?.take(80) ?: "응답 없음"}"
        if (Proto.resultCode(a) != Proto.RC_OK) {
            val b = call("setrearview.cgi", listOf("enable" to v))
            note += " / setrearview -enable=$v → ${b?.take(80) ?: "응답 없음"}"
        }
        val st = call("getdvrstate.cgi")
        Bus.log("라이브 카메라 ${if (rear) "후방" else "전방"}: $note · 상태 ${st?.take(140) ?: ""}")
        return note
    }

    /** 서명된 전체 URL(페어링 전이면 null) — MJPEG 같은 스트림 요청용 */
    fun signedUrlFor(cgi: String, params: List<Pair<String, String>> = emptyList()): String? =
        prefs.camToken.takeIf { it.isNotEmpty() }?.let { signedUrl(cgi, params, it) }

    /**
     * 서명 요청. 토큰이 없으면 무인증 요청(-act=get, M310 방식)을 보내 보고, -6677이면 페어링이 필요하다고 표시한다.
     * 토큰이 있을 때:
     *  - -6679(토큰 무효): 토큰을 버리고 다시 페어링하게 한다.
     *  - -6677(등록 안 됨): client.cgi로 다시 등록한다. 등록 자체가 계속(5번) 거부되면 토큰을 버린다.
     *  - -6678(서명 불일치): 로그만 남긴다(시계·형식 문제일 수 있어 토큰은 유지).
     */
    fun call(cgi: String, params: List<Pair<String, String>> = emptyList()): String? {
        val token = prefs.camToken
        val body = if (token.isEmpty()) {
            val q = (listOf("act" to "get") + params).joinToString("&") { "-${it.first.removePrefix("-")}=${it.second}" }
            getText("$base/cgi-bin/$cgi?$q")
        } else {
            getText(signedUrl(cgi, params, token))
        }
        val rc = Proto.resultCode(body)
        if (token.isEmpty()) {
            if (rc == Proto.RC_NOT_REGISTERED) Bus.set { it.copy(needPair = true) }
            return body
        }
        when (rc) {
            Proto.RC_BAD_TOKEN -> dropToken(token, "대시캠이 저장된 토큰을 무효로 판단(-6679) → 다시 페어링 필요")
            Proto.RC_NOT_REGISTERED -> {
                if (cgi == "client.cgi") {
                    if (regFails.incrementAndGet() >= 5) dropToken(token, "대시캠이 등록을 계속 거부함(-6677) → 다시 페어링 필요")
                } else reRegister()
            }
            Proto.RC_BAD_SIGN -> {
                val now = System.currentTimeMillis()
                val last = lastSignWarn.get()
                if (now - last > 60_000 && lastSignWarn.compareAndSet(last, now)) Bus.log("대시캠 서명 거부(-6678): $cgi — 응답 ${body?.take(80)}")
            }
            null -> {}
            else -> if (cgi == "client.cgi") regFails.set(0)
        }
        return body
    }

    private fun dropToken(token: String, why: String) {
        synchronized(this) {
            if (prefs.camToken != token) return   // 이미 다른 스레드가 처리(또는 새로 페어링됨)
            prefs.camToken = ""
            regFails.set(0)
        }
        Bus.log(why)
        Bus.set { it.copy(paired = false, needPair = true) }
    }

    /** -6677을 받으면 등록을 다시 한다(5초에 한 번만) */
    private fun reRegister() {
        val ip = lastLocalIp.takeIf { it.isNotEmpty() } ?: return
        val now = System.currentTimeMillis()
        val last = lastReRegister.get()
        if (now - last < 5_000 || !lastReRegister.compareAndSet(last, now)) return
        call("client.cgi", registerParams(ip))
    }

    private fun registerParams(ip: String) = listOf("operation" to "register", "ip" to ip)

    /**
     * 페어링. 대시캠 화면에 연결 승인 요청이 뜨면 카메라 버튼을 눌러야 한다(물리 승인).
     *  1) BindByBanya(-usr=16hex). 새 펌웨어는 토큰을 바로 준다 → client.cgi 등록이 되면 완료.
     *  2) 아니면 timestamp로 UserconfirmByBanya를 60초 동안 2초마다 확인(사용자가 대시캠 버튼으로 승인).
     *  예전 형식('&'로 시작하는 쿼리)은 뒤쪽 예비로만 시도한다. 모든 원본 응답을 로그로 남긴다.
     */
    suspend fun pair(onWait: (String) -> Unit): Boolean {
        val uid = Proto.newUserId()
        val now = System.currentTimeMillis() / 1000
        val key = Proto.pairKey(uid)
        val bindForms = listOf(
            "?-usr=$uid&-signkey=$key",
            "?&-usr=$uid&-signkey=$key",
            "?&-usr=$uid&-timestamp=$now&-signkey=$key",
            "?-act=set&-usr=$uid&-signkey=$key",
        )
        var bindToken: String? = null; var ts: String? = null; var form = -1
        for ((i, q) in bindForms.withIndex()) {
            val bind = getText("$base/cgi-bin/BindByBanya.cgi$q")
            val r = Proto.parsePair(bind)
            Bus.log("페어링 요청 형식${i + 1} 응답(${Proto.rcText(r.rc)}): ${bind?.take(160) ?: "없음"}")
            if (r.rc == Proto.RC_REJECTED) { Bus.log("대시캠이 연결을 거부함(-6675)"); Bus.set { it.copy(pairing = null) }; return false }
            if (r.token != null || r.ts != null) { bindToken = r.token; ts = r.ts; form = i; break }
        }
        if (form < 0) {
            Bus.log("페어링 실패: 대시캠이 어떤 요청 형식도 받지 않음(위 응답을 서버 관리 UI의 폰 로그에서 확인)")
            Bus.set { it.copy(pairing = null) }
            return false
        }
        // 새 펌웨어: 바인드 응답에 토큰이 바로 온다 → 등록이 되면 승인 단계 없이 완료
        if (bindToken != null) {
            val reg = registerWith(bindToken)
            Bus.log("바인드 토큰으로 등록 시도: ${Proto.rcText(Proto.resultCode(reg))} ${reg?.take(120) ?: ""}")
            if (Proto.resultCode(reg) == Proto.RC_OK) return finishPair(bindToken, uid, form, registered = true)
            if (ts == null) {
                // 승인 단계로 갈 수 없음: 등록만 실패했으므로 토큰은 저장하고 연결 유지 루프에 맡긴다
                return finishPair(bindToken, uid, form, registered = false)
            }
        }
        val stamp = ts ?: return false
        onWait("대시캠에서 연결 승인 버튼을 눌러 주세요 (60초)")
        Bus.set { it.copy(pairing = "대시캠 화면·음성 안내에 따라 대시캠 버튼을 눌러 승인하세요 (60초)") }
        val confirmKey = Proto.pairKey(stamp)
        val confirmForms = listOf(
            "?-timestamp=$stamp&-signkey=$confirmKey",
            "?&-timestamp=$stamp&-signkey=$confirmKey",
            "?&-usr=$uid&-timestamp=$stamp&-signkey=$confirmKey",
        )
        var lastResp: String? = null
        repeat(30) { n ->
            for (q in confirmForms) {
                val c = getText("$base/cgi-bin/UserconfirmByBanya.cgi$q")
                val r = Proto.parsePair(c)
                if (c != lastResp) { lastResp = c; Bus.log("승인 대기 응답(${Proto.rcText(r.rc)}): ${c?.take(120) ?: "없음"}") }
                if (r.rc == Proto.RC_REJECTED) {
                    Bus.log("대시캠에서 연결을 거부함(-6675)")
                    Bus.set { it.copy(pairing = null) }
                    return false
                }
                if (r.rc == Proto.RC_OK) {
                    val token = r.token ?: bindToken
                    if (token == null) {
                        Bus.log("승인은 됐지만 응답에 토큰이 없음: ${c?.take(160)}")
                        Bus.set { it.copy(pairing = null) }
                        return false
                    }
                    val reg = registerWith(token)
                    Bus.log("등록(client.cgi): ${Proto.rcText(Proto.resultCode(reg))}")
                    return finishPair(token, uid, form, registered = Proto.resultCode(reg) == Proto.RC_OK)
                }
            }
            if (n % 5 == 4) Bus.set { it.copy(pairing = "대시캠 버튼을 눌러 승인하세요 (${60 - (n + 1) * 2}초 남음)") }
            delay(2000)
        }
        Bus.log("페어링 시간 초과 — 대시캠 버튼 승인이 없었음")
        Bus.set { it.copy(pairing = null) }
        return false
    }

    private fun registerWith(token: String): String? {
        val ip = lastLocalIp.takeIf { it.isNotEmpty() } ?: "192.168.0.20"
        return getText(signedUrl("client.cgi", registerParams(ip), token))
    }

    private fun finishPair(token: String, uid: String, form: Int, registered: Boolean): Boolean {
        prefs.camToken = token
        prefs.camUserId = uid
        regFails.set(0)
        Bus.log("페어링 완료(요청 형식${form + 1})" + if (registered) "" else " — 등록은 연결 유지 신호로 재시도")
        Bus.set { it.copy(paired = true, needPair = false, pairing = null) }
        return true
    }

    /** 공식 앱처럼 몇 초마다 보내는 연결 유지 신호(= client.cgi 등록) */
    fun register(localIp: String) {
        if (localIp.isNotEmpty()) lastLocalIp = localIp
        if (prefs.camToken.isEmpty()) return
        call("client.cgi", registerParams(localIp))
    }

    /** 실시간 영상(RTSP /livestream/12·13)을 켠다. 공식 앱은 라이브 전에 반드시 호출한다. */
    fun enableLive(on: Boolean = true): String? =
        if (prefs.camToken.isEmpty()) null else call("setremoteliveenable.cgi", listOf("enable" to if (on) "1" else "0"))

    /**
     * 녹화 파일 목록(서명 getfilelist.cgi). type은 Normal|Event|Parking(이름을 먼저, 안 되면 숫자 코드).
     * 100개씩 페이지를 넘기며, 썸네일(.s_) 항목은 뺀다. 각 항목의 url(path/name)로 받는다.
     */
    fun fileList(type: String, maxPages: Int = 50): List<Proto.CamFile> {
        val code = Proto.FILE_TYPE_CODES[type]
        val typeArgs = listOfNotNull(type, code).distinct()
        for (t in typeArgs) {
            val out = ArrayList<Proto.CamFile>()
            var start = 0
            var okAny = false
            for (page in 0 until maxPages) {
                val body = call("getfilelist.cgi", listOf("start" to "$start", "end" to "${start + 99}", "type" to t))
                val fl = Proto.parseFileList(body, code)
                if (fl.rc != Proto.RC_OK) break
                okAny = true
                out += fl.files
                if (fl.rawCount < 100) break
                start += 100
            }
            if (okAny) return out.distinctBy { it.url }
        }
        return emptyList()
    }

    private fun isJson(r: Response) = r.header("Content-Type")?.contains("json", ignoreCase = true) == true

    /** 파일 크기 확인. HEAD를 먼저 쓰고, HEAD를 거부하는 펌웨어면 Range GET(0-0)의 Content-Range로 확인. 없으면 null */
    fun size(path: String): Long? = try {
        val head = client().newCall(Request.Builder().url(base + path).head().build()).execute().use { r ->
            // 없는 파일에 200 + JSON 오류를 주는 펌웨어가 있다 → JSON은 파일로 보지 않는다
            if ((r.code == 200 || r.code == 206) && !isJson(r)) r.header("Content-Length")?.toLongOrNull()?.takeIf { it >= 0 } else null
        }
        head ?: client().newCall(Request.Builder().url(base + path).header("Range", "bytes=0-0").build()).execute().use { r ->
            when (r.code) {
                206 -> Proto.parseContentRange(r.header("Content-Range"))?.total
                200 -> r.header("Content-Length")?.toLongOrNull()?.takeIf { it >= 0 && !isJson(r) }
                else -> null
            }
        }
    } catch (_: Exception) { null }

    private fun readUpTo(src: BufferedSource, max: Long): ByteArray {
        val buf = Buffer()
        var left = max
        while (left > 0) {
            val n = src.read(buf, left)
            if (n < 0) break
            left -= n
        }
        return buf.readByteArray()
    }

    /**
     * Range GET. 파일 끝부분(GPS 로그 tail)·이어받기에 쓴다.
     * 요청한 구간 길이(최대 MAX_RANGE_BYTES)만큼만 읽는다. 206인데 시작 위치가 다르면 버린다.
     * Range를 무시하고 200 전체를 주는 펌웨어면 앞부분을 건너뛰고 필요한 만큼만 읽는다(전체를 메모리에 올리지 않음).
     */
    fun range(path: String, from: Long, to: Long? = null): ByteArray? = try {
        val want = Proto.rangeLength(from, to, MAX_RANGE_BYTES)
        if (from < 0 || want <= 0) null
        else client().newCall(Request.Builder().url(base + path).header("Range", "bytes=$from-${to ?: ""}").build()).execute().use { r ->
            val body = r.body
            when {
                body == null -> null
                r.code == 206 -> {
                    val cr = Proto.parseContentRange(r.header("Content-Range"))
                    if (cr != null && cr.start != from) null else readUpTo(body.source(), want)
                }
                r.code == 200 && !isJson(r) && from <= MAX_SKIP_BYTES -> {
                    val src = body.source()
                    if (from > 0) src.skip(from)
                    readUpTo(src, want)
                }
                else -> null
            }
        }
    } catch (_: Exception) { null }
}
