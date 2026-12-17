package app.withpic.dashpic

import kotlinx.coroutines.delay
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.IOException

/**
 * 70mai 대시캠 로컬 HTTP API.
 *
 * 근거(조사 결과):
 *  - 페어링 솔트·서명: alu.dog의 A500S 캡처 로그로 검증
 *      md5("1935132"+SALT) = b2426fa0…, md5("1609430587"+SALT) = 6a75e504… (로그 값과 일치)
 *  - 일반 요청 서명: md5("<cgi>?&-k=v…&-timestamp=<ts>" + token) → &-signkey=
 *  - 명령 목록: 공식 앱 디컴파일(XuZhen86/70MaiM300Toolbox HisiCommand.java)
 *  - 파일 직접 경로·GPS 로그: A800SE 실측(davewins/70mai-dashcam-sync)
 * A810(Novatek NT98529)에서 서명 API가 그대로 동작하는지는 미검증 → 진단 화면에서 확인.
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
        val SLOW = listOf("getAllMenu.cgi", "getdvrlog.cgi")

        /** 서버(원격)에서 실행을 허용하는 명령. 설정 변경·포맷·리셋·삭제는 막는다. Wi-Fi 비밀번호가 담긴 getwifi도 제외. */
        val REMOTE_ALLOW = (TELEMETRY + SLOW + listOf(
            "getfilelist.cgi", "getgpsfilelist.cgi", "getgpsstoragedata.cgi",
            "photo.cgi", "setrearview.cgi", "setwifistream.cgi",
        )).toSet()

        fun md5(s: String): String = Proto.md5(s)

        fun json(body: String?): JSONObject? = body?.let {
            runCatching { JSONObject(it.replace(",\n]}", "]}").replace(",]}", "]}")) }.getOrNull()
        }

        fun ok(body: String?): Boolean = json(body)?.optString("ResultCode") == "0"

        /** 실기기(A810, 2026-12) 확인: 인증 없는 요청·잘못된 서명에 ResultCode -6677로 답한다. */
        const val RC_AUTH = "-6677"
        fun needsAuth(body: String?): Boolean = json(body)?.optString("ResultCode") == RC_AUTH
    }

    private val base get() = "http://${prefs.camHost}"

    private fun client() = http() ?: throw IOException("대시캠 Wi-Fi 미연결")

    fun getText(url: String, timeoutOk: Boolean = true): String? = try {
        client().newCall(Request.Builder().url(url).header("User-Agent", "70mai").build()).execute().use { r ->
            if (r.isSuccessful) r.body?.string() else null
        }
    } catch (e: IOException) { if (!timeoutOk) throw e; null }

    private var authFails = 0

    /**
     * 서명 요청. 토큰이 없으면 무인증 요청(-act=get, M310 방식)을 보내 보고, -6677이면 페어링이 필요하다고 표시한다.
     * 토큰이 있는데 -6677이 연속 3번 오면(대시캠 초기화·다른 폰 페어링 등) 토큰을 버리고 다시 페어링하게 한다.
     */
    fun call(cgi: String, params: List<Pair<String, String>> = emptyList()): String? {
        val token = prefs.camToken
        val body = if (token.isEmpty()) {
            val q = (listOf("act" to "get") + params).joinToString("&") { "-${it.first}=${it.second}" }
            getText("$base/cgi-bin/$cgi?$q")
        } else {
            getText("$base/cgi-bin/$cgi" + Proto.signedQuery(cgi, params, System.currentTimeMillis() / 1000, token))
        }
        if (needsAuth(body)) {
            if (token.isEmpty()) Bus.set { it.copy(needPair = true) }
            else if (++authFails >= 3) {
                Bus.log("대시캠이 저장된 인증을 거부함 → 다시 페어링 필요")
                prefs.camToken = ""; authFails = 0
                Bus.set { it.copy(paired = false, needPair = true) }
            }
        } else if (body != null) authFails = 0
        return body
    }

    /**
     * 공식 앱과 같은 페어링. 대시캠 화면에 연결 승인 요청이 뜨면 카메라 버튼을 눌러야 한다(물리 승인).
     */
    suspend fun pair(onWait: (String) -> Unit): Boolean {
        val uid = (1_000_000..9_999_999).random().toString()
        val now = System.currentTimeMillis() / 1000
        // 1번이 A500S 캡처로 검증된 형식. A810(Novatek) 펌웨어 차이에 대비해 변형을 차례로 시도하고 응답을 모두 기록한다.
        val bindForms = listOf(
            "?&-usr=$uid&-signkey=${Proto.pairKey(uid)}",
            "?&-usr=$uid&-timestamp=$now&-signkey=${Proto.pairKey(uid)}",
            "?-act=set&-usr=$uid&-signkey=${Proto.pairKey(uid)}",
        )
        var token = ""; var ts = ""; var form = -1
        for ((i, q) in bindForms.withIndex()) {
            val bind = getText("$base/cgi-bin/BindByBanya.cgi$q")
            Bus.log("페어링 요청 형식${i + 1} 응답: ${bind?.take(160) ?: "없음"}")
            val res = json(bind)?.optJSONObject("Result")
            token = res?.optString("Token").orEmpty(); ts = res?.optString("timestamp").orEmpty()
            if (token.isNotEmpty() && ts.isNotEmpty()) { form = i; break }
        }
        if (form < 0) {
            Bus.log("페어링 실패: 대시캠이 어떤 요청 형식도 받지 않음(위 응답을 서버 관리 UI의 폰 로그에서 확인)")
            Bus.set { it.copy(pairing = null) }
            return false
        }
        onWait("대시캠에서 연결 승인 버튼을 눌러 주세요 (60초)")
        Bus.set { it.copy(pairing = "대시캠 화면·음성 안내에 따라 대시캠 버튼을 눌러 승인하세요 (60초)") }
        val confirmForms = listOf(
            "?&-timestamp=$ts&-signkey=${Proto.pairKey(ts)}",
            "?&-usr=$uid&-timestamp=$ts&-signkey=${Proto.pairKey(ts)}",
        )
        var lastResp: String? = null
        repeat(30) { n ->
            for (q in confirmForms) {
                val c = getText("$base/cgi-bin/UserconfirmByBanya.cgi$q")
                if (c != lastResp) { lastResp = c; Bus.log("승인 대기 응답: ${c?.take(120) ?: "없음"}") }
                if (ok(c)) {
                    prefs.camToken = token
                    prefs.camUserId = uid
                    Bus.log("페어링 완료(요청 형식${form + 1})")
                    Bus.set { it.copy(paired = true, needPair = false, pairing = null) }
                    return true
                }
            }
            if (n % 5 == 4) Bus.set { it.copy(pairing = "대시캠 버튼을 눌러 승인하세요 (${60 - (n + 1) * 2}초 남음)") }
            delay(2000)
        }
        Bus.log("페어링 시간 초과 — 대시캠 버튼 승인이 없었음")
        Bus.set { it.copy(pairing = null) }
        return false
    }

    /** 공식 앱처럼 몇 초마다 보내는 연결 유지 신호 */
    fun register(localIp: String) {
        if (prefs.camToken.isEmpty()) return
        call("client.cgi", listOf("operation" to "register", "ip" to localIp))
    }

    /** 파일 크기 확인. HEAD를 먼저 쓰고, HEAD를 거부하는 펌웨어면 Range GET(0-0)의 Content-Range로 확인. 없으면 null */
    fun size(path: String): Long? = try {
        val head = client().newCall(Request.Builder().url(base + path).head().build()).execute().use { r ->
            if (r.code == 200 || r.code == 206) r.header("Content-Length")?.toLongOrNull() else null
        }
        head ?: client().newCall(Request.Builder().url(base + path).header("Range", "bytes=0-0").build()).execute().use { r ->
            when (r.code) {
                206 -> r.header("Content-Range")?.substringAfter('/')?.toLongOrNull()
                200 -> r.header("Content-Length")?.toLongOrNull()?.takeIf { r.header("Content-Type")?.contains("json") != true }
                else -> null
            }
        }
    } catch (_: IOException) { null }

    /** Range GET. 파일 끝부분(GPS 로그 tail)·이어받기에 쓴다. */
    fun range(path: String, from: Long, to: Long? = null): ByteArray? = try {
        val r = "bytes=$from-${to ?: ""}"
        client().newCall(Request.Builder().url(base + path).header("Range", r).build()).execute().use {
            if (it.code == 206 || it.code == 200) it.body?.bytes() else null
        }
    } catch (_: IOException) { null }
}
