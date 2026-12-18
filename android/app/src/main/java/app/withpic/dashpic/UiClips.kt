package app.withpic.dashpic

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Share
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.FileProvider
import androidx.media3.common.MediaItem
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/** 같은 시각에 녹화된 전·후방 클립 한 묶음 */
internal data class ClipGroup(val key: String, val kind: String, val date: String, val time: String, val front: LocalClip?, val rear: LocalClip?) {
    val clips: List<LocalClip> get() = listOfNotNull(front, rear)
    val first: LocalClip get() = front ?: rear!!
    val allUploaded: Boolean get() = clips.all { it.uploaded }
    val someUploaded: Boolean get() = clips.any { it.uploaded }
    val size: Long get() = clips.sumOf { it.size }
}

internal fun groupClips(list: List<LocalClip>): List<ClipGroup> =
    list.groupBy { "${it.kind}|${it.date}|${it.time}" }.map { (k, v) ->
        val f = v.firstOrNull { it.cam == "F" }
        val r = v.firstOrNull { it.cam != "F" }
        ClipGroup(k, v.first().kind, v.first().date, v.first().time, f, r)
    }

@Composable
internal fun kindColor(kind: String): Color = when (kind) { "EV" -> dc.bad; "PA" -> dc.warn; else -> dc.accent }

internal fun dayLabel(date: String): String {
    val today = ServiceLogic.kstDay(System.currentTimeMillis())
    val yday = ServiceLogic.kstDay(System.currentTimeMillis() - 86_400_000L)
    return when (date) { today -> "오늘 · $date"; yday -> "어제 · $date"; else -> date }
}

// ============================ 클립 ============================
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun ClipsScreen(st: UiState, prefs: Prefs, pad: PaddingValues) {
    // 폰 보관함(받은 클립) / 대시캠 앨범(대시캠 SD 카드의 전체 녹화)
    var cam by rememberSaveable { mutableStateOf(st.paired && st.camLinked) }
    Column(Modifier.fillMaxSize().padding(top = pad.calculateTopPadding())) {
        Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            FilterChip(selected = !cam, onClick = { cam = false }, label = { Text("폰 보관함") }, modifier = Modifier.heightIn(min = 48.dp))
            FilterChip(selected = cam, onClick = { cam = true }, label = { Text("대시캠 앨범") }, modifier = Modifier.heightIn(min = 48.dp))
        }
        val inner = PaddingValues(bottom = pad.calculateBottomPadding())
        if (cam) CamAlbum(st, prefs, inner) else PhoneClips(st, prefs, inner)
    }
}

