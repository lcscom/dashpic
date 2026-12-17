package app.withpic.dashpic

import java.io.BufferedInputStream
import java.net.InetSocketAddress

/** 진단 결과 한 줄. ok=null은 정보성 */
data class DiagItem(val ok: Boolean?, val title: String, val detail: String = "")

/**
 * A810 펌웨어별 차이를 실기기에서 확인한다.
 * 실측(2026-12, A810): 80·554 열림 / 무인증 API는 -6677 / RTSP DESCRIBE는 어떤 경로에도 200 OK
 *  → 200 OK만으로는 판정 불가. SDP 본문에 실제 비디오 트랙(m=video)과 코덱이 있는지까지 본다.
 */
object Diag {
    val RTSP_PATHS = listOf(
        "/liveRTSP/av4", "/liveRTSP/livestream/12", "/livestream/12", "/liveRTSP/livestream/11",
        "/livestream/11", "/liveRTSP/av1", "/liveRTSP/av2", "/xxx.mov", "/live",
    )

    data class Sdp(val status: String, val video: String?, val tracks: Int)

    fun run(prefs: Prefs, links: Links, api: CamApi): List<DiagItem> {
        val out = mutableListOf<DiagItem>()
        val net = links.cam ?: return listOf(DiagItem(false, "대시캠 Wi-Fi 미연결", "홈에서 시작을 누르고 대시캠 연결을 기다리세요"))
        val host = prefs.camHost
        out += DiagItem(true, "대시캠 Wi-Fi", "${prefs.ssid} · 대시캠 $host · 폰 ${links.camLocalIp} · ${if (links.camVia == "system") "폰 Wi-Fi 설정" else "앱 자동 연결"}")

        val ports = listOf(80 to "HTTP", 554 to "RTSP", 21 to "FTP")
        out += DiagItem(null, "포트", ports.joinToString(" · ") { (p, n) ->
            val open = runCatching { net.socketFactory.createSocket().use { it.connect(InetSocketAddress(host, p), 1500) }; true }.getOrDefault(false)
            "$n $p ${if (open) "열림" else "닫힘"}"
        })

        val unsigned = api.call("getdeviceattr.cgi")
        val paired = prefs.camToken.isNotEmpty()
        when {
            paired -> {
                val attr = api.call("getdeviceattr.cgi")
                val ok = CamApi.ok(attr)
                out += DiagItem(ok, "인증(페어링)", if (ok) "정상 · ${CamApi.json(attr)?.optJSONObject("Result")?.let { "${it.optString("name")} ${it.optString("softversion")}" } ?: ""}"
                    else "저장된 인증이 거부됨(${attr?.take(80)}) → 다시 페어링")
                for (cgi in listOf("getgpsstatus.cgi", "getsdstate.cgi", "getdvrstate.cgi", "getadasattr.cgi", "getfilecount.cgi")) {
                    val b = api.call(cgi)
                    val rc = CamApi.json(b)?.optString("ResultCode")
                    out += DiagItem(rc == "0", cgi.removeSuffix(".cgi"), when (rc) { "0" -> (CamApi.json(b)?.opt("Result")?.toString() ?: "").take(140); "-4444" -> "이 모델에 없음"; null -> "응답 없음"; else -> "ResultCode $rc" })
                }
            }
            CamApi.needsAuth(unsigned) -> out += DiagItem(false, "인증(페어링)", "필요 — 대시캠이 -6677로 거부. 정차 후 [페어링] → 대시캠 버튼 승인")
            unsigned == null -> out += DiagItem(false, "대시캠 API", "응답 없음")
            else -> out += DiagItem(true, "대시캠 API", "무인증 허용 · ${unsigned.take(120)}")
        }

        val gps = GpsTail.CANDIDATES.firstNotNullOfOrNull { p -> api.size(p)?.let { p to it } }
        out += DiagItem(gps != null, "카메라 GPS 로그", gps?.let { "${it.first} (${it.second / 1024} KB)" } ?: if (paired) "찾지 못함" else "찾지 못함 — 페어링 후 다시 확인")

        // RTSP: SDP의 비디오 트랙으로 판정
        val results = RTSP_PATHS.map { it to describe(links, host, it) }
        val withVideo = results.filter { it.second.video != null }
        val codecs = withVideo.map { it.second.video }.distinct()
        if (withVideo.isEmpty()) {
            out += DiagItem(false, "실시간 영상(RTSP)", "모든 경로가 비디오 트랙 없음 · 예: ${results.first().second.status}" +
                if (!paired) " — 페어링 후 다시 확인" else "")
        } else {
            val best = withVideo.first().first
            prefs.livePath = best
            out += DiagItem(true, "실시간 영상(RTSP)", "비디오 있는 경로 ${withVideo.size}개 · 코덱 ${codecs.joinToString()} · 저장: $best")
            out += DiagItem(null, "경로별", withVideo.joinToString("\n") { "${it.first} → ${it.second.video} (트랙 ${it.second.tracks})" })
        }
        return out
    }

    /** DESCRIBE 응답 전체(헤더+SDP)를 읽어 비디오 트랙·코덱 확인 */
    fun describe(links: Links, host: String, path: String): Sdp = runCatching {
        links.cam!!.socketFactory.createSocket().use { s ->
            s.connect(InetSocketAddress(host, 554), 2000); s.soTimeout = 3000
            s.getOutputStream().write("DESCRIBE rtsp://$host:554$path RTSP/1.0\r\nCSeq: 2\r\nAccept: application/sdp\r\nUser-Agent: DashPic\r\n\r\n".toByteArray())
            val inp = BufferedInputStream(s.getInputStream())
            val head = StringBuilder()
            while (!head.endsWith("\r\n\r\n")) { val c = inp.read(); if (c < 0) break; head.append(c.toChar()); if (head.length > 8192) break }
            val status = head.lineSequence().firstOrNull()?.trim() ?: "응답 없음"
            val len = Regex("(?i)content-length:\\s*(\\d+)").find(head)?.groupValues?.get(1)?.toInt() ?: 0
            val body = ByteArray(len.coerceAtMost(16384)).also { var o = 0; while (o < it.size) { val n = inp.read(it, o, it.size - o); if (n < 0) break; o += n } }
            val sdp = String(body)
            val media = sdp.lines().filter { it.startsWith("m=") }
            val video = if (media.any { it.startsWith("m=video") })
                Regex("a=rtpmap:\\d+ ([A-Za-z0-9-]+)/").findAll(sdp).map { it.groupValues[1] }.firstOrNull { it.uppercase().startsWith("H26") || it.uppercase() == "MJPEG" || it.uppercase() == "JPEG" } ?: "video"
            else null
            Sdp(status, video, media.size)
        }
    }.getOrElse { Sdp("오류 ${it.javaClass.simpleName}", null, 0) }
}
