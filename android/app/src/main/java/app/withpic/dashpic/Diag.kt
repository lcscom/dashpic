package app.withpic.dashpic

import android.net.Network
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
    /** A810 공식 앱 기준: 전방 /livestream/12, 후방 /livestream/13 (setremoteliveenable.cgi -enable=1 후). 나머지는 예비 */
    val RTSP_PATHS = listOf(
        "/livestream/12", "/livestream/13", "/liveRTSP/av4", "/liveRTSP/av5", "/liveRTSP/livestream/12",
        "/liveRTSP/livestream/11", "/livestream/11", "/liveRTSP/av1", "/liveRTSP/av2", "/xxx.mov", "/live",
    )
    /** 후방 전용 경로(라이브 기본 경로로는 전방을 우선 저장) */
    val REAR_PATHS = setOf("/livestream/13", "/liveRTSP/av5")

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
                    else "거부됨: ${CamApi.rcText(attr)} · ${attr?.take(80) ?: ""}")
                for (cgi in listOf("getgpsstatus.cgi", "getsdstate.cgi", "getdvrstate.cgi", "getadasattr.cgi", "getfilecount.cgi")) {
                    val b = api.call(cgi)
                    val rc = Proto.resultCode(b)
                    out += DiagItem(rc == "0", cgi.removeSuffix(".cgi"), if (rc == "0") (CamApi.json(b)?.opt("Result")?.toString() ?: "").take(140) else Proto.rcText(rc))
                }
            }
            CamApi.needsAuth(unsigned) -> out += DiagItem(false, "인증(페어링)", "필요 — ${CamApi.rcText(unsigned)}. 정차 후 [페어링] → 대시캠 버튼 승인")
            unsigned == null -> out += DiagItem(false, "대시캠 API", "응답 없음")
            else -> out += DiagItem(true, "대시캠 API", "무인증 허용 · ${unsigned.take(120)}")
        }

        val gps = GpsTail.CANDIDATES.firstNotNullOfOrNull { p -> api.size(p)?.let { p to it } }
        // A810(DR2810)은 페어링 후에도 GPS 로그 파일이 보이지 않는다(2026-12-18 실기기) — 위치는 폰 GPS로 기록하므로 문제가 아니다
        out += DiagItem(if (gps != null) true else if (paired) null else false, "카메라 GPS 로그",
            gps?.let { "${it.first} (${it.second / 1024} KB)" } ?: if (paired) "이 대시캠에는 없음 — 위치는 폰 GPS로 기록(정상)" else "찾지 못함 — 페어링 후 다시 확인")

        // RTSP: 공식 앱처럼 먼저 라이브를 켜고(setremoteliveenable -enable=1), SDP의 비디오 트랙으로 판정
        if (paired) {
            val live = api.enableLive(true)
            out += DiagItem(if (live == null) null else CamApi.ok(live), "라이브 켜기(setremoteliveenable)", CamApi.rcText(live))
        }
        val results = RTSP_PATHS.map { it to describe(net, host, it) }
        val withVideo = results.filter { it.second.video != null }
        val codecs = withVideo.map { it.second.video }.distinct()
        if (withVideo.isEmpty()) {
            out += DiagItem(false, "실시간 영상(RTSP)", "모든 경로가 비디오 트랙 없음 · 예: ${results.first().second.status}" +
                if (!paired) " — 페어링 후 다시 확인" else "")
        } else {
            val best = (withVideo.firstOrNull { it.first !in REAR_PATHS } ?: withVideo.first()).first
            prefs.livePath = best
            prefs.livePathRear = withVideo.firstOrNull { it.first in REAR_PATHS && it.first != best }?.first ?: ""
            val rear = withVideo.firstOrNull { it.first in REAR_PATHS }?.first
            out += DiagItem(true, "실시간 영상(RTSP)", "비디오 있는 경로 ${withVideo.size}개 · 후방 ${rear ?: "없음"} · 코덱 ${codecs.joinToString()} · 저장: $best")
            out += DiagItem(null, "경로별", withVideo.joinToString("\n") { "${it.first} → ${it.second.video} (트랙 ${it.second.tracks})" })
        }
        return out
    }

    /** DESCRIBE 응답 전체(헤더+SDP)를 읽어 비디오 트랙·코덱 확인 */
    fun describe(links: Links, host: String, path: String): Sdp =
        links.cam?.let { describe(it, host, path) } ?: Sdp("대시캠 Wi-Fi 미연결", null, 0)

    fun describe(net: Network, host: String, path: String): Sdp = runCatching {
        net.socketFactory.createSocket().use { s ->
            s.soTimeout = 3000
            s.connect(InetSocketAddress(host, 554), 2000)
            s.getOutputStream().write("DESCRIBE rtsp://$host:554$path RTSP/1.0\r\nCSeq: 2\r\nAccept: application/sdp\r\nUser-Agent: DashPic\r\n\r\n".toByteArray())
            val inp = BufferedInputStream(s.getInputStream())
            val head = StringBuilder()
            while (!head.endsWith("\r\n\r\n") && head.length <= 8192) { val c = inp.read(); if (c < 0) break; head.append(c.toChar()) }
            val status = head.lineSequence().firstOrNull()?.trim()?.takeIf { it.isNotEmpty() } ?: "응답 없음"
            val len = Regex("(?i)content-length:\\s*(\\d+)").find(head)?.groupValues?.get(1)?.toIntOrNull() ?: 0
            val body = ByteArray(len.coerceIn(0, 16384)).also { var o = 0; while (o < it.size) { val n = inp.read(it, o, it.size - o); if (n < 0) break; o += n } }
            val sdp = String(body, Charsets.ISO_8859_1)
            Sdp(status, Proto.sdpVideo(sdp), Proto.sdpTracks(sdp))
        }
    }.getOrElse { Sdp("오류 ${it.javaClass.simpleName}", null, 0) }
}
