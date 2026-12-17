package app.withpic.dashpic

import java.net.InetSocketAddress

/**
 * A810 펌웨어별 차이를 실기기에서 확인하는 진단.
 * 공개 자료로 A810의 RTSP 경로·서명 API 동작이 확정되지 않았기 때문에, 후보를 모두 두드려 결과를 보여주고
 * 성공한 라이브 경로는 설정에 저장한다.
 */
object Diag {
    /** 70mai 계열에서 보고된 RTSP 경로(Pro/M300: /livestream/12, 1S·A800S: /liveRTSP/av4, A800SE 후방: /liveRTSP/livestream/12) + Novatek 기본값 */
    val RTSP_PATHS = listOf(
        "/liveRTSP/av4", "/liveRTSP/livestream/12", "/livestream/12", "/liveRTSP/livestream/11",
        "/livestream/11", "/liveRTSP/av1", "/liveRTSP/av2", "/xxx.mov", "/live", "/",
    )

    fun run(prefs: Prefs, links: Links, api: CamApi): List<String> {
        val out = mutableListOf<String>()
        val net = links.cam ?: return listOf("대시캠 Wi-Fi 미연결 — 먼저 시작을 누르세요")
        val host = prefs.camHost

        for (port in listOf(80, 554, 21, 3333, 8192)) {
            val open = runCatching { net.socketFactory.createSocket().use { it.connect(InetSocketAddress(host, port), 1500) }; true }.getOrDefault(false)
            out += "TCP $port: ${if (open) "열림" else "닫힘"}"
        }

        out += "HEAD ///mnt/sd/ → ${api.size("///mnt/sd/")?.let { "200 ($it)" } ?: "실패/403"}"
        for (p in listOf("///mnt/sd/GPSData000001.txt", "///mnt/sd/.GPS/GPSData000001.txt", "/mnt/sd/GPSData000001.txt")) {
            out += "GPS 로그 $p → ${api.size(p)?.let { "${it}B" } ?: "없음"}"
        }

        val savedToken = prefs.camToken
        prefs.camToken = ""
        val unsigned = api.call("getdeviceattr.cgi")
        out += "무인증 getdeviceattr → ${unsigned?.take(200) ?: "응답 없음"}" +
            if (CamApi.needsAuth(unsigned)) "  ← -6677 = 인증 필요(페어링하면 해결)" else ""
        prefs.camToken = savedToken
        if (savedToken.isNotEmpty()) {
            out += "서명 getdeviceattr → ${api.call("getdeviceattr.cgi")?.take(200) ?: "응답 없음"}"
            out += "서명 getgpsstatus → ${api.call("getgpsstatus.cgi")?.take(200) ?: "응답 없음"}"
            out += "서명 getadasattr → ${api.call("getadasattr.cgi")?.take(200) ?: "응답 없음"}"
            out += "서명 getfilecount → ${api.call("getfilecount.cgi")?.take(200) ?: "응답 없음"}"
        } else out += "페어링 전: 서명 API 테스트 생략"

        var found: String? = null
        for (path in RTSP_PATHS) {
            val status = rtspDescribe(links, host, path)
            out += "RTSP $path → $status"
            if (found == null && status.startsWith("RTSP/1.0 200")) found = path
        }
        if (found != null) { prefs.livePath = found; out += "▶ 라이브 경로 저장: $found" }
        return out
    }

    private fun rtspDescribe(links: Links, host: String, path: String): String = runCatching {
        links.cam!!.socketFactory.createSocket().use { s ->
            s.connect(InetSocketAddress(host, 554), 2000); s.soTimeout = 3000
            val url = "rtsp://$host:554$path"
            s.getOutputStream().write("DESCRIBE $url RTSP/1.0\r\nCSeq: 1\r\nAccept: application/sdp\r\nUser-Agent: DashPic\r\n\r\n".toByteArray())
            s.getInputStream().bufferedReader().readLine() ?: "응답 없음"
        }
    }.getOrElse { "오류 ${it.javaClass.simpleName}" }
}