@OptIn(ExperimentalFoundationApi::class, androidx.compose.material3.ExperimentalMaterial3Api::class)
@Composable
private fun PhoneClips(st: UiState, prefs: Prefs, pad: PaddingValues) {
    val ctx = LocalContext.current
    val c = dc
    val scope = rememberCoroutineScope()
    var filter by rememberSaveable { mutableStateOf("") }
    var refresh by remember { mutableIntStateOf(0) }
    val clips by produceState<List<LocalClip>?>(null, st.downloaded, st.uploaded, refresh) {
        value = withContext(Dispatchers.IO) { ClipStore.list(ctx) }
    }
    var pulling by remember { mutableStateOf(false) }
    LaunchedEffect(clips) { pulling = false }
    var playing by remember { mutableStateOf<ClipGroup?>(null) }
    var deleting by remember { mutableStateOf<ClipGroup?>(null) }
    val all = clips.orEmpty()
    val groups = remember(all) { groupClips(all) }
    val shown = groups.filter { filter.isEmpty() || it.kind == filter }
    val canUpload = prefs.agentToken.isNotBlank() && RelayService.instance != null

    Column(Modifier.fillMaxSize().padding(top = pad.calculateTopPadding())) {
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf("" to "전체", "EV" to "충격", "PA" to "주차", "NO" to "주행").forEach { (k, l) ->
                val n = if (k.isEmpty()) groups.size else groups.count { it.kind == k }
                FilterChip(selected = filter == k, onClick = { filter = k }, label = { Text("$l ${n}") }, modifier = Modifier.heightIn(min = 48.dp))
            }
        }
        if (clips != null && all.isNotEmpty()) {
            val waiting = groups.count { !it.allUploaded }
            Text("${groups.size}건 · ${gb(all.sumOf { it.size })} · 폰에만 있음 ${waiting}건", color = c.muted, fontSize = 12.sp,
                modifier = Modifier.padding(horizontal = 20.dp, vertical = 2.dp))
        }
        if (shown.isEmpty()) {
            Box(Modifier.fillMaxSize().padding(32.dp), contentAlignment = Alignment.Center) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Icon(IcFilm, null, tint = c.muted, modifier = Modifier.size(40.dp))
                    Spacer(Modifier.height(12.dp))
                    Text(when {
                        clips == null -> "불러오는 중…"
                        all.isEmpty() -> "아직 받은 클립이 없습니다.\n대시캠이 연결·페어링되면 녹화가 끝나는 대로 여기에 쌓입니다."
                        else -> "이 종류의 클립이 없습니다."
                    }, color = c.muted, fontSize = 14.sp, lineHeight = 21.sp, textAlign = TextAlign.Center)
                }
            }
        } else androidx.compose.material3.pulltorefresh.PullToRefreshBox(isRefreshing = pulling, onRefresh = { pulling = true; refresh++ },
            modifier = Modifier.fillMaxSize()) { LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = pad.calculateBottomPadding() + 16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            val byDate = shown.groupBy { it.date }
            byDate.forEach { (date, list) ->
                stickyHeader(key = "h$date") {
                    Text(dayLabel(date) + "  ${list.size}건", color = c.muted, fontSize = 13.sp, fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.fillMaxWidth().background(c.bg).padding(top = 10.dp, bottom = 6.dp, start = 4.dp))
                }
                items(list, key = { it.key }) { g ->
                    ClipRow(g, canUpload, onPlay = { playing = g }, onUpload = {
                        val svc = RelayService.instance
                        val todo = g.clips.filter { !it.uploaded }
                        if (svc != null) todo.forEach { svc.clips.queueUpload(it.file, force = true) }
                        Bus.set { it.copy(toast = if (todo.size == 1) "${todo[0].file.name} 업로드 대기열에 추가" else "${todo.size}개 파일 업로드 대기열에 추가") }
                    }, onShare = { f -> shareClip(ctx, f) }, onDelete = { deleting = g })
                }
            }
        } }
    }
    playing?.let { g -> ClipPlayer(g) { playing = null; refresh++ } }
    deleting?.let { g ->
        AlertDialog(
            onDismissRequest = { deleting = null },
            title = { Text("클립을 삭제할까요?") },
            text = {
                Text("${g.date} ${g.time} ${g.first.kindLabel} 클립 ${g.clips.size}개(${gb(g.size)})를 폰에서 지웁니다. 되돌릴 수 없습니다." +
                    (if (g.allUploaded) " 서버에 올린 사본은 남습니다." else " 서버에 올리지 않은 파일은 영구히 사라집니다.") +
                    " 대시캠에 남아 있는 충격·주차 클립은 나중에 다시 받아질 수 있습니다.", lineHeight = 20.sp)
            },
            confirmButton = {
                TextButton(onClick = {
                    val target = g; deleting = null
                    scope.launch {
                        val n = withContext(Dispatchers.IO) {
                            target.clips.count { cl -> runCatching { ClipStore.markerOf(cl.file).delete(); cl.file.delete() }.getOrDefault(false) }
                        }
                        Bus.log("클립 삭제(폰): ${target.clips.joinToString { it.file.name }}")
                        Bus.set { it.copy(toast = "${n}개 파일을 삭제했습니다") }
                        refresh++
                    }
                }) { Text("삭제", color = c.bad) }
            },
            dismissButton = { TextButton(onClick = { deleting = null }) { Text("취소") } },
        )
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ClipRow(g: ClipGroup, canUpload: Boolean, onPlay: () -> Unit, onUpload: () -> Unit, onShare: (File) -> Unit, onDelete: () -> Unit) {
    val c = dc
    val kc = kindColor(g.kind)
    var menu by remember { mutableStateOf(false) }
    Row(
        Modifier.fillMaxWidth().heightIn(min = 72.dp).clip(CardShape).background(c.card).border(1.dp, c.line, CardShape)
            .combinedClickable(onClick = onPlay, onLongClick = { menu = true }),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Spacer(Modifier.width(12.dp))
        Box(Modifier.width(4.dp).height(44.dp).clip(RoundedCornerShape(2.dp)).background(kc))
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f).padding(vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(g.time, color = c.txt, style = NumStyle.copy(fontSize = 20.sp))
                Spacer(Modifier.width(10.dp))
                Tag(g.first.kindLabel, kc)
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                CamPill("전방", g.front != null)
                CamPill("후방", g.rear != null)
                Text(gb(g.size), color = c.muted, fontSize = 12.sp, style = NumStyle.copy(fontWeight = FontWeight.Normal))
            }
        }
        when {
            g.allUploaded -> Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(horizontal = 4.dp)) {
                Icon(Icons.Filled.CheckCircle, "서버에 있음", tint = c.ok, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(4.dp))
                Text("서버", color = c.ok, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
            }
            else -> IconButton(enabled = canUpload, onClick = onUpload) {
                Icon(IcUpload, if (g.someUploaded) "나머지 서버로 올리기" else "서버로 올리기", tint = if (canUpload) c.accent else c.muted)
            }
        }
        Box {
            IconButton(onClick = { menu = true }) { Icon(Icons.Filled.MoreVert, "더보기", tint = c.muted) }
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                g.front?.let { f -> DropdownMenuItem(text = { Text("전방 공유") }, leadingIcon = { Icon(Icons.Filled.Share, null) }, onClick = { menu = false; onShare(f.file) }) }
                g.rear?.let { r -> DropdownMenuItem(text = { Text("후방 공유") }, leadingIcon = { Icon(Icons.Filled.Share, null) }, onClick = { menu = false; onShare(r.file) }) }
                if (!g.allUploaded) DropdownMenuItem(text = { Text("서버로 올리기") }, enabled = canUpload, leadingIcon = { Icon(IcUpload, null) },
                    onClick = { menu = false; onUpload() })
                DropdownMenuItem(text = { Text("폰에서 삭제", color = c.bad) }, leadingIcon = { Icon(Icons.Filled.Delete, null, tint = c.bad) },
                    onClick = { menu = false; onDelete() })
            }
        }
    }
}

