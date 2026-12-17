package app.withpic.dashpic

import android.content.Context
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.File
import java.io.RandomAccessFile

/**
 * 완료된 클립을 즉시 폰으로 받고(카메라 Wi-Fi), 정책에 맞으면 서버로 올린다(LTE).
 *
 * 클립 파일명: NO|PA|EV + YYYYMMDD-HHMMSS + -6자리 카운터 + F|R .MP4 (전·후방이 같은 카운터 공유)
 * 경로: ///mnt/sd/{Normal|Event|Parking}/{Front|Rear(또는 Back)}/이름  — Range 지원, 무인증(A800SE 실측)
 */
class ClipSync(
    private val ctx: Context,
    private val prefs: Prefs,
    private val api: CamApi,
    private val links: Links,
    private val meter: DataMeter,
    private val send: (JSONObject) -> Unit,
) {
    val capReached: Boolean get() = prefs.dailyCapMb > 0 && meter.uploadToday >= prefs.dailyCapMb * 1_000_000

    private val folder = mapOf("NO" to "Normal", "PA" to "Parking", "EV" to "Event")
    private val nameRe = Regex("^(NO|PA|EV)(\\d{8})-(\\d{6})-(\\d{6})([FR])\\.MP4$")
    private val seen = LinkedHashSet<String>()
    val downloads = Channel<Pair<String, String?>>(Channel.UNLIMITED)   // 파일명, 카메라 경로(알면)
    /** 업로드 대기열: 충격·주차 → 서버 요청 → 일반 순, 같은 등급은 오래된 것부터. 앱 재시작 시 폰 저장분에서 다시 채운다. */
    private val upQueue = LinkedHashMap<String, Pair<File, Boolean>>()   // 이름 → (파일, 강제=서버 요청)
    private val upSignal = Channel<Unit>(Channel.CONFLATED)
    val uploadPending: Int get() = synchronized(upQueue) { upQueue.size }

    fun queueUpload(f: File, force: Boolean = false) {
        synchronized(upQueue) {
            val cur = upQueue[f.name]
            if (cur != null && (cur.second || !force)) return
            upQueue[f.name] = f to force
        }
        upSignal.trySend(Unit)
    }

    private fun nextUpload(): Pair<File, Boolean>? = synchronized(upQueue) {
        upQueue.values.minByOrNull { Proto.uploadOrder(it.first.name, it.second) }
            ?.also { upQueue.remove(it.first.name) }
    }

    private fun wantsUpload(f: File): Boolean {
        val kind = f.name.take(2)
        return when (prefs.uploadPolicy) {
            "all" -> true
            "events" -> kind != "NO" || (f.name.endsWith("R.MP4") && prefs.uploadRearOnNormal)
            else -> false
        }
    }

    /** 앱 시작 시: 폰에 받아 두고 아직 못 올린 클립을 다시 대기열에(최근 3일 일반 클립, 이벤트는 전부) */
    fun resumeBacklog() {
        val cutoff = java.text.SimpleDateFormat("yyyyMMdd", java.util.Locale.US).format(java.util.Date(System.currentTimeMillis() - 3 * 86_400_000L))
        var n = 0
        for (c in ClipStore.list(ctx, 5000)) {
            if (c.uploaded || !wantsUpload(c.file)) continue
            if (c.kind == "NO" && c.file.name.substring(2, 10) < cutoff) continue
            queueUpload(c.file); n++
        }
        if (n > 0) Bus.log("못 올린 클립 ${n}개 다시 업로드 대기")
    }

    /** 서버(웹)에서 '폰에서 가져오기'를 누른 클립: 정책·한도와 상관없이 올린다. */
    fun requestUpload(names: List<String>): Int {
        var n = 0
        for (name in names) {
            if (!nameRe.matches(name)) continue
            val f = File(File(root, name.substring(2, 10)), name)
            if (f.exists()) { queueUpload(f, force = true); n++ }
        }
        if (n > 0) Bus.log("서버 요청으로 업로드 ${n}개")
        return n
    }

    /** 폰에 있는 클립 목록(서버가 '폰에만 있음' 표시와 정리 반영에 사용) */
    fun inventory(): JSONObject {
        val arr = org.json.JSONArray()
        for (c in ClipStore.list(ctx, 3000)) arr.put(org.json.JSONArray().put(c.file.name).put(c.size).put(if (c.uploaded) 1 else 0))
        return JSONObject().put("t", "inventory").put("clips", arr)
    }
    private val root get() = File(ctx.getExternalFilesDir("Movies"), "DashPic")

    /** 전방 클립 하나가 끝났다는 신호 → 전·후방 두 파일을 큐에 넣는다. */
    fun onClipFinished(front: String) {
        val m = nameRe.matchEntire(front) ?: return
        if (m.groupValues[1] == "NO" && !prefs.downloadNormal) return
        enqueue(front, null)
        enqueue(front.replace(Regex("F\\.MP4$"), "R.MP4"), null)
    }

    fun enqueue(name: String, camPath: String?) {
        synchronized(seen) {
            if (!seen.add(name)) return
            if (seen.size > 5000) seen.remove(seen.first())
        }
        downloads.trySend(name to camPath)
        Bus.set { it.copy(queue = it.queue + 1) }
    }

    private fun rearCandidates(): List<String> =
        if (prefs.rearFolder.isNotEmpty()) listOf(prefs.rearFolder) else listOf("Rear", "Back")

    private fun pathsFor(name: String): List<String> {
        val m = nameRe.matchEntire(name) ?: return emptyList()
        val dir = folder[m.groupValues[1]]!!
        val sides = if (m.groupValues[5] == "F") listOf("Front") else rearCandidates()
        return sides.flatMap { listOf("///mnt/sd/$dir/$it/$name", "/mnt/sd/$dir/$it/$name") }
    }

    /** 다운로드 루프: 이벤트·주차 클립 우선 */
    suspend fun downloadLoop() {
        val pending = ArrayDeque<Pair<String, String?>>()
        while (true) {
            if (pending.isEmpty()) pending.add(downloads.receive())
            while (true) { pending.add(downloads.tryReceive().getOrNull() ?: break) }
            val next = pending.minByOrNull { if (it.first.startsWith("NO")) 1 else 0 }!!
            pending.remove(next)
            Bus.set { it.copy(queue = maxOf(0, it.queue - 1)) }
            if (links.camHttp == null) { delay(3000); pending.addFirst(next); continue }
            runCatching { download(next.first, next.second) }
                .onFailure { Bus.log("다운로드 오류 ${next.first}: ${it.message}") }
        }
    }

    private suspend fun download(name: String, camPath: String?) {
        val candidates = listOfNotNull(camPath) + pathsFor(name)
        var path: String? = null
        var size: Long? = null
        for (c in candidates) { size = api.size(c); if (size != null) { path = c; break } }
        if (path == null || size == null) { Bus.log("카메라에 없음: $name"); return }
        val src: String = path
        var total: Long = size
        if (name.endsWith("R.MP4") && prefs.rearFolder.isEmpty()) {
            Regex("/(Rear|Back)/").find(src)?.groupValues?.get(1)?.let { prefs.rearFolder = it; Bus.log("후방 폴더: $it") }
        }
        // 녹화 마무리 중일 수 있으니 크기가 멈출 때까지 대기
        for (i in 0 until 5) {
            delay(1500)
            val s2 = api.size(src) ?: continue
            if (s2 == total) break
            total = s2
        }
        val day = File(root, name.substring(2, 10)).apply { mkdirs() }
        val out = File(day, name)
        if (out.exists() && out.length() == total) { afterDownload(out); return }
        val part = File(day, "$name.part")
        val t0 = System.currentTimeMillis()
        RandomAccessFile(part, "rw").use { raf ->
            var have = raf.length()
            raf.seek(have)
            val chunk = 2L shl 20
            while (have < total) {
                val bytes = api.range(src, have, minOf(total, have + chunk) - 1)
                    ?: throw java.io.IOException("Range 실패 @$have")
                raf.write(bytes); have += bytes.size
            }
        }
        part.renameTo(out)
        val sec = (System.currentTimeMillis() - t0) / 1000.0
        Bus.log("받음 $name ${"%.1f".format(total / 1e6)}MB (${"%.1f".format(total / 1e6 / maxOf(sec, 0.1))}MB/s)")
        Bus.set { it.copy(downloaded = it.downloaded + 1) }
        afterDownload(out)
        prune()
    }

    private fun afterDownload(f: File) {
        send(JSONObject().put("t", "clip").put("name", f.name).put("kind", f.name.take(2)).put("size", f.length()).put("status", "phone"))
        if (wantsUpload(f)) queueUpload(f)
    }

    /** 업로드 루프: LTE 소켓으로, 끊겨도 서버에 저장된 크기부터 이어 올린다. */
    suspend fun uploadLoop() {
        while (true) {
            val (f, force) = nextUpload() ?: run { upSignal.receive(); null } ?: continue
            if (!f.exists()) continue
            if (!force && f.name.startsWith("NO") && capReached) {
                Bus.log("오늘 업로드 한도(${prefs.dailyCapMb}MB) 도달 — ${f.name}은 폰에만 보관")
                continue
            }
            var tries = 0
            while (true) {
                val http = links.cellHttp
                if (http == null || prefs.agentToken.isEmpty()) { delay(5000); continue }
                val ok = runCatching { upload(http, f) }.onFailure { Bus.log("업로드 오류 ${f.name}: ${it.message}") }.getOrDefault(false)
                if (ok) break
                tries++
                if (tries >= 8) { Bus.log("업로드 보류 ${f.name} — 나중에 다시"); break }   // 다른 클립이 막히지 않게
                delay(minOf(60_000L, 3000L * tries))
            }
        }
    }

    private fun upload(http: okhttp3.OkHttpClient, f: File): Boolean {
        val base = prefs.serverUrl.trimEnd('/')
        val auth = "Bearer ${prefs.agentToken}"
        val st = http.newCall(Request.Builder().url("$base/api/upload/status?name=${f.name}").header("Authorization", auth).build())
            .execute().use { JSONObject(it.body!!.string()) }
        var off = st.optLong("size", 0)
        val type = "application/octet-stream".toMediaType()
        RandomAccessFile(f, "r").use { raf ->
            val buf = ByteArray(4 shl 20)
            while (off < f.length()) {
                raf.seek(off)
                val n = raf.read(buf)
                val body = buf.copyOf(n).toRequestBody(type)
                http.newCall(Request.Builder().url("$base/api/upload?name=${f.name}&offset=$off&total=${f.length()}")
                    .header("Authorization", auth).post(body).build()).execute().use {
                    if (!it.isSuccessful) throw java.io.IOException("HTTP ${it.code}")
                    off = JSONObject(it.body!!.string()).getLong("size")
                    meter.addUpload(n.toLong())
                }
            }
        }
        Bus.log("업로드 완료 ${f.name}")
        ClipStore.markUploaded(f)
        Bus.set { it.copy(uploaded = it.uploaded + 1) }
        return true
    }

    /** 폰 저장 용량 상한: 올린 일반 → 안 올린 일반 → 올린 이벤트 → 안 올린 이벤트 순으로, 각각 오래된 것부터 지운다. */
    private fun prune() {
        val all = root.walkTopDown().filter { it.isFile && it.name.endsWith(".MP4") }.toList()
        var total = all.sumOf { it.length() }
        val cap = prefs.maxLocalGb * 1_000_000_000L
        if (total <= cap) return
        var n = 0
        for (f in all.sortedBy { Proto.pruneOrder(it.name, ClipStore.markerOf(it).exists()) }) {
            if (total <= cap) break
            total -= f.length(); f.delete(); ClipStore.markerOf(f).delete(); n++
            send(JSONObject().put("t", "clip").put("name", f.name).put("kind", f.name.take(2)).put("size", 0).put("status", "phone_deleted"))
        }
        Bus.log("폰 저장 공간 정리: ${n}개 삭제(상한 ${prefs.maxLocalGb}GB)")
    }

    /** 서명 API가 되면 이벤트 목록을 주기적으로 훑어 GPS 로그에 안 잡힌 클립(주차 중 충격 등)까지 받는다. */
    private val lastCounts = HashMap<String, Int>()
    fun sweepWithList() {
        if (prefs.camToken.isEmpty()) return
        val counts = CamApi.json(api.call("getfilecount.cgi"))?.optJSONArray("Result") ?: return
        for (i in 0 until counts.length()) {
            val o = counts.getJSONObject(i)
            val type = o.optString("type"); val count = o.optString("count").toIntOrNull() ?: continue
            val before = lastCounts.put(type, count)
            if (before == null || count <= before) continue
            val start = maxOf(1, count - (count - before).coerceAtMost(10) + 1)
            val list = CamApi.json(api.call("getfilelist.cgi", listOf("start" to "$start", "end" to "$count", "type" to type)))
                ?.optJSONArray("Result") ?: continue
            for (j in 0 until list.length()) {
                val e = list.getJSONObject(j)
                val name = e.optString("name")
                if (nameRe.matches(name) && (!name.startsWith("NO") || prefs.downloadNormal)) enqueue(name, "//" + e.optString("path") + "/" + name)
            }
        }
    }
}
