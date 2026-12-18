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
        links.camWifiInfo()?.let { w ->
            val slow = w.startsWith("2.4GHz")
            out += DiagItem(if (slow) false else null, "Wi-Fi 대역·속도", w + if (slow) "\n2.4GHz는 대역폭이 좁아 받기가 느립니다. 대시캠이 5GHz를 지원하면 70mai 앱의 대시캠 설정에서 Wi-Fi 대역을 5GHz로 바꾸세요" else "")
        }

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
                for (cgi in listOf("getgpsstatus.cgi", "getsdstate.cgi", "getdvrstate.cgi", "getadasattr.cgi", "getfilecount.cgi", "getrearstatus.cgi", "getwifi.cgi", "getvideoencode.cgi", "getbacksensor.cgi", "getgpsfilelist.cgi", "getstreamlicensed.cgi")) {
                    val b = api.call(cgi)
                    val rc = Proto.resultCode(b)
                    val optional = cgi in setOf("getrearstatus.cgi", "getwifi.cgi", "getvideoencode.cgi", "getbacksensor.cgi", "getgpsfilelist.cgi", "getstreamlicensed.cgi")
                    out += DiagItem(if (rc == "0") true else if (optional) null else false, cgi.removeSuffix(".cgi"),
                        if (rc == "0") (CamApi.json(b)?.opt("Result")?.toString() ?: "").take(400) else Proto.rcText(rc) + " " + (b?.take(80) ?: ""))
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
        if (paired) out += albumChecks(prefs, links, api)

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
            // 실제로 영상 데이터가 흐르는지: SETUP→PLAY까지 해 보고 2초간 받은 양을 잰다.
            // 서버 라이브는 터널(TCP)로만 갈 수 있어 TCP(interleaved) 지원 여부가 중요하다.
            val tcp = playProbe(net, host, best, tcp = true)
            val udp = playProbe(net, host, best, tcp = false)
            Bus.log("RTSP 전송 시험 $best — TCP: ${tcp.second} / UDP: ${udp.second}")
            out += DiagItem(if (tcp.first) true else false, "영상 전송(RTSP PLAY)",
                "TCP(서버 라이브용): ${tcp.second}\nUDP(폰 미리보기 예비): ${udp.second}")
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

    /** RTSP 응답 머리(+본문) 하나 읽기 */
    private fun readResp(inp: BufferedInputStream): Pair<String, String> {
        // A810(Novatek)은 SETUP 직후부터 영상 프레임($ 채널 길이 데이터)을 보내, 응답 앞에 프레임이 끼어 온다 → 건너뛴다
        while (true) {
            inp.mark(4)
            val b = inp.read()
            if (b < 0) return "" to ""
            if (b != '$'.code) { inp.reset(); break }
            inp.read(); val hi = inp.read(); val lo = inp.read()
            if (lo < 0) return "" to ""
            var n = (hi shl 8) or lo
            skippedBytes += n + 4
            while (n > 0) { val k = inp.skip(n.toLong()).toInt(); if (k > 0) n -= k else { if (inp.read() < 0) break; n-- } }
        }
        val head = StringBuilder()
        while (!head.endsWith("\r\n\r\n") && head.length <= 8192) { val c = inp.read(); if (c < 0) break; head.append(c.toChar()) }
        val len = Regex("(?i)content-length:\\s*(\\d+)").find(head)?.groupValues?.get(1)?.toIntOrNull() ?: 0
        val body = ByteArray(len.coerceIn(0, 16384)).also { var o = 0; while (o < it.size) { val n = inp.read(it, o, it.size - o); if (n < 0) break; o += n } }
        return head.toString() to String(body, Charsets.ISO_8859_1)
    }

    /**
     * 앨범(공식 앱과 같은 녹화 목록) → 썸네일 → 실제 파일 받기까지 한 번에 점검.
     * 앨범·자동 받기·업로드가 모두 이 세 단계에 기대므로, 어디서 막히는지 바로 보이게 한다.
     */
    private fun albumChecks(prefs: Prefs, links: Links, api: CamApi): List<DiagItem> {
        val out = mutableListOf<DiagItem>()
        var sample: Proto.CamFile? = null
        val lines = mutableListOf<String>()
        var anyOk = false
        for ((name, code) in listOf("Normal" to "4", "Event" to "1")) {
            var line = "$name: "
            for (t in listOf(name, code)) {
                val body = api.call("getfilelist.cgi", listOf("start" to "0", "end" to "9", "type" to t))
                val fl = Proto.parseFileList(body, code)
                if (fl.rc == Proto.RC_OK) {
                    anyOk = true
                    val other = fl.rawCount - fl.files.size
                    line += "-type=$t → ${fl.files.size}개" + (if (other > 0) " (다른 종류 ${other}개 섞임)" else "") +
                        (fl.files.firstOrNull()?.let { " · 예: ${it.path}/${it.name} ${(it.size ?: 0) / 1_000_000}MB" } ?: "")
                    if (sample == null) sample = fl.files.firstOrNull()
                    if (fl.files.isNotEmpty()) break
                } else line += "-type=$t 거부(${Proto.rcText(fl.rc)}) ${body?.take(60) ?: ""} / "
            }
            lines += line
        }
        out += DiagItem(anyOk && sample != null, "앨범 목록(getfilelist)", lines.joinToString("\n"))
        val f = sample ?: return out
        val http = links.camHttp ?: return out
        val host = prefs.camHost
        // 썸네일(.s_폴더의 THM)
        val thumb = Proto.thumbUrl(f)
        out += runCatching {
            http.newCall(okhttp3.Request.Builder().url("http://$host$thumb").build()).execute().use { r ->
                val b = r.body?.bytes() ?: ByteArray(0)
                val jpeg = b.size > 2 && b[0] == 0xFF.toByte() && b[1] == 0xD8.toByte()
                DiagItem(r.code == 200 && jpeg, "앨범 썸네일", "HTTP ${r.code} · ${b.size / 1024}KB · ${if (jpeg) "JPEG" else "JPEG 아님"} · $thumb")
            }
        }.getOrElse { DiagItem(false, "앨범 썸네일", "오류 ${it.message?.take(80)} · $thumb") }
        // 실제 파일 받기: 앞 2MB를 Range로 받아 속도 측정(이어받기 지원 여부 포함)
        out += runCatching {
            val t0 = System.nanoTime()
            http.newCall(okhttp3.Request.Builder().url("http://$host${f.url}").header("Range", "bytes=0-2097151").build()).execute().use { r ->
                var n = 0L
                r.body?.byteStream()?.use { ins -> val buf = ByteArray(65536); while (true) { val k = ins.read(buf); if (k < 0 || n >= 2_097_152) break; n += k } }
                val sec = (System.nanoTime() - t0) / 1e9
                val mbps = if (sec > 0) n / 1e6 / sec else 0.0
                DiagItem(r.code == 206 && n > 0, "클립 받기(대시캠 → 폰)",
                    "HTTP ${r.code}${if (r.code == 206) " 이어받기 지원" else if (r.code == 200) " 이어받기 미지원" else ""} · ${n / 1024}KB를 %.1f초 · %.1f MB/s · 1분 클립(약 %.0fMB) 약 %.0f초".format(
                        sec, mbps, (f.size ?: 0) / 1e6, if (mbps > 0) (f.size ?: 0) / 1e6 / mbps else 0.0))
            }
        }.getOrElse { DiagItem(false, "클립 받기(대시캠 → 폰)", "오류 ${it.message?.take(80)}") }
        return out
    }

    @Volatile private var skippedBytes = 0L

    /** DESCRIBE 응답의 Content-Base(대시캠이 재생 요청에 기대하는 주소). 없으면 null */
    fun contentBase(net: Network, host: String, path: String): String? = runCatching {
        net.socketFactory.createSocket().use { s ->
            s.soTimeout = 3000
            s.connect(InetSocketAddress(host, 554), 2000)
            s.getOutputStream().write("DESCRIBE rtsp://$host$path RTSP/1.0\r\nCSeq: 1\r\nAccept: application/sdp\r\nUser-Agent: DashPic\r\n\r\n".toByteArray())
            val (head, _) = readResp(BufferedInputStream(s.getInputStream()))
            Regex("(?i)content-base:\\s*(\\S+)").find(head)?.groupValues?.get(1)
        }
    }.getOrNull()

    private fun statusOf(head: String) = head.lineSequence().firstOrNull()?.trim()?.removePrefix("RTSP/1.0 ")?.takeIf { it.isNotEmpty() } ?: "응답 없음"

    /**
     * DESCRIBE → SETUP → PLAY 후 2초 동안 들어온 영상 데이터 양. (성공 여부, 사람이 읽을 요약)
     * tcp=true: RTP를 RTSP 연결 안에 끼워 받기(interleaved) — 서버 라이브(터널)는 이것만 가능
     * tcp=false: 대시캠 Wi-Fi에 묶은 UDP 소켓으로 받기
     */
    fun playProbe(net: Network, host: String, path: String, tcp: Boolean): Pair<Boolean, String> = runCatching {
        val url = "rtsp://$host:554$path"
        val udp = if (tcp) null else java.net.DatagramSocket(0).also { net.bindSocket(it); it.soTimeout = 500 }
        try {
            net.socketFactory.createSocket().use { s ->
                s.soTimeout = 4000
                s.connect(InetSocketAddress(host, 554), 2000)
                val out = s.getOutputStream()
                val inp = BufferedInputStream(s.getInputStream())
                out.write("DESCRIBE $url RTSP/1.0\r\nCSeq: 1\r\nAccept: application/sdp\r\nUser-Agent: DashPic\r\n\r\n".toByteArray())
                val (dHead, sdp) = readResp(inp)
                if (!statusOf(dHead).startsWith("200")) return@runCatching false to "DESCRIBE ${statusOf(dHead)}"
                val base = (Regex("(?i)content-base:\\s*(\\S+)").find(dHead)?.groupValues?.get(1) ?: url).trimEnd('/')
                val video = sdp.substringAfter("m=video", "")
                val control = Regex("a=control:(\\S+)").find(video)?.groupValues?.get(1) ?: ""
                val setupUrl = when { control.startsWith("rtsp://") -> control; control.isEmpty() || control == "*" -> base; else -> "$base/$control" }
                val transport = if (tcp) "RTP/AVP/TCP;unicast;interleaved=0-1" else "RTP/AVP;unicast;client_port=${udp!!.localPort}-${udp.localPort + 1}"
                out.write("SETUP $setupUrl RTSP/1.0\r\nCSeq: 2\r\nTransport: $transport\r\nUser-Agent: DashPic\r\n\r\n".toByteArray())
                val (sHead, _) = readResp(inp)
                val sStatus = statusOf(sHead)
                if (!sStatus.startsWith("200")) return@runCatching false to "SETUP $sStatus"
                val session = Regex("(?i)session:\\s*([^;\\r\\n]+)").find(sHead)?.groupValues?.get(1)?.trim() ?: ""
                val gotTransport = Regex("(?i)transport:\\s*([^\\r\\n]+)").find(sHead)?.groupValues?.get(1)?.trim() ?: "-"
                skippedBytes = 0
                val contentBase = Regex("(?i)content-base:\\s*(\\S+)").find(dHead)?.groupValues?.get(1) ?: "없음"
                val playUrl = Regex("(?i)content-base:\\s*(\\S+)").find(dHead)?.groupValues?.get(1) ?: url
                out.write("PLAY $playUrl RTSP/1.0\r\nCSeq: 3\r\nSession: $session\r\nRange: npt=0.000-\r\nUser-Agent: DashPic\r\n\r\n".toByteArray())
                var pStatus = statusOf(readResp(inp).first)
                var playNote = "PLAY(Content-Base) $pStatus"
                if (!pStatus.startsWith("200") && playUrl != url) {
                    out.write("PLAY $url RTSP/1.0\r\nCSeq: 4\r\nSession: $session\r\nRange: npt=0.000-\r\nUser-Agent: DashPic\r\n\r\n".toByteArray())
                    pStatus = statusOf(readResp(inp).first)
                    playNote += " · PLAY(요청 주소) $pStatus"
                }
                playNote += " · Content-Base $contentBase"
                if (!pStatus.startsWith("200")) return@runCatching false to "SETUP 200 · $playNote"
                var bytes = skippedBytes
                var interleaved = !tcp || skippedBytes > 0
                val until = System.currentTimeMillis() + 2000
                val buf = ByteArray(65536)
                while (System.currentTimeMillis() < until) {
                    if (tcp) {
                        val n = try { inp.read(buf) } catch (_: java.net.SocketTimeoutException) { 0 }
                        if (n < 0) break
                        if (!interleaved && n > 0) interleaved = buf[0] == '$'.code.toByte()
                        bytes += n
                    } else {
                        val pk = java.net.DatagramPacket(buf, buf.size)
                        try { udp!!.receive(pk); bytes += pk.length } catch (_: java.net.SocketTimeoutException) {}
                    }
                }
                runCatching { out.write("TEARDOWN $base RTSP/1.0\r\nCSeq: 4\r\nSession: $session\r\n\r\n".toByteArray()) }
                val kb = bytes / 1024
                val ok = bytes > 2048 && (!tcp || interleaved)
                ok to ("${if (ok) "영상 수신" else "영상 없음"} ${kb} KB/2초" +
                    (if (tcp && bytes > 0 && !interleaved) " (TCP 끼워넣기 형식 아님)" else "") + " · $playNote · 전송방식 $gotTransport")
            }
        } finally { udp?.close() }
    }.getOrElse { false to "오류 ${it.javaClass.simpleName}: ${it.message?.take(80)}" }
}