@Composable
private fun CamPill(label: String, has: Boolean) {
    val c = dc
    Text(label, fontSize = 11.sp, fontWeight = FontWeight.SemiBold, color = if (has) c.txt else c.muted.copy(alpha = .5f),
        modifier = Modifier.clip(RoundedCornerShape(6.dp)).background(if (has) c.card2 else Color.Transparent)
            .border(1.dp, c.line, RoundedCornerShape(6.dp)).padding(horizontal = 6.dp, vertical = 2.dp))
}

private fun shareClip(ctx: Context, f: File) {
    runCatching {
        val uri: Uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.files", f)
        val send = Intent(Intent.ACTION_SEND).setType("video/mp4").putExtra(Intent.EXTRA_STREAM, uri)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        ctx.startActivity(Intent.createChooser(send, "클립 공유").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
    }.onFailure { Bus.set { s -> s.copy(toast = "공유할 수 없습니다: ${it.message ?: it.javaClass.simpleName}") } }
}

// ---------- 전체 화면 재생: 전·후방 전환(재생 위치 유지) ----------
@androidx.annotation.OptIn(UnstableApi::class)
@Composable
private fun ClipPlayer(g: ClipGroup, onClose: () -> Unit) {
    val ctx = LocalContext.current
    var rear by remember(g.key) { mutableStateOf(g.front == null) }
    val cur = (if (rear) g.rear else g.front) ?: g.first
    val player = remember(g.key) { ExoPlayer.Builder(ctx).build().apply { playWhenReady = true } }
    DisposableEffect(player) { onDispose { player.release() } }
    LaunchedEffect(cur.file) {
        val pos = player.currentPosition
        player.setMediaItem(MediaItem.fromUri(Uri.fromFile(cur.file)))
        player.prepare()
        if (pos > 0) player.seekTo(pos)
    }
    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        Column(Modifier.fillMaxSize().background(Color.Black).safeDrawingPadding()) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = onClose) { Icon(Icons.Filled.Close, "닫기", tint = Color.White) }
                Column(Modifier.weight(1f)) {
                    Text("${g.date} ${g.time}", color = Color.White, style = NumStyle.copy(fontSize = 17.sp))
                    Text(g.first.kindLabel + " · " + (if (cur.uploaded) "서버에 있음" else "폰에만 있음"), color = Color(0xFFB0B8C4), fontSize = 12.sp)
                }
                Tag(g.first.kindLabel, kindColor(g.kind))
                Spacer(Modifier.width(8.dp))
            }
            Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                AndroidView(factory = { PlayerView(it).apply { this.player = player } },
                    modifier = Modifier.fillMaxWidth().aspectRatio(16f / 9f), update = { it.player = player })
            }
            Row(Modifier.fillMaxWidth().padding(16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally)) {
                FilterChip(selected = !rear, enabled = g.front != null, onClick = { rear = false }, label = { Text("전방") }, modifier = Modifier.heightIn(min = 48.dp))
                FilterChip(selected = rear, enabled = g.rear != null, onClick = { rear = true }, label = { Text("후방") }, modifier = Modifier.heightIn(min = 48.dp))
                Spacer(Modifier.width(8.dp))
                IconButton(onClick = { shareClip(ctx, cur.file) }) { Icon(Icons.Filled.Share, "공유", tint = Color.White) }
            }
            Text(cur.file.name, color = Color(0xFF8A94A3), fontSize = 11.sp, modifier = Modifier.padding(start = 16.dp, end = 16.dp, bottom = 12.dp))
        }
    }
}
