package app.withpic.dashpic

import android.net.Uri
import androidx.annotation.OptIn
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.ui.PlayerView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** 대시캠 SD 카드의 녹화 한 건(같은 시각의 전방·후방 묶음) */
private data class CamPair(val key: String, val front: Proto.CamFile?, val rear: Proto.CamFile?) {
    val kind: String get() = key.take(2)
    val date: String get() = key.substring(2, 10)
    val time: String get() = key.substring(11, 17).let { "${it.substring(0, 2)}:${it.substring(2, 4)}:${it.substring(4, 6)}" }
    val size: Long get() = (front?.size ?: 0L) + (rear?.size ?: 0L)
    val files: List<Proto.CamFile> get() = listOfNotNull(front, rear)
}

/** 파일명 끝 "F.MP4"/"R.MP4"를 떼어 같은 녹화끼리 묶는다(예: EV20261218-100608-000301) */
private fun pairUp(list: List<Proto.CamFile>): List<CamPair> {
    val fronts = list.filter { it.name.endsWith("F.MP4") }
    val rears = list.filter { it.name.endsWith("R.MP4") }
    val byName = rears.associateBy { it.name }
    val match = Proto.matchRear(fronts.map { it.name }, rears.map { it.name })
    val used = match.values.toSet()
    return (fronts.map { f -> CamPair(f.name.dropLast(5), f, match[f.name]?.let { byName[it] }) } +
        rears.filter { it.name !in used }.map { r -> CamPair(r.name.dropLast(5), null, r) })
        .distinctBy { it.key }
        .sortedByDescending { it.key.substring(2) }
}

/** 받을 파일: 전방(+설정에 따라 같은 시각 후방) */
private fun toFetch(p: CamPair, rearToo: Boolean): List<Proto.CamFile> =
    if (p.front == null) listOfNotNull(p.rear) else listOfNotNull(p.front, if (rearToo) p.rear else null)

@kotlin.OptIn(ExperimentalFoundationApi::class, androidx.compose.material3.ExperimentalMaterial3Api::class)
@Composable
internal fun CamAlbum(st: UiState, prefs: Prefs, pad: PaddingValues) {
    val c = dc
    var kind by rememberSaveable { mutableStateOf("NO") }
    var reload by remember { mutableIntStateOf(0) }
    var playing by remember { mutableStateOf<CamPair?>(null) }
    val ready = st.camLinked && st.paired
    val result by produceState<Pair<List<Proto.CamFile>, String?>?>(null, reload, ready) {
        value = null
        value = if (!ready) null else withContext(Dispatchers.IO) {
            RelayService.instance?.clips?.albumAll(force = reload > 0) ?: (emptyList<Proto.CamFile>() to "중계가 꺼져 있습니다")
        }
    }
    var refreshing by remember { mutableStateOf(false) }
    var lastResult by remember { mutableStateOf<Pair<List<Proto.CamFile>, String?>?>(null) }
    LaunchedEffect(result) { if (result != null) { lastResult = result; refreshing = false } }
    // 당겨서 새로고침하는 동안에는 이전 목록을 그대로 보여 준다
    val shown = result ?: if (refreshing) lastResult else null
    val allPairs = remember(shown) { pairUp(shown?.first.orEmpty()) }
    val pairs = remember(allPairs, kind) { allPairs.filter { it.kind == kind } }
    var albumMode by remember { mutableStateOf(false) }
    var rearToo by remember { mutableStateOf(prefs.fetchRearToo) }
    DisposableEffect(Unit) {
        onDispose { if (albumMode) Thread { runCatching { RelayService.instance?.clips?.albumMode(false) } }.start() }
    }
    val ctx = LocalContext.current
    val local by produceState(emptySet<String>(), st.downloaded, result) {
        value = withContext(Dispatchers.IO) { ClipStore.list(ctx, 5000).map { it.file.name }.toSet() }
    }

    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            listOf("NO" to "주행", "EV" to "충격", "PA" to "주차").forEach { (k, l) ->
                val n = allPairs.count { it.kind == k }
                FilterChip(selected = kind == k, onClick = { kind = k }, label = { Text(if (shown == null) l else "$l ${n}") }, modifier = Modifier.heightIn(min = 48.dp))
            }
            FilterChip(selected = rearToo, onClick = { rearToo = !rearToo; prefs.fetchRearToo = rearToo },
                label = { Text("후방도 같이 받기") }, modifier = Modifier.heightIn(min = 48.dp))
            FilterChip(selected = albumMode, enabled = ready, onClick = {
                val want = !albumMode; albumMode = want
                Thread { val r = RelayService.instance?.clips?.albumMode(want); Bus.set { it.copy(toast = "앨범 모드 ${if (want) "켬" else "끔"}: ${r ?: "-"}") } }.start()
            }, label = { Text("앨범 모드") }, modifier = Modifier.heightIn(min = 48.dp))
            IconButton(onClick = { reload++ }, modifier = Modifier.size(48.dp)) { Icon(Icons.Filled.Refresh, "새로고침", tint = c.muted) }
        }
        when {
            !st.camLinked -> AlbumEmpty("대시캠 Wi-Fi에 연결되면\n대시캠에 저장된 녹화를 볼 수 있습니다.")
            !st.paired -> AlbumEmpty("대시캠과 페어링하면 녹화 목록을 볼 수 있습니다.\n진단 탭에서 페어링하세요.")
            shown == null -> AlbumEmpty("대시캠에서 목록을 받는 중…", loading = true)
            pairs.isEmpty() -> AlbumEmpty(shown.second ?: "이 종류의 녹화가 없습니다.\n아래로 당기거나 ⟳로 새로고침하세요.")
            else -> {
                if (albumMode) Text("앨범 모드: 공식 앱처럼 대시캠이 파일 제공을 우선합니다. 녹화가 멈출 수 있으니 받은 뒤 꺼 주세요.",
                    color = c.warn, fontSize = 12.sp, modifier = Modifier.padding(horizontal = 20.dp, vertical = 2.dp))
                Text("대시캠 ${pairs.size}건 · ${gb(pairs.sumOf { it.size })}", color = c.muted, fontSize = 12.sp,
                    modifier = Modifier.padding(horizontal = 20.dp, vertical = 2.dp))
                androidx.compose.material3.pulltorefresh.PullToRefreshBox(isRefreshing = refreshing, onRefresh = { refreshing = true; reload++ },
                    modifier = Modifier.fillMaxSize()) {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = pad.calculateBottomPadding() + 16.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    pairs.groupBy { it.date }.forEach { (date, list) ->
                        stickyHeader(key = "h$date") {
                            Text(dayLabel(date) + "  ${list.size}건", color = c.muted, fontSize = 13.sp, fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.fillMaxWidth().background(c.bg).padding(top = 10.dp, bottom = 6.dp, start = 4.dp))
                        }
                        items(list, key = { it.key }) { p -> AlbumRow(p, prefs.camHost, st.dl, local, rearToo, onPlay = { playing = p }) }
                    }
                }
                }
            }
        }
    }
    playing?.let { p -> CamStreamPlayer(p, prefs) { playing = null } }
}

