package app.withpic.dashpic

import android.content.Context
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.File
import java.io.FileFilter
import java.io.IOException
import java.io.RandomAccessFile
import java.util.concurrent.TimeUnit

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
    /** 하루 한도로 미룬 일반 클립: 한도가 풀리면(KST 자정·한도 상향) 다시 대기열로. upQueue 잠금으로 보호 */
    private val capDeferred = LinkedHashMap<String, File>()
    /** 여러 번 실패해 잠시 미룬 업로드: 이름 → (파일, 강제, 다시 시도할 시각). upQueue 잠금으로 보호 */
    private val retryLater = LinkedHashMap<String, Triple<File, Boolean, Long>>()
    private val upSignal = Channel<Unit>(Channel.CONFLATED)
    val uploadPending: Int get() = synchronized(upQueue) { upQueue.size + retryLater.size }
    /** 서버가 401로 거부한 토큰. 설정에서 토큰이 바뀔 때까지 업로드를 멈춘다(헛된 LTE 사용 방지). */
    @Volatile private var rejectedToken: String? = null

    fun queueUpload(f: File, force: Boolean = false) {
        synchronized(upQueue) {
            if (force) { capDeferred.remove(f.name); retryLater.remove(f.name) }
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

    /** 다시 시도할 때가 된 업로드와, 한도가 풀린 일반 클립을 대기열로 되돌린다. */
    private fun promoteDeferred() {
        val now = System.currentTimeMillis()
        val back = ArrayList<Pair<File, Boolean>>()
        val capOpen = !capReached
        synchronized(upQueue) {
            val it = retryLater.entries.iterator()
            while (it.hasNext()) { val e = it.next().value; if (e.third <= now) { back += e.first to e.second; it.remove() } }
            if (capOpen && capDeferred.isNotEmpty()) { capDeferred.values.forEach { back += it to false }; capDeferred.clear() }
        }
        for ((f, force) in back) if (f.exists()) {
            // 연속 동기화의 일반 주행은 한도가 풀려도 경량본만(원본은 서버가 요청할 때)
            if (!force && f.name.startsWith("NO") && prefs.syncLatest && !prefs.syncOriginal) queueLite(Side(f, f.name, "lite-make"))
            else queueUpload(f, force)
        }
    }

    private fun wantsUpload(f: File): Boolean {
        val kind = f.name.take(2)
        val stage = prefs.dataStage
        return when (ServiceLogic.effectivePolicy(prefs.uploadPolicy, stage)) {
            "all" -> true
            "events" -> kind != "NO" || (f.name.endsWith("R.MP4") && prefs.uploadRearOnNormal && stage == "normal")
            else -> false
        }
    }

    /** 예산 초과(lite) 때 올리지 않고 미룬 원본 — 다음 달(단계가 normal로 돌아오면) 다시 대기열에 */
    private val budgetDeferred = java.util.concurrent.ConcurrentHashMap<String, File>()
    fun onStageChanged(stage: String) {
        if (stage != "lite" && budgetDeferred.isNotEmpty()) {
            val l = budgetDeferred.values.toList(); budgetDeferred.clear()
            Bus.log("데이터 예산 단계 $stage — 미룬 원본 ${l.size}개 다시 올림")
            for (f in l) if (f.exists() && !ClipStore.markerOf(f).exists()) queueUpload(f)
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

    /** 서버가 '이 시각 원본'을 달라고 함(번호판 다시 읽기): 대시캠 목록에서 그 시각 클립을 찾아 받아 올린다 */
    fun requestAt(tsSec: Long, rear: Boolean, lite: Boolean = false): String? {
        if (prefs.camToken.isEmpty()) return null
        val names = (api.fileList("Normal") + api.fileList("Event")).map { it.name }
        val name = ServiceLogic.clipAt(names, tsSec, rear) ?: return null
        requestUpload(listOf(name), lite)
        return name
    }

    /** 서버가 원본을 달라고 한 클립(받은 뒤 바로 올림) */
    private val uploadAfterFetch: MutableSet<String> = java.util.concurrent.ConcurrentHashMap.newKeySet()
    private val liteAfterFetch: MutableSet<String> = java.util.concurrent.ConcurrentHashMap.newKeySet()
    /** 번호판 다시 읽기: 원본을 받으면 이 시각(클립 안 ms)들 주변만 잘라 올림 */
    private val cutAfterFetch = java.util.concurrent.ConcurrentHashMap<String, MutableSet<Long>>()

    /** 서버 요청: 이 시각 원본에서 ±1.5초만 잘라 올림(4K 번호판 다시 읽기). 원본이 폰에 없으면 대시캠에서 먼저 받음 */
    fun requestCut(tsSec: Long, rear: Boolean): String? {
        if (prefs.camToken.isEmpty()) return null
        val names = (api.fileList("Normal") + api.fileList("Event")).map { it.name }
        val name = ServiceLogic.clipAt(names, tsSec, rear) ?: return null
        val offMs = (tsSec - (ServiceLogic.clipStartSec(name) ?: return null)) * 1000
        val f = File(File(root, name.substring(2, 10)), name)
        if (f.exists()) cutAndSend(f, offMs)
        else { cutAfterFetch.getOrPut(name) { java.util.concurrent.ConcurrentHashMap.newKeySet() }.add(offMs); urgent.add(name); synchronized(seen) { seen.remove(name) }; enqueue(name, null) }
        return name
    }
    private fun cutAndSend(f: File, offMs: Long) {
        val (a, b) = Cut.range(offMs)
        val tmp = File(File(ctx.cacheDir, "cut"), "${f.name}-$offMs.mp4")
        val start = Cut.cut(f, tmp, a, b) ?: return
        val name = Cut.nameOf(f.name, start)
        Bus.log("번호판 다시 읽기용 원본 ${tmp.length() / 1_000_000}MB 잘라 올림 $name")
        side.trySend(Side(tmp, name, "cut") { tmp.delete() })
    }

    /**
     * 서버(웹)에서 '폰에서 가져오기'·'원본으로 다시 읽기'를 누른 클립: 정책·한도와 상관없이 올린다.
     * 폰에 없으면(서버 녹화 중엔 폰이 받아 두지 않음) 대시캠에서 먼저 받아(맨 앞 순서) 받는 대로 올린다.
     */
    /** lite = 원본 대신 720p 경량본만(서버의 '끊긴 구간 메우기') */
    fun requestUpload(names: List<String>, lite: Boolean = false): Int {
        var n = 0; var fetch = 0
        for (name in names) {
            if (!nameRe.matches(name)) continue
            val f = File(File(root, name.substring(2, 10)), name)
            if (f.exists()) { if (lite) queueLite(Side(f, f.name, "lite-make")) else queueUpload(f, force = true); n++ }
            else if (prefs.camToken.isNotEmpty()) {
                (if (lite) liteAfterFetch else uploadAfterFetch).add(name); urgent.add(name)
                synchronized(seen) { seen.remove(name) }
                enqueue(name, null); fetch++
            }
        }
        if (n > 0) Bus.log("서버 요청으로 업로드 ${n}개")
        if (fetch > 0) Bus.log("서버 요청: 대시캠에서 받아 올릴 원본 ${fetch}개")
        return n + fetch
    }

    /** 폰에 있는 클립 목록(서버가 '폰에만 있음' 표시와 정리 반영에 사용) */
    fun inventory(): JSONObject {
        val arr = org.json.JSONArray()
        for (c in ClipStore.list(ctx, 3000)) arr.put(org.json.JSONArray().put(c.file.name).put(c.size).put(if (c.uploaded) 1 else 0))
        return JSONObject().put("t", "inventory").put("clips", arr)
    }
    private val root: File get() = ClipStore.root(ctx)

    /** 전방 클립 하나가 끝났다는 신호 → 전·후방 두 파일을 큐에 넣는다. */
    fun onClipFinished(front: String) {
        val m = nameRe.matchEntire(front) ?: return
        if (m.groupValues[1] == "NO" && !prefs.downloadNormal && !prefs.syncLatest) return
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

    /** 다운로드 루프: 이벤트·주차 클립 우선. 실패하면 3번까지 다시, 대시캠이 끊겨 실패한 건 횟수에 넣지 않고 다시 연결되면 이어 받는다. */
    suspend fun downloadLoop() {
        val pending = ArrayDeque<Pair<String, String?>>()
        val tries = HashMap<String, Int>()
        while (true) {
            if (pending.isEmpty()) pending.add(downloads.receive())
            while (true) { pending.add(downloads.tryReceive().getOrNull() ?: break) }
            publishQueue(pending)
            if (links.camHttp == null) { delay(3000); continue }
            // 사용자가 앨범에서 고른 것(urgent) → 충격·주차 → 주행, 같은 종류 안에서는 최신 먼저
            ServiceLogic.backlogDrop(pending.map { it.first }.filter { it.startsWith("NO") && it !in urgent }).takeIf { it.isNotEmpty() }?.let { drop ->
                pending.removeAll { it.first in drop }
                synchronized(seen) { seen.removeAll(drop.toSet()) }
                Bus.log("주행 영상이 녹화 속도를 못 따라가 오래된 ${drop.size}개는 건너뜀(대시캠 앨범에 남아 있음)")
            }
            val next = pending.minWithOrNull(compareBy<Pair<String, String?>>({ ServiceLogic.downloadRank(it.first, it.first in urgent).first }, { ServiceLogic.downloadRank(it.first, it.first in urgent).second }))!!
            pending.remove(next)
            val ok = try { download(next.first, next.second); true }
                catch (e: CancellationException) { throw e }
                catch (e: Exception) { Bus.log("다운로드 오류 ${next.first}: ${e.message ?: e.javaClass.simpleName}"); false }
            if (ok) { tries.remove(next.first); urgent.remove(next.first) }
            else if (links.camHttp == null) pending.addLast(next)           // 대시캠 끊김: .part는 남아 있으니 다시 연결되면 이어 받기
            else {
                val n = (tries[next.first] ?: 0) + 1
                if (n < 3) { tries[next.first] = n; pending.addLast(next); delay(3000) }
                else {
                    tries.remove(next.first)
                    synchronized(seen) { seen.remove(next.first) }          // 다음 목록 훑기 때 다시 받을 수 있게
                    Bus.log("다운로드 포기 ${next.first} (3회 실패)")
                }
            }
            publishQueue(pending)
        }
    }

    private fun publishQueue(pending: Collection<Pair<String, String?>>) {
        val names = pending.map { it.first }.sortedWith(compareBy({ ServiceLogic.downloadRank(it, it in urgent).first }, { ServiceLogic.downloadRank(it, it in urgent).second }))
        Bus.set { it.copy(queue = pending.size, dlQueue = names.take(50)) }
    }

    /**
     * 빠른 받기.
     *  - 한 번의 Range 요청으로 끝까지 흘려 받으며(예전: 2MB마다 새 요청) 파일에 바로 쓴다.
     *  - 큰 파일(32MB↑)은 구간을 나눠 동시에 3개 연결로 받는다. 내장 웹서버는 연결 하나의 속도가 낮은 경우가 많아
     *    Wi-Fi 대역폭을 더 쓰게 된다. 대시캠이 동시 요청을 거부하면 자동으로 1개 연결로 돌아간다.
     *  - 구간별 진행을 .seg 파일에 저장해 끊겨도 받은 데까지 이어 받는다.
     *  - 목록에서 고른 완성 파일은 크기 확인 대기(7.5초)를 건너뛴다.
     */
    private class Seg(val start: Long, val end: Long, @Volatile var pos: Long) { val done get() = pos > end }

    @Volatile private var parallelOk = true
    private var dlClientBase: OkHttpClient? = null
    private var dlClient: OkHttpClient? = null
    private fun dlClient(b: OkHttpClient): OkHttpClient = synchronized(this) {
        val c = dlClient
        if (dlClientBase === b && c != null) c
        else b.newBuilder().readTimeout(20, TimeUnit.SECONDS).retryOnConnectionFailure(true).build().also { dlClientBase = b; dlClient = it }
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
        // 녹화 마무리 중일 수 있으니 크기가 멈췄는지 확인(목록에서 온 완성 파일은 1번만)
        for (i in 0 until (if (camPath != null) 1 else 5)) {
            delay(1000)
            val s2 = api.size(src) ?: continue
            if (s2 == total) break
            total = s2
        }
        if (total <= 0) { Bus.log("카메라 파일 크기 0: $name — 건너뜀"); return }
        val out = File(File(root, name.substring(2, 10)), name)
        if (out.exists() && out.length() == total) { afterDownload(out); return }
        ensureSpace(total, name)
        val day = out.parentFile!!
        if (!day.isDirectory && !day.mkdirs()) throw IOException("저장 폴더를 만들 수 없음(저장소 사용 불가?)")
        val part = File(day, "$name.part")
        val segFile = File(day, "$name.seg")
        val http = dlClient(links.camHttp ?: throw IOException("대시캠 연결 끊김"))
        val url = "http://${prefs.camHost}$src"

        // 이어 받기 상태 복원: .seg가 있으면 구간별, 없고 옛 .part만 있으면 순차로 받은 길이부터
        val segs: List<Seg> = runCatching {
            val lines = segFile.readLines()
            if (lines.firstOrNull()?.toLongOrNull() != total) null
            else lines.drop(1).map { l -> l.split(' ').let { Seg(it[0].toLong(), it[1].toLong(), it[2].toLong()) } }
        }.getOrNull() ?: run {
            val n = if (parallelOk && total > 32L shl 20) 3 else 1
            val have = if (!segFile.exists() && part.exists() && part.length() < total) part.length() else 0L
            if (have == 0L) part.delete()
            val step = (total + n - 1) / n
            (0 until n).map { k -> val st = k * step; Seg(st, minOf(total, st + step) - 1, if (k == 0) maxOf(st, have) else st) }
        }
        RandomAccessFile(part, "rw").use { if (it.length() < total) it.setLength(total) }
        val saveSegs = { runCatching { segFile.writeText("$total\n" + segs.joinToString("\n") { "${it.start} ${it.end} ${it.pos}" }) } }

        val t0 = System.currentTimeMillis()
        val startDone = segs.sumOf { it.pos - it.start }
        val doneNow = { segs.sumOf { it.pos - it.start } }
        val conns = segs.count { !it.done }
        try {
            coroutineScope {
                val ticker = launch {
                    var lastT = System.currentTimeMillis(); var lastB = doneNow(); var bps = 0.0
                    while (true) {
                        delay(500)
                        val nowT = System.currentTimeMillis(); val nowB = doneNow()
                        val inst = (nowB - lastB) * 1000.0 / maxOf(1, nowT - lastT)
                        bps = if (bps == 0.0) inst else bps * 0.7 + inst * 0.3
                        lastT = nowT; lastB = nowB
                        Bus.set { it.copy(dl = DlProgress(name, nowB, total, bps, conns)) }
                        saveSegs()
                    }
                }
                segs.filter { !it.done }.map { seg -> async(Dispatchers.IO) { fetchSeg(http, url, part, seg, total, segs.size == 1) } }.awaitAll()
                ticker.cancel()
            }
        } catch (e: RangeRefused) {
            // 동시 요청이나 Range를 거부 → 1개 연결로 처음부터
            saveSegs()
            if (segs.size > 1) { parallelOk = false; segFile.delete(); part.delete(); Bus.log("대시캠이 동시 받기를 거부 — 1개 연결로 받습니다") }
            throw IOException(e.message)
        } catch (e: Exception) {
            saveSegs(); throw e
        } finally {
            Bus.set { it.copy(dl = null) }
        }
        if (segs.any { !it.done }) throw IOException("일부 구간을 받지 못함 — 이어서 다시")
        RandomAccessFile(part, "rw").use { it.setLength(total) }
        segFile.delete()
        if (out.exists() && !out.delete()) throw IOException("기존 파일을 지울 수 없음: ${out.name}")
        if (!part.renameTo(out)) throw IOException("이름 바꾸기 실패: ${part.name}")
        val sec = (System.currentTimeMillis() - t0) / 1000.0
        val got = total - startDone
        Bus.log("받음 $name ${"%.1f".format(total / 1e6)}MB · ${"%.1f".format(got / 1e6 / maxOf(sec, 0.1))}MB/s · 연결 ${conns}개 · ${"%.0f".format(sec)}초 · ${links.camWifiInfo() ?: ""}")
        Bus.set { it.copy(downloaded = it.downloaded + 1) }
        afterDownload(out)
        runCatching { prune(total, name) }.onFailure { Bus.log("저장 공간 정리 오류: ${it.message}") }
    }

    private class RangeRefused(msg: String) : IOException(msg)

    /** 한 구간을 끝까지 흘려 받는다. 끊기면 3번까지 그 자리부터 다시 */
    private fun fetchSeg(http: OkHttpClient, url: String, part: File, seg: Seg, total: Long, single: Boolean) {
        var fails = 0
        RandomAccessFile(part, "rw").use { raf ->
            val ch = raf.channel
            while (!seg.done) {
                try {
                    http.newCall(Request.Builder().url(url).header("Range", "bytes=${seg.pos}-${seg.end}").build()).execute().use { r ->
                        val body = r.body ?: throw IOException("빈 응답")
                        val ok206 = r.code == 206 && (Proto.parseContentRange(r.header("Content-Range"))?.start ?: seg.pos) == seg.pos
                        val whole = r.code == 200 && single && seg.pos == 0L
                        if (!ok206 && !whole) throw RangeRefused("구간 요청 거부 HTTP ${r.code}")
                        val inp = body.byteStream()
                        val buf = ByteArray(256 * 1024)
                        while (!seg.done) {
                            val want = minOf(buf.size.toLong(), seg.end + 1 - seg.pos).toInt()
                            val n = inp.read(buf, 0, want)
                            if (n < 0) break
                            val bb = java.nio.ByteBuffer.wrap(buf, 0, n)
                            var at = seg.pos
                            while (bb.hasRemaining()) at += ch.write(bb, at)
                            seg.pos += n
                        }
                    }
                    if (!seg.done && links.camHttp == null) throw IOException("대시캠 연결 끊김")
                } catch (e: RangeRefused) { throw e }
                catch (e: IOException) {
                    if (links.camHttp == null || ++fails >= 3) throw e
                    Thread.sleep(800L * fails)
                }
            }
        }
    }

    /** 클립을 다 받은 뒤(사람 감지 등). 다운로드 루프를 막지 않게 부르는 쪽이 따로 실행한다 */
    var onDownloaded: (File) -> Unit = {}

    private fun afterDownload(f: File) {
        runCatching { onDownloaded(f) }
        send(JSONObject().put("t", "clip").put("name", f.name).put("kind", f.name.take(2)).put("size", f.length()).put("status", "phone"))
        if (uploadAfterFetch.remove(f.name)) { queueUpload(f, force = true); return }   // 서버가 달라고 한 원본
        if (liteAfterFetch.remove(f.name)) { queueLite(Side(f, f.name, "lite-make")); return }   // 서버가 달라고 한 경량본(끊긴 구간)
        cutAfterFetch.remove(f.name)?.let { offs -> offs.forEach { cutAndSend(f, it) }; return }   // 번호판 다시 읽기(원본 조금만)
        // 최신 우선 연속 동기화: 일반 주행은 720p 경량본을 바로 올림(원본은 폰에 두고 서버가 요청하면 올림)
        if (f.name.take(2) == "NO" && prefs.syncLatest && !ClipStore.markerOf(f).exists() && (if (f.name.endsWith("R.MP4")) prefs.syncRear else prefs.syncFront)) {
            when {
                prefs.dataStage != "normal" -> {}                         // 월 예산 80%↑: 일반 주행은 올리지 않음
                capReached -> synchronized(upQueue) { capDeferred[f.name] = f }
                prefs.syncOriginal -> liteThenUpload(f, false)
                else -> queueLite(Side(f, f.name, "lite-make"))
            }
            return
        }
        if (wantsUpload(f) && !ClipStore.markerOf(f).exists()) {
            if (prefs.dataStage == "lite" && f.name.take(2) != "NO") {   // 예산 초과: 경량본만, 원본은 미룸
                budgetDeferred[f.name] = f
                queueLite(Side(f, f.name, "lite-make"))
            } else if (prefs.fLiteUpload && f.name.take(2) != "NO") liteThenUpload(f, false) else queueUpload(f)
        }
    }

    private enum class Up { DONE, DROP, AUTH, FAIL }

    /**
     * 업로드 루프: LTE 소켓으로, 끊겨도 서버에 저장된 크기부터 이어 올린다.
     * 네트워크·토큰이 준비된 뒤에 대기열에서 꺼내므로, 기다리는 동안 들어온 충격 클립이 먼저 나간다.
     */
    suspend fun uploadLoop() {
        var lastAuthLog = ""
        while (true) {
            promoteDeferred()
            val token = prefs.agentToken
            if (links.cellHttp == null || token.isEmpty()) { delay(5000); continue }
            if (token == rejectedToken) {
                if (lastAuthLog != token) { lastAuthLog = token; Bus.log("서버가 폰 토큰을 거부함(401) — 설정에서 폰 토큰을 확인하세요. 업로드 일시 중지") }
                delay(30_000); continue
            }
            val item = nextUpload()
            if (item == null) { withTimeoutOrNull(60_000) { upSignal.receive() }; continue }   // 1분마다 미룬 항목·자정 확인
            val (f, force) = item
            if (!f.exists()) continue
            if (!force && ClipStore.markerOf(f).exists()) continue
            if (!force && f.name.startsWith("NO") && capReached) {
                val first = synchronized(upQueue) { capDeferred.isEmpty().also { capDeferred[f.name] = f } }
                if (first) Bus.log("오늘 업로드 한도(${prefs.dailyCapMb}MB) 도달 — 일반 클립은 폰에 두고 자정(또는 한도 상향) 뒤 다시 올림")
                continue
            }
            var tries = 0
            while (true) {
                val http = links.cellHttp
                if (http == null || prefs.agentToken.isEmpty()) { delay(5000); continue }
                val r = try { upload(http, f) }
                    catch (e: CancellationException) { throw e }
                    catch (e: Exception) { Bus.log("업로드 오류 ${f.name}: ${e.message ?: e.javaClass.simpleName}"); Up.FAIL }
                when (r) {
                    Up.DONE, Up.DROP -> {}
                    Up.AUTH -> { rejectedToken = prefs.agentToken; queueUpload(f, force) }
                    Up.FAIL -> {
                        tries++
                        if (tries < 8) { delay(ServiceLogic.backoffMs(tries)); continue }
                        Bus.log("업로드 보류 ${f.name} — 10분 뒤 다시")   // 다른 클립이 막히지 않게
                        synchronized(upQueue) { retryLater[f.name] = Triple(f, force, System.currentTimeMillis() + 10 * 60_000L) }
                    }
                }
                break
            }
        }
    }

    /** 업로드가 멈춘 연결에 오래 묶이지 않게 읽기·쓰기 시간 제한(60초)을 확실히 둔 클라이언트(LTE 망 바뀌면 다시 만듦) */
    private var upBase: OkHttpClient? = null
    private var upClient: OkHttpClient? = null
    private fun uploadClient(b: OkHttpClient): OkHttpClient {
        synchronized(this) {
            val cur = upClient
            if (upBase === b && cur != null) return cur
            val c = b.newBuilder().readTimeout(60, TimeUnit.SECONDS).writeTimeout(60, TimeUnit.SECONDS).build()
            upBase = b; upClient = c
            return c
        }
    }

    private fun upload(cell: OkHttpClient, f: File, name: String = f.name, kind: String = ""): Up {
        val http = uploadClient(cell)
        val kq = if (kind.isEmpty()) "" else "&kind=$kind"
        val original = kind.isEmpty()
        val base = prefs.serverUrl.trimEnd('/')
        val auth = "Bearer ${prefs.agentToken}"
        val len = f.length()
        if (len <= 0L) return Up.DROP
        val st = http.newCall(Request.Builder().url("$base/api/upload/status?name=$name$kq").header("Authorization", auth).build())
            .execute().use { r ->
                when (ServiceLogic.uploadAction(r.code)) {
                    ServiceLogic.UpAction.OK -> JSONObject(r.body?.string() ?: "{}")
                    ServiceLogic.UpAction.AUTH -> return Up.AUTH
                    ServiceLogic.UpAction.BAD_REQUEST -> { Bus.log("서버가 업로드를 거부함 ${f.name}: HTTP ${r.code}"); return Up.DROP }
                    else -> throw IOException("상태 확인 HTTP ${r.code}")
                }
            }
        if (st.optBoolean("done")) { if (original) finished(f, "이미 서버에 있음") else Bus.log("이미 서버에 있음($kind) $name"); return Up.DONE }
        var off = st.optLong("size", 0)
        if (off < 0 || off > len) throw IOException("서버 쪽 크기(${off})가 폰 파일(${len})과 맞지 않음")
        val type = "application/octet-stream".toMediaType()
        var resync = 0
        RandomAccessFile(f, "r").use { raf ->
            val buf = ByteArray(4 shl 20)
            while (off < len) {
                val want = minOf(buf.size.toLong(), len - off).toInt()
                raf.seek(off)
                raf.readFully(buf, 0, want)
                val body = buf.toRequestBody(type, 0, want)
                http.newCall(Request.Builder().url("$base/api/upload?name=$name$kq&offset=$off&total=$len")
                    .header("Authorization", auth).post(body).build()).execute().use { r ->
                    val text = r.body?.string().orEmpty()
                    when (ServiceLogic.uploadAction(r.code)) {
                        ServiceLogic.UpAction.OK -> {
                            val n = JSONObject(text).getLong("size")
                            if (n <= off || n > len) throw IOException("서버 응답 크기 이상($n) @$off")
                            meter.addUpload(want.toLong())
                            off = n
                        }
                        ServiceLogic.UpAction.RESYNC -> {          // 다른 시도와 엇갈림 → 서버가 알려준 크기부터
                            if (++resync > 5) throw IOException("오프셋 불일치 반복 @$off")
                            val j = runCatching { JSONObject(text) }.getOrNull()
                            val n = j?.optLong("size", -1) ?: -1L
                            if (n < 0 || n > len) throw IOException("HTTP ${r.code}")
                            if (j?.optBoolean("busy") == true) Thread.sleep(3000L * resync)   // 끊긴 이전 조각을 서버가 아직 처리 중
                            off = n
                        }
                        ServiceLogic.UpAction.AUTH -> return Up.AUTH
                        ServiceLogic.UpAction.BAD_REQUEST -> { Bus.log("서버가 업로드를 거부함 ${f.name}: HTTP ${r.code}"); return Up.DROP }
                        ServiceLogic.UpAction.RETRY -> throw IOException("HTTP ${r.code}")
                    }
                }
            }
        }
        if (original) finished(f, "업로드 완료") else Bus.log("업로드 완료($kind) $name ${len / 1_000_000}MB")
        return Up.DONE
    }

    // ---------- 4차: 경량본·타임랩스 업로드(원본 대기열과 따로) ----------
    private data class Side(val file: File, val name: String, val kind: String, val then: (() -> Unit)? = null)
    private val side = Channel<Side>(Channel.UNLIMITED)
    private val litePending = java.util.concurrent.atomic.AtomicInteger()
    private fun queueLite(x: Side): Boolean {
        litePending.incrementAndGet()
        val ok = side.trySend(x).isSuccess
        if (!ok) litePending.decrementAndGet() else Bus.set { it.copy(liteQueue = litePending.get()) }
        return ok
    }
    private val liteSeen: MutableSet<String> = java.util.concurrent.ConcurrentHashMap.newKeySet()
    /** 다 받은 클립의 720p 경량본을 먼저 올리고, 끝나면 원본을 대기열에(force = 정책·한도 무시) */
    fun liteThenUpload(f: File, force: Boolean) {
        if (!liteSeen.add(f.name)) { if (force) queueUpload(f, true); return }
        val dst = File(File(ctx.cacheDir, "lite"), f.name.replace(".MP4", ".lite.mp4"))
        if (!queueLite(Side(f, f.name, "lite-make") { queueUpload(f, force) })) queueUpload(f, force)
        Bus.set { it.copy(feat = it.feat.copy(lite = "경량본 대기 ${f.name}")) }
        if (dst.exists()) dst.delete()
    }
    /** 다른 파일(타임랩스 등) 올리기 */
    fun uploadSide(file: File, name: String, kind: String, then: (() -> Unit)? = null) { side.trySend(Side(file, name, kind, then)) }

    suspend fun sideLoop() {
        // 지난번에 못 올린 원본 사진(지금 찍기)부터 다시
        File(ctx.filesDir, "orig").listFiles()?.filter { it.name.startsWith("ORIG_") && it.name.endsWith(".jpg") }?.sortedBy { it.name }
            ?.forEach { f -> uploadSide(f, f.name, "photo") { f.delete() } }
        while (true) {
            Bus.set { s -> s.copy(liteQueue = litePending.get()) }
            val it = side.receive()
            var file = it.file; var kind = it.kind
            if (kind == "lite-make") litePending.decrementAndGet()   // 화면의 대기 수는 하나를 끝낼 때 다시 맞춘다
            if (kind == "lite-make") {
                val dst = File(File(ctx.cacheDir, "lite"), it.name.replace(".MP4", ".lite.mp4"))
                Bus.set { s -> s.copy(feat = s.feat.copy(lite = "경량본 만드는 중 ${it.name}")) }
                val t0 = System.currentTimeMillis()
                val ok = runCatching { Lite.transcode(ctx, it.file, dst) }.getOrDefault(false)
                if (!ok) {
                    it.then?.invoke()
                    val why = if (it.then != null) "원본으로" else "원본은 폰에 두고 서버가 요청하면 올림"
                    Bus.log("경량본 실패 ${it.name} — $why")
                    Bus.set { s -> s.copy(feat = s.feat.copy(lite = "경량본 실패 — $why ${it.name}")) }
                    continue
                }
                Bus.log("경량본 ${it.name}: ${it.file.length() / 1_000_000}MB → ${dst.length() / 1_000_000}MB (${(System.currentTimeMillis() - t0) / 1000}초)")
                file = dst; kind = "lite"
            }
            var tries = 0
            var r: Up
            while (true) {
                val http = links.cellHttp
                if (http == null || prefs.agentToken.isEmpty()) { delay(5000); continue }
                r = try { upload(http, file, it.name, kind) } catch (e: CancellationException) { throw e } catch (e: Exception) { Bus.log("업로드 오류($kind) ${it.name}: ${e.message}"); Up.FAIL }
                if (r == Up.FAIL && ++tries < 6) { delay(ServiceLogic.backoffMs(tries)); continue }
                break
            }
            if (kind == "lite") {
                file.delete()
                if (r == Up.DONE) Bus.set { s -> s.copy(liteUp = s.liteUp + 1, feat = s.feat.copy(lite = "경량본 올림 ${it.name}")) }
                else Bus.set { s -> s.copy(feat = s.feat.copy(lite = "경량본을 올리지 못함 ${it.name}")) }
            }
            // 원본 사진은 못 올렸으면 폰에 두고(다음 실행 때 다시) 지우지 않는다
            if (kind == "photo" && r != Up.DONE && r != Up.DROP) { Bus.log("원본 사진을 아직 못 올림 — 폰에 두고 나중에 다시 ${it.name}"); continue }
            it.then?.invoke()
        }
    }

    private fun finished(f: File, msg: String) {
        Bus.log("$msg ${f.name}")
        ClipStore.markUploaded(f)
        Bus.set { it.copy(uploaded = it.uploaded + 1) }
    }

    // ---------- 폰 저장 공간 ----------

    private val pruneLock = Any()
    /** 폰에 있는 클립 총 크기 추정치(-1 = 아직 안 셈). 매 다운로드마다 수천 개 파일을 훑지 않으려고 누적한다. */
    private var localBytes = -1L
    private var sinceScan = 0

    /** 받기 전에 여유 공간 확인 → 모자라면 정리, 그래도 모자라면 이번 클립은 실패 처리(다음에 다시) */
    private fun ensureSpace(clip: Long, keep: String) {
        val r = root.apply { mkdirs() }
        val need = ServiceLogic.spaceNeeded(clip)
        if (r.usableSpace >= need) return
        runCatching { prune(0, keep, extraFree = need - r.usableSpace) }
        if (r.usableSpace < need) {
            Bus.log("폰 저장 공간 부족(남은 ${"%.0f".format(r.usableSpace / 1e6)}MB) — $keep 받기 보류")
            throw IOException("저장 공간 부족")
        }
    }

    /**
     * 폰 저장 용량 상한: 올린 일반 → 안 올린 일반 → 올린 이벤트 → 안 올린 이벤트 순으로, 각각 오래된 것부터 지운다.
     * 누적 크기가 상한 안이면 파일 목록을 읽지 않는다(100번마다 한 번은 실제로 다시 센다).
     */
    private fun prune(added: Long, keep: String?, extraFree: Long = 0) {
        synchronized(pruneLock) {
            val cap = prefs.maxLocalGb * 1_000_000_000L
            if (extraFree <= 0 && localBytes >= 0 && sinceScan < 100) {
                localBytes += added; sinceScan++
                if (localBytes <= cap) return
            }
            val all = ClipStore.entries(ctx)
            val total = all.sumOf { it.second.size }
            localBytes = total; sinceScan = 0
            val target = if (extraFree > 0) minOf(cap, total - extraFree) else cap
            val plan = ServiceLogic.planPrune(all.map { it.second }, target, setOfNotNull(keep))
            val files = all.associate { it.second.name to it.first }
            var n = 0
            var freed = 0L
            for (e in plan) {
                val f = files[e.name] ?: continue
                if (!f.delete()) continue
                ClipStore.markerOf(f).delete(); n++; freed += e.size
                send(JSONObject().put("t", "clip").put("name", f.name).put("kind", f.name.take(2)).put("size", 0).put("status", "phone_deleted"))
            }
            localBytes = total - freed
            cleanStale()
            if (n > 0) Bus.log("폰 저장 공간 정리: ${n}개 삭제(상한 ${prefs.maxLocalGb}GB)")
        }
    }

    /** 오래된 .part 조각, 짝 없는 업로드 표시 파일, 빈 날짜 폴더 정리 */
    private fun cleanStale() {
        val old = System.currentTimeMillis() - 2 * 86_400_000L
        val days = root.listFiles(FileFilter { it.isDirectory }) ?: return
        for (d in days) {
            val files = d.listFiles() ?: continue
            val names = files.mapTo(HashSet()) { it.name }
            for (f in files) {
                val n = f.name
                if (n.endsWith(".part") && f.lastModified() < old) f.delete()
                else if (n.startsWith(".") && n.endsWith(".up") && n.substring(1, n.length - 3) !in names) f.delete()
            }
            if (d.list()?.isEmpty() == true) d.delete()
        }
    }

    /**
     * A810 클립 발견(GPS 로그와 무관): 페어링되면 서명 getfilelist로 녹화 목록을 훑어 새 클립을 받는다.
     * (A810 전용 오픈소스 뷰어 Kino와 같은 호출 — 파일명 NO|EV|PA YYYYMMDD-HHMMSS-카운터F|R.MP4, 경로 //mnt/sd/<종류>/<Front|Rear>)
     *  - 카메라가 목록을 오래된 순/최신 순 중 어느 쪽으로 주는지 펌웨어마다 다를 수 있어 첫 페이지와 마지막 페이지를 함께 본다.
     *  - 충격·주차: 최근 7일 안의 클립은 모두 받는다(이미 받은 건 건너뜀).
     *  - 일반: 처음 훑을 때 가장 최신 이름을 기준으로 삼고 그 뒤에 생긴 것만 받는다(과거 수천 개를 한꺼번에 받지 않게).
     *    지금 녹화 중인 맨 마지막 클립은 다음 번에 받는다.
     */
    private val normalBaseline = HashMap<String, String>()   // 카메라 이름 접두 무관: "F"/"R" → 기준 이름(시각부)
    private var sweepN = 0
    private val pageHint = HashMap<String, Int>()
    private val sweepLogged = HashSet<String>()

    @Synchronized fun sweepWithList() {
        if (prefs.camToken.isEmpty()) return
        val n = sweepN++
        val types = buildList {
            add("Event"); add("Parking")
            if (prefs.syncLatest) add("Normal")                          // 최신 우선 연속 동기화: 매번(약 10초)
            else if (prefs.downloadNormal && n % 3 == 0) add("Normal")  // 일반은 30초마다(텔레메트리 10초 주기 기준)
        }
        val weekAgo = java.text.SimpleDateFormat("yyyyMMdd", java.util.Locale.US)
            .format(java.util.Date(System.currentTimeMillis() - 7 * 86_400_000L))
        for (t in types) {
            val files = listEnds(t)
            if (sweepLogged.add(t)) Bus.log("대시캠 목록 확인(${t}): ${files.size}개")
            if (files.isEmpty()) continue
            val clips = files.filter { nameRe.matches(it.name) }
            if (t == "Normal") {
                for (side in if (!prefs.syncLatest) listOf("F", "R") else listOfNotNull("F".takeIf { prefs.syncFront }, "R".takeIf { prefs.syncRear })) {
                    val mine = clips.filter { it.name.endsWith("$side.MP4") }.sortedBy { it.name.substring(2) }
                    if (mine.isEmpty()) continue
                    val newest = mine.last().name.substring(2)
                    val base = normalBaseline[side]
                    if (base == null) {
                        normalBaseline[side] = newest
                        // 붙자마자: 최근 몇 시간 안 끝난 주행부터 거슬러 받기(최신 먼저는 다운로드 순서가 맡음)
                        if (prefs.syncLatest) {
                            val now = System.currentTimeMillis()
                            val back = mine.dropLast(1).filter { ServiceLogic.withinBacklog(it.name, now, prefs.syncBacklogHours) && !haveLocal(it) }
                            for (f in back) enqueue(f.name, f.url)
                            if (back.isNotEmpty()) Bus.log("대시캠 연결 — 최근 ${prefs.syncBacklogHours}시간 주행 ${back.size}개를 최신부터 받기")
                        }
                        continue
                    }
                    for (f in mine.dropLast(1)) if (f.name.substring(2) > base && !haveLocal(f)) enqueue(f.name, f.url)
                    // 맨 마지막(녹화 중)을 뺀 것까지 처리했으니 기준을 그 직전으로
                    mine.dropLast(1).lastOrNull()?.let { if (it.name.substring(2) > base) normalBaseline[side] = it.name.substring(2) }
                }
            } else {
                for (f in clips) if (f.name.substring(2, 10) >= weekAgo && !haveLocal(f)) enqueue(f.name, f.url)
            }
        }
    }

    /** 대시캠 앨범: 종류 코드(1 충격, 4 주행, 2 주차)의 전체 녹화 목록, 최신 순. (목록, 실패 시 대시캠 응답) */
    fun album(code: String): Pair<List<Proto.CamFile>, String?> {
        if (prefs.camToken.isEmpty()) return emptyList<Proto.CamFile>() to "페어링 후 볼 수 있습니다"
        // A810 전용 뷰어(Kino)처럼 -type에는 이름(Event/Normal/Parking)을 넣고, 안 되면 숫자 코드로 다시 시도.
        // 카메라가 -type을 무시하고 전부 줄 수도 있어 응답의 type 필드로 거른다(parseFileList).
        val name = Proto.FILE_TYPE_CODES.entries.firstOrNull { it.value == code }?.key
        val out = ArrayList<Proto.CamFile>()
        var err: String? = null
        for (t in listOfNotNull(name, code)) {
            out.clear(); err = null
            var start = 0
            for (page in 0 until 30) {
                val body = api.call("getfilelist.cgi", listOf("start" to "$start", "end" to "${start + 99}", "type" to t))
                val fl = Proto.parseFileList(body, code)
                if (fl.rc != Proto.RC_OK) { err = "대시캠 응답(-type=$t): ${body?.take(200) ?: "없음"}"; break }
                out += fl.files
                if (fl.rawCount < 100) break
                start += 100
            }
            if (out.isNotEmpty()) { err = null; break }
        }
        Bus.log("대시캠 앨범(종류 $code): ${out.size}개" + (err?.let { " · $it" } ?: ""))
        return out.filter { nameRe.matches(it.name) }.distinctBy { it.url }.sortedByDescending { it.name.substring(2) } to err
    }

    /** 폰에 받아 둘 위치(날짜 폴더) */
    fun localFile(name: String): File = File(File(root, name.substring(2, 10)), name)

    /**
     * 대시캠 앨범 전체(전방+후방, 모든 종류). getfilecount에서 개수가 있는 종류 코드를 모두 훑는다.
     * A810 실기기: 4 = 주행 전방(625), 8 = 주행 후방(624, 오픈소스 touge-dash의 A810 설정과 일치), 1 = 충격.
     * 숫자 코드만 쓴다(이름 Lapse가 8로 잘못 매핑되는 문제 방지). 결과는 새로고침 전까지 보관.
     */
    @Volatile private var albumCache: List<Proto.CamFile>? = null

    fun albumAll(force: Boolean): Pair<List<Proto.CamFile>, String?> {
        if (!force) albumCache?.let { return it to null }
        if (prefs.camToken.isEmpty()) return emptyList<Proto.CamFile>() to "페어링 후 볼 수 있습니다"
        val fc = api.call("getfilecount.cgi")
        val codes = Regex("\\{\\s*\"type\"\\s*:\\s*\"?(\\d+)\"?\\s*,\\s*\"count\"\\s*:\\s*\"?(\\d+)\"?").findAll(fc ?: "")
            .map { it.groupValues[1] to (it.groupValues[2].toIntOrNull() ?: 0) }
            .filter { it.first != "0" && it.second > 0 }.map { it.first }.toList()
            .ifEmpty { listOf("1", "2", "4", "8") }
        val out = ArrayList<Proto.CamFile>()
        val notes = ArrayList<String>()
        for (code in codes) {
            var start = 0
            var n = 0
            for (page in 0 until 40) {
                val body = api.call("getfilelist.cgi", listOf("start" to "$start", "end" to "${start + 99}", "type" to code))
                val fl = Proto.parseFileList(body, code)
                if (fl.rc != Proto.RC_OK) { notes += "종류 $code 거부: ${body?.take(80)}"; break }
                out += fl.files; n += fl.files.size
                if (fl.rawCount < 100) break
                start += 100
            }
            notes += "종류 $code ${n}개"
        }
        Bus.log("대시캠 앨범 전체: ${out.size}개 (" + notes.joinToString(", ") + ")")
        val list = out.filter { nameRe.matches(it.name) }.distinctBy { it.url }.sortedByDescending { it.name.substring(2) }
        albumCache = list
        return list to (if (list.isEmpty()) notes.joinToString("\n") else null)
    }

    /** 공식 앱의 '앨범 보기' 모드. 대시캠이 파일 제공을 우선할 수 있다(녹화가 멈출 수도 있어 사용자가 켤 때만) */
    fun albumMode(on: Boolean): String {
        val r = api.call("setaccessalbum.cgi", listOf("enable" to if (on) "1" else "0"))
        val rec = api.call("getdvrstate.cgi")
        Bus.log("앨범 모드 ${if (on) "켬" else "끔"}: ${r?.take(80)} · 녹화 상태 ${rec?.take(120)}")
        return Proto.rcText(Proto.resultCode(r))
    }

    /** 앨범에서 고른 클립을 지금 받기(이전에 받다 실패했어도 다시) */
    private val urgent: MutableSet<String> = java.util.concurrent.ConcurrentHashMap.newKeySet()

    fun fetchNow(f: Proto.CamFile) {
        urgent.add(f.name)
        synchronized(seen) { seen.remove(f.name) }
        enqueue(f.name, f.url)
        Bus.log("받기 요청(앨범): ${f.name} ${(f.size ?: 0) / 1_000_000}MB")
    }

    /** 이미 폰에 다 받은 클립(목록의 크기와 같으면 확실, 크기를 모르면 파일이 있으면) */
    private fun haveLocal(f: Proto.CamFile): Boolean {
        val local = File(File(root, f.name.substring(2, 10)), f.name)
        return local.exists() && (f.size == null || f.size <= 0 || local.length() == f.size)
    }

    /** 목록의 첫 페이지와 마지막 페이지(카운트를 알면) — 오래된 순/최신 순 어느 쪽이든 최신 항목이 포함되게 */
    /** 종류 코드(4 주행 전방, 8 주행 후방 …)의 최근 녹화(첫·마지막 페이지) — 기능(녹화 감시·증거)용 */
    @Synchronized fun ends(code: String): List<Proto.CamFile> = listEnds(code).filter { nameRe.matches(it.name) }

    private fun listEnds(type: String): List<Proto.CamFile> {
        val code = Proto.FILE_TYPE_CODES[type]
        for (t in listOfNotNull(type, code).distinct()) {
            val first = Proto.parseFileList(api.call("getfilelist.cgi", listOf("start" to "0", "end" to "99", "type" to t)), code)
            if (first.rc != Proto.RC_OK) continue
            if (first.rawCount < 100) return first.files
            // 100개 이상: 끝 쪽 페이지를 찾는다(최대 5000개). 지난번 끝 페이지 위치부터 찾아 요청 수를 줄인다.
            val page = { st: Int -> Proto.parseFileList(api.call("getfilelist.cgi", listOf("start" to "$st", "end" to "${st + 99}", "type" to t)), code) }
            var start = pageHint[t]?.takeIf { it >= 100 } ?: 100
            var last = page(start)
            if (last.rc != Proto.RC_OK || last.rawCount == 0) { start = 100; last = page(start) }   // 루프 녹화로 지워져 줄었으면 처음부터
            while (last.rc == Proto.RC_OK && last.rawCount >= 100 && start < 4900) {
                val next = page(start + 100)
                if (next.rc != Proto.RC_OK || next.rawCount == 0) break
                start += 100; last = next
            }
            pageHint[t] = start
            return (first.files + (if (last.rc == Proto.RC_OK) last.files else emptyList())).distinctBy { it.url }
        }
        return emptyList()
    }
}