@Composable
private fun AlbumEmpty(msg: String, loading: Boolean = false) {
    val c = dc
    Box(Modifier.fillMaxSize().padding(32.dp), contentAlignment = Alignment.Center) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            if (loading) CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 2.dp, color = c.accent)
            else Icon(IcFilm, null, tint = c.muted, modifier = Modifier.size(40.dp))
            Spacer(Modifier.height(12.dp))
            Text(msg, color = c.muted, fontSize = 14.sp, lineHeight = 21.sp, textAlign = TextAlign.Center)
        }
    }
}

@Composable
private fun AlbumRow(p: CamPair, host: String, dl: DlProgress?, local: Set<String>, rearToo: Boolean, onPlay: () -> Unit) {
    val c = dc
    var asked by remember(p.key) { mutableStateOf(false) }
    Row(
        Modifier.fillMaxWidth().background(c.card, CardShape).border(1.dp, c.line, CardShape).clickable(onClick = onPlay)
            .padding(start = 10.dp, end = 4.dp, top = 10.dp, bottom = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        CamThumb(p.front ?: p.rear, host)
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(p.time, color = c.txt, style = NumStyle.copy(fontSize = 18.sp))
                Spacer(Modifier.width(8.dp))
            }
            Spacer(Modifier.height(4.dp))
            Tag(kindName(p.kind), kindColor(p.kind))
            Spacer(Modifier.height(4.dp))
            val have = p.files.count { it.name in local }
            Text(listOfNotNull(p.front?.let { "전방" }, p.rear?.let { "후방" }).joinToString(" · ") + " · ${gb(p.size)}" +
                (if (have == p.files.size) " · 폰에 있음" else if (have > 0) " · 폰에 ${have}개" else if (asked) " · 받기 대기" else ""),
                color = if (have == p.files.size) c.ok else c.muted, fontSize = 12.sp)
            val mine = dl?.takeIf { d -> p.files.any { it.name == d.name } }
            if (mine != null) {
                Spacer(Modifier.height(6.dp))
                androidx.compose.material3.LinearProgressIndicator(progress = { mine.percent / 100f },
                    modifier = Modifier.fillMaxWidth().height(4.dp), color = c.accent, trackColor = c.card2)
                Text("${mine.percent}% · ${"%.1f".format(mine.bytesPerSec / 1e6)} MB/s" + (if (mine.etaSec >= 0) " · 남은 ${mine.etaSec}초" else ""),
                    color = c.accent, fontSize = 11.sp)
            }
        }
        IconButton(onClick = onPlay, modifier = Modifier.size(48.dp)) { Icon(Icons.Filled.PlayArrow, "재생", tint = c.accent) }
        IconButton(onClick = {
            val svc = RelayService.instance ?: return@IconButton
            val list = toFetch(p, rearToo)
            list.forEach { svc.clips.fetchNow(it) }
            asked = true
            Bus.set { it.copy(toast = "${list.size}개 파일 받기 요청" + (if (list.size == 2) "(전방+같은 시각 후방)" else "") + " — 폰 보관함에 쌓입니다") }
        }, enabled = !asked, modifier = Modifier.size(48.dp)) {
            Icon(Icons.Filled.KeyboardArrowDown, "폰으로 받기", tint = if (asked) c.muted else c.txt)
        }
    }
}

/** 대시캠 Wi-Fi로 바로 스트리밍 재생(받지 않고 봄). 이미 폰에 받은 파일이면 그것을 재생 */
@OptIn(UnstableApi::class)
@Composable
private fun CamStreamPlayer(p: CamPair, prefs: Prefs, onClose: () -> Unit) {
    val ctx = LocalContext.current
    var rear by remember(p.key) { mutableStateOf(p.front == null) }
    val cur = (if (rear) p.rear else p.front) ?: p.files.first()
    var status by remember(cur.url) { mutableStateOf("불러오는 중…") }
    val player = remember(p.key) { ExoPlayer.Builder(ctx).build().apply { playWhenReady = true } }
    DisposableEffect(player) {
        val l = object : Player.Listener {
            override fun onPlaybackStateChanged(s: Int) { if (s == Player.STATE_READY) status = "" else if (s == Player.STATE_BUFFERING) status = "불러오는 중…" }
            override fun onPlayerError(e: PlaybackException) {
                status = "재생 실패: ${e.errorCodeName}"
                Bus.log("앨범 재생 오류 ${cur.name}: ${e.errorCodeName} · ${e.cause?.message?.take(120) ?: ""}")
            }
        }
        player.addListener(l)
        onDispose { player.removeListener(l); player.release() }
    }
    LaunchedEffect(cur.url) {
        val pos = player.currentPosition
        val local = RelayService.instance?.clips?.localFile(cur.name)?.takeIf { it.exists() && (cur.size == null || it.length() == cur.size) }
        val http = RelayService.instance?.links?.camHttp
        when {
            local != null -> player.setMediaItem(MediaItem.fromUri(Uri.fromFile(local)))
            http != null -> player.setMediaSource(ProgressiveMediaSource.Factory(OkHttpDataSource.Factory(http))
                .createMediaSource(MediaItem.fromUri("http://${prefs.camHost}${cur.url}")))
            else -> { status = "대시캠 연결이 끊겼습니다"; return@LaunchedEffect }
        }
        player.prepare()
        if (pos > 0) player.seekTo(pos)
    }
    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        Column(Modifier.fillMaxSize().background(Color.Black).safeDrawingPadding()) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = onClose) { Icon(Icons.Filled.Close, "닫기", tint = Color.White) }
                Column(Modifier.weight(1f)) {
                    Text("${p.date.substring(0, 4)}-${p.date.substring(4, 6)}-${p.date.substring(6, 8)} ${p.time}", color = Color.White, style = NumStyle.copy(fontSize = 17.sp))
                    Text("대시캠에서 바로 재생 · ${gb(cur.size ?: 0L)}", color = Color(0xFFB0B8C4), fontSize = 12.sp)
                }
                Tag(kindName(p.kind), kindColor(p.kind))
                Spacer(Modifier.width(8.dp))
            }
            Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                AndroidView(factory = { PlayerView(it).apply { this.player = player } },
                    modifier = Modifier.fillMaxWidth().aspectRatio(16f / 9f), update = { it.player = player })
                if (status.isNotEmpty()) Text(status, color = Color.White, fontSize = 13.sp,
                    modifier = Modifier.background(Color(0xB3000000), CardShape).padding(12.dp))
            }
            Row(Modifier.fillMaxWidth().padding(16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally)) {
                FilterChip(selected = !rear, enabled = p.front != null, onClick = { rear = false }, label = { Text("전방") }, modifier = Modifier.heightIn(min = 48.dp))
                FilterChip(selected = rear, enabled = p.rear != null, onClick = { rear = true }, label = { Text("후방") }, modifier = Modifier.heightIn(min = 48.dp))
                Spacer(Modifier.width(8.dp))
                val st by Bus.state.collectAsState()
                var asked by remember(p.key) { mutableStateOf(false) }
                var rearTooP by remember { mutableStateOf(prefs.fetchRearToo) }
                val names = p.files.map { it.name }
                val haveAll = toFetch(p, rearTooP).all { f -> RelayService.instance?.clips?.localFile(f.name)?.let { it.exists() && (f.size == null || it.length() == f.size) } == true }
                val mine = st.dl?.takeIf { it.name in names }
                val qPos = st.dlQueue.indexOfFirst { it in names }
                val label = when {
                    haveAll -> "폰에 있음"
                    mine != null -> "받는 중 ${mine.percent}%"
                    qPos >= 0 -> "대기 ${qPos + 1}번째"
                    asked -> "요청함"
                    else -> "폰으로 받기"
                }
                if (p.front != null && p.rear != null) FilterChip(selected = rearTooP, onClick = { rearTooP = !rearTooP; prefs.fetchRearToo = rearTooP },
                    label = { Text("후방도") }, modifier = Modifier.heightIn(min = 48.dp))
                TextButton(enabled = !haveAll && mine == null && qPos < 0, onClick = {
                    val svc = RelayService.instance
                    if (svc == null) { Bus.set { it.copy(toast = "중계가 꺼져 있어 받을 수 없습니다") }; return@TextButton }
                    toFetch(p, rearTooP).forEach { svc.clips.fetchNow(it) }
                    asked = true
                }, modifier = Modifier.heightIn(min = 48.dp)) { Text(label, color = Color.White) }
            }
            run {
                val st by Bus.state.collectAsState()
                val mine = st.dl?.takeIf { d -> p.files.any { it.name == d.name } }
                if (mine != null) Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
                    androidx.compose.material3.LinearProgressIndicator(progress = { mine.percent / 100f }, modifier = Modifier.fillMaxWidth().height(4.dp),
                        color = Color(0xFF3D8BFF), trackColor = Color(0xFF242C38))
                    Text("${mine.name} · ${mine.percent}% · ${"%.1f".format(mine.bytesPerSec / 1e6)} MB/s" +
                        (if (mine.etaSec >= 0) " · 남은 ${mine.etaSec}초" else "") + " — 재생과 받기가 Wi-Fi를 나눠 써서 느려질 수 있습니다",
                        color = Color(0xFFB0B8C4), fontSize = 11.sp, modifier = Modifier.padding(top = 4.dp))
                } else if (st.dl != null && st.dlQueue.any { q -> p.files.any { it.name == q } })
                    Text("지금 받는 ${st.dl!!.name}(${st.dl!!.percent}%)이 끝나면 바로 받습니다", color = Color(0xFFB0B8C4), fontSize = 11.sp,
                        modifier = Modifier.padding(horizontal = 16.dp))
            }
            Text(cur.name, color = Color(0xFF8A94A3), fontSize = 11.sp, modifier = Modifier.padding(start = 16.dp, end = 16.dp, bottom = 12.dp))
        }
    }
}

private fun kindName(k: String) = when (k) { "EV" -> "충격"; "PA" -> "주차"; "NO" -> "주행"; else -> "타임랩스" }

/** 썸네일은 대시캠 Wi-Fi로 받아 메모리에 보관(목록을 다시 열어도 다시 받지 않게) */
private object ThumbCache { val lru = android.util.LruCache<String, androidx.compose.ui.graphics.ImageBitmap>(300) }

@Composable
private fun CamThumb(f: Proto.CamFile?, host: String) {
    val c = dc
    val url = f?.let { Proto.thumbUrl(it) }
    val bmp by produceState(url?.let { ThumbCache.lru.get(it) }, url) {
        if (url == null || value != null) return@produceState
        value = withContext(Dispatchers.IO) {
            runCatching {
                val http = RelayService.instance?.links?.camHttp ?: return@runCatching null
                http.newCall(okhttp3.Request.Builder().url("http://$host$url").build()).execute().use { r ->
                    if (!r.isSuccessful) null
                    else r.body?.bytes()?.let { b -> android.graphics.BitmapFactory.decodeByteArray(b, 0, b.size) }
                        ?.asImageBitmap()
                }
            }.getOrNull()
        }?.also { ThumbCache.lru.put(url, it) }
    }
    Box(Modifier.width(112.dp).aspectRatio(16f / 9f).clip(androidx.compose.foundation.shape.RoundedCornerShape(10.dp)).background(c.card2),
        contentAlignment = Alignment.Center) {
        val b = bmp
        if (b != null) androidx.compose.foundation.Image(b, null, contentScale = androidx.compose.ui.layout.ContentScale.Crop, modifier = Modifier.fillMaxSize())
        else Icon(IcFilm, null, tint = c.muted, modifier = Modifier.size(22.dp))
    }
}
