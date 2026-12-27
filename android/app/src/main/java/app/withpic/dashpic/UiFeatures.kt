package app.withpic.dashpic

import android.content.Intent
import android.graphics.BitmapFactory
import android.net.Uri
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

// ============================ 기능 ============================
// 대시캠 API를 조합한 기능 10+1개. 설정을 바꾸는 버튼은 정차 중에 누르도록 안내한다.

/** 서버가 관리하면 읽기 전용, 아니면 스위치 */
@Composable
private fun FSwitch(prefs: Prefs, label: String, get: () -> Boolean, desc: String? = null, put: (Boolean) -> Unit) {
    var v by remember { mutableStateOf(get()) }
    if (prefs.managed) Kv(label, if (v) "켬" else "끔", locked = true)
    else Toggle(label, v, desc) { v = it; put(it) }
}

@Composable
private fun FNum(prefs: Prefs, label: String, get: () -> Long, unit: String, put: (Long) -> Unit) {
    var v by remember { mutableStateOf(get().toString()) }
    if (prefs.managed) Kv(label, "${get()} $unit", locked = true)
    else Field("$label ($unit)", v, number = true) { s -> v = s.filter(Char::isDigit).take(5); v.toLongOrNull()?.let(put) }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun Buttons(content: @Composable () -> Unit) =
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) { content() }

@Composable
private fun Act(label: String, enabled: Boolean = true, primary: Boolean = false, onClick: () -> Unit) =
    if (primary) Button(onClick, enabled = enabled, modifier = Modifier.heightIn(min = 48.dp)) { Text(label) }
    else OutlinedButton(onClick, enabled = enabled, modifier = Modifier.heightIn(min = 48.dp)) { Text(label) }

@Composable
private fun SnapImage(path: String, modifier: Modifier = Modifier) {
    val bmp by produceState<androidx.compose.ui.graphics.ImageBitmap?>(null, path) {
        value = withContext(Dispatchers.IO) { runCatching { BitmapFactory.decodeFile(path)?.asImageBitmap() }.getOrNull() }
    }
    Box(modifier.clip(RoundedCornerShape(12.dp)).background(dc.card2), contentAlignment = Alignment.Center) {
        bmp?.let { Image(it, null, contentScale = ContentScale.Fit, modifier = Modifier.fillMaxSize()) } ?: CircularProgressIndicator(Modifier.size(24.dp))
    }
}

private fun timeOf(ts: Long) = java.time.LocalDateTime.ofEpochSecond(ts, 0, java.time.ZoneOffset.ofHours(9))
    .format(java.time.format.DateTimeFormatter.ofPattern("MM/dd HH:mm:ss"))

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun FeaturesScreen(st: UiState, prefs: Prefs, pad: PaddingValues) {
    val c = dc
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val f = st.feat
    val svc = RelayService.instance
    val ready = svc != null && st.camLinked && st.paired
    var result by remember { mutableStateOf<String?>(null) }
    fun exec(label: String, body: suspend (Features) -> String) {
        val fe = RelayService.instance?.features
        if (fe == null) { Bus.set { it.copy(toast = "중계를 먼저 켜 주세요") }; return }
        scope.launch {
            Bus.set { it.copy(feat = it.feat.copy(busy = label)) }
            val r = withContext(Dispatchers.IO) { runCatching { body(fe) }.getOrElse { "오류: ${it.message}" } }
            result = "$label: $r"
            Bus.set { it.copy(feat = it.feat.copy(busy = null), toast = "$label 완료") }
        }
    }
    var sdCands by remember { mutableStateOf<List<Proto.CamFile>?>(null) }
    var confirmDelete by remember { mutableStateOf(false) }
    var confirmFormat by remember { mutableStateOf(false) }
    var formatText by remember { mutableStateOf("") }
    var people by remember { mutableStateOf(prefs.fPeopleAdas) }
    var snapSec by remember { mutableStateOf(prefs.fPersonSnapSec) }

    LazyColumn(
        Modifier.fillMaxSize().padding(top = pad.calculateTopPadding(), bottom = pad.calculateBottomPadding()),
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 32.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            Panel(null) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Dot(if (ready) c.ok else c.muted)
                    Spacer(Modifier.width(8.dp))
                    Text(if (ready) "대시캠 연결됨 · 기능 사용 가능" else "대시캠에 연결·페어링되면 기능이 동작합니다", color = c.txt, fontSize = 14.sp, modifier = Modifier.weight(1f))
                    if (f.parked) Tag("주차 중", c.accent)
                }
                if (prefs.managed) Hint("스위치·기준값은 웹 관리 UI(관리 → 기능)에서 바꿉니다. 아래 버튼은 여기서 바로 실행됩니다.")
                Button({ exec("지금 보존") { it.preserve("폰") } }, Modifier.fillMaxWidth().heightIn(min = 56.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = c.bad)) { Text("지금 보존 (앞 2분·뒤 1분)", fontSize = 16.sp, fontWeight = FontWeight.SemiBold) }
                f.preserve?.let { Hint(it) }
                Hint("대시캠 설정을 바꾸는 버튼(ADAS·주차·소리·시계·SD)은 차를 세운 뒤 누르세요. 운전 중에는 알림의 '지금 보존'을 쓰세요.")
                f.busy?.let { Row(verticalAlignment = Alignment.CenterVertically) { CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp); Spacer(Modifier.width(8.dp)); Text("$it…", color = c.muted, fontSize = 13.sp) } }
                result?.let { Mono(it) }
            }
        }

        // 2·11 스냅샷 + 사람 감지
        item {
            Panel("① 스냅샷 · 사람 감지", trailing = { Tag(if (f.detector.startsWith("사용 가능")) "감지 모델 준비" else "감지 모델 확인", if (f.detector.startsWith("사용 가능")) c.ok else c.warn) }) {
                Buttons {
                    Act(if (f.snapping != null) "${f.snapping}…" else "지금 찍기", enabled = ready && f.snapping == null, primary = true) {
                        exec("스냅샷") { fe -> fe.snapshot("폰").let { r -> if (r.optBoolean("ok")) "사진 ${r.optJSONArray("images")?.length() ?: 0}장" + (if (r.optInt("originals") > 0) " · 원본(4K) ${r.optInt("originals")}장 서버로 올리는 중" else " · 대시캠 사진 기능이 없어 원본 없음(썸네일)") else r.optString("error") } }
                    }
                }
                f.snap?.let { s ->
                    SnapImage(s.file, Modifier.fillMaxWidth().aspectRatio(16f / 9f))
                    Text("${timeOf(s.ts)} · ${s.source} · ${s.note}" + if (s.persons > 0) " · 사람 ${s.persons}명(${s.score}%)" else " · 사람 없음",
                        color = if (s.persons > 0) c.warn else c.muted, fontSize = 13.sp)
                }
                Hint("감지 모델: ${f.detector}")
                FSwitch(prefs, "충격·주차 클립에서 사람 찾기", { prefs.fPersonClips }, "받은 클립의 장면 4개를 폰에서 분석해 사람이 있으면 서버로 알림") { prefs.fPersonClips = it }
                FSwitch(prefs, "가까이 온 차량·이륜차도 감지", { prefs.fApproachVehicles }, "주차 중 화면 아래쪽에 크게 잡힌 차량만(지나가는 차 제외). 같은 자리에 10분 안 3번 잡힌 사람은 '반복 접근'") { prefs.fApproachVehicles = it }
                Text("주차 중 자동 감시(스냅샷 주기)", color = c.txt, fontSize = 15.sp)
                if (prefs.managed) Kv("주기", if (snapSec == 0L) "끔" else "${snapSec}초", locked = true)
                else Buttons { listOf(0L to "끔", 60L to "1분", 300L to "5분", 900L to "15분").forEach { (v, l) -> FilterChip(snapSec == v, { snapSec = v; prefs.fPersonSnapSec = v }, { Text(l) }) } }
                Hint("상시 전원선(하드와이어)이 있어 주차 중에도 대시캠 Wi-Fi가 켜져 있을 때만 동작합니다. 사람이 있을 때만 알립니다.")
                Text("대시캠 보행자 추돌 경고", color = c.txt, fontSize = 15.sp)
                if (prefs.managed) Kv("설정", when (people) { "on" -> "항상 켬"; "off" -> "항상 끔"; else -> "그대로" }, locked = true)
                else Buttons { listOf("" to "그대로", "on" to "항상 켬", "off" to "항상 끔").forEach { (v, l) -> FilterChip(people == v, { people = v; prefs.fPeopleAdas = v }, { Text(l) }) } }
                FNum(prefs, "사람 판정 확신도", { prefs.fPersonScore }, "%") { prefs.fPersonScore = it.coerceIn(20, 95) }
                if (f.persons.isNotEmpty()) {
                    SectionTitle("최근 사람 감지")
                    f.persons.take(6).forEach { p ->
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            SnapImage(p.file, Modifier.width(120.dp).aspectRatio(16f / 9f))
                            Spacer(Modifier.width(10.dp))
                            Column(Modifier.weight(1f)) {
                                Text((if (p.repeat) "반복 접근 · " else "") + listOfNotNull(if (p.persons > 0) "사람 ${p.persons}" else null, if (p.vehicles > 0) "차량 ${p.vehicles}" else null).joinToString(" · ") + " · ${p.score}%",
                                    color = if (p.repeat) c.bad else c.warn, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                                Text("${timeOf(p.ts)} · ${p.source}", color = c.muted, fontSize = 12.sp)
                                Text(p.note, color = c.muted, fontSize = 12.sp, maxLines = 1)
                            }
                        }
                    }
                }
            }
        }

        // 3 라이브 전환
        item {
            Panel("② 원격 라이브 카메라") {
                Hint("서버 라이브(웹)와 폰 미리보기에 보낼 카메라를 고릅니다(setwifistream).")
                Buttons {
                    Act("전방", enabled = ready) { exec("라이브 전방") { it.live(false) } }
                    Act("후방", enabled = ready) { exec("라이브 후방") { it.live(true) } }
                }
            }
        }

        // 1 충격 즉시 확보
        item {
            Panel("③ 충격 즉시 확보") {
                Kv("받은 클립", "${st.downloaded}개")
                Kv("서버에 올림", "${st.uploaded + st.liteUp}개 (경량본 ${st.liteUp})")
                Kv("대기", "${st.queue + st.liteQueue}개")
                Hint("대시캠의 충격·주차 녹화 개수가 늘면 바로 전·후방을 받아 LTE로 올리고, 서버가 위치와 함께 알립니다.")
            }
        }

        // 2차 1 녹화 건강
        item {
            Panel("녹화 건강 감시", trailing = { if (f.recWarn) Tag("확인 필요", c.bad) }) {
                Kv("상태", f.rec ?: "확인 전")
                FSwitch(prefs, "녹화 멈춤 알림", { prefs.fRecHealth }, "주행 중인데 새 녹화 파일이 3분 넘게 안 생기면 알림. 녹화 공백은 웹 주행 리포트에 표시") { prefs.fRecHealth = it }
                Act("녹화 다시 시작", enabled = ready) { exec("녹화 다시 시작") { it.restartRecording() } }
            }
        }

        // 4 주차 감시
        item {
            Panel("④ 주차 감시 매니저", trailing = { f.parkGuard?.let { Tag("적용됨", c.ok) } }) {
                FSwitch(prefs, "정차 3분이면 주차 감시 켜기", { prefs.fParkGuard }, "주차 충격 감지를 켜고, 아래 값이 있으면 감도·차단 전압도 맞춥니다") { prefs.fParkGuard = it }
                if (!prefs.managed) {
                    var sens by remember { mutableStateOf(prefs.fParkSens) }
                    var volt by remember { mutableStateOf(prefs.fParkVoltage) }
                    Field("주차 충격 감도(대시캠 값, 비우면 그대로)", sens) { sens = it.take(8); prefs.fParkSens = sens.trim() }
                    Field("배터리 차단 전압(대시캠 값, 비우면 그대로)", volt) { volt = it.take(8); prefs.fParkVoltage = volt.trim() }
                } else { Kv("감도", prefs.fParkSens.ifBlank { "그대로" }, locked = true); Kv("차단 전압", prefs.fParkVoltage.ifBlank { "그대로" }, locked = true) }
                f.parkGuard?.let { Mono(it) }
                Act("지금 적용", enabled = ready) { exec("주차 감시 적용") { it.applyParking() } }
                Hint("감도·전압 값의 범위는 A810에서 아직 확인하지 않았습니다. 홈의 대시캠 정보(getparkingattr)에 나오는 값을 기준으로 넣으세요.")
            }
        }

        // 3차 주차 중 P1·P3·P4
        item {
            Panel("주차 중", trailing = { if (f.parked) Tag("주차 중", c.accent) }) {
                FSwitch(prefs, "주차하면 위치 사진 찍기", { prefs.fParkSpot }, "웹 '내 차' 카드에 사진·메모(층·기둥)·길찾기") { prefs.fParkSpot = it }
                FSwitch(prefs, "주차 감시가 꺼져 있으면 알림", { prefs.fParkCheck }, "주차 직후 대시캠 설정을 읽기만 합니다") { prefs.fParkCheck = it }
                FSwitch(prefs, "주차 중 충격 순간 사진", { prefs.fParkImpactSnap }, "충격 녹화가 생기면 바로 사진을 찍어 사람·차량 감지와 함께 알림") { prefs.fParkImpactSnap = it }
                Kv("주차 감시 상태", f.parkCheck ?: "주차하면 확인")
                Hint("주차 타이머·주차 중 사건 요약은 서버가 처리합니다(웹 '내 차' 카드).")
            }
        }

        // 3차 모션 감지 M1~M5
        item {
            Panel("모션 감지", trailing = { if (prefs.fMotion) Tag("켜짐", c.ok) }) {
                FSwitch(prefs, "주차 중 화면 변화 감지", { prefs.fMotion }, "바뀐 곳이 있을 때만 사람·차량 인식(배터리 절약). 상시 전원선이 있어야 동작") { prefs.fMotion = it }
                Kv("최근 확인", f.motion ?: "주차 중에 확인")
                var roi by remember { mutableStateOf(prefs.fMotionRoi) }
                var sec by remember { mutableStateOf(prefs.fMotionSec) }
                Text("감시 영역", color = c.txt, fontSize = 15.sp)
                if (prefs.managed) Kv("영역", FeatLogic.roiName(roi), locked = true)
                else Buttons { listOf("bottom", "all", "center", "left", "right").forEach { r -> FilterChip(roi == r, { roi = r; prefs.fMotionRoi = r }, { Text(FeatLogic.roiName(r)) }) } }
                Text("확인 주기", color = c.txt, fontSize = 15.sp)
                if (prefs.managed) Kv("주기", "${sec}초", locked = true)
                else Buttons { listOf(30L to "30초", 60L to "1분", 120L to "2분", 300L to "5분").forEach { (v, l) -> FilterChip(sec == v, { sec = v; prefs.fMotionSec = v }, { Text(l) }) } }
                FNum(prefs, "모션 기준(바뀐 칸)", { prefs.fMotionPct }, "%") { prefs.fMotionPct = it.coerceIn(1, 50) }
                FNum(prefs, "배회 기준", { prefs.fLoiterSec }, "초") { prefs.fLoiterSec = it.coerceIn(20, 600) }
                FSwitch(prefs, "모션 앞뒤 영상 확보", { prefs.fMotionClips }, "확인된 모션 앞뒤 1분 녹화를 받아 증거 패키지로") { prefs.fMotionClips = it }
                Hint("조명 변화(구름·가로등·전조등)는 화면 전체 밝기를 맞춘 뒤 비교해 무시합니다. 두 번 연속 변화이거나 사람·차량이 잡혀야 알립니다. 2분 안의 녹화 썸네일을 먼저 쓰고, 없을 때만 대시캠 사진을 찍습니다.")
            }
        }

        // 4차 1·10 버튼·위젯
        item {
            Panel("운전 중 버튼 · 위젯") {
                FSwitch(prefs, "블루투스 리모컨·미디어 버튼", { prefs.fMediaKeys }, "두 번 = 지금 보존, 세 번(또는 미디어 버튼 길게) = 스냅샷. 켜 두면 음악이 재생되지 않을 때 폰 볼륨 버튼도 대시픽 버튼으로 쓰입니다") { prefs.fMediaKeys = it }
                Hint("홈 화면을 길게 눌러 위젯 → '대시픽'을 추가하면 상태와 '지금 보존' 버튼이 홈 화면에 생깁니다. 테슬라 화면에서는 차량 브라우저로 웹의 /car 주소를 여세요.")
            }
        }

        // 4차 2·3 전송
        item {
            Panel("LTE 경량본 · 집 백업") {
                FSwitch(prefs, "충격·주차·보존 클립은 720p 경량본 먼저", { prefs.fLiteUpload }, "약 1/17 크기로 먼저 올리고 원본은 이어서") { prefs.fLiteUpload = it }
                f.lite?.let { Kv("경량본", it) }
                FSwitch(prefs, "집 도착 일괄 백업", { prefs.fHomeBackup }, "집 지오펜스 안·주차·충전 중이면 그날 주행 클립을 모두 받아 올림(LTE 한도 무시)") { prefs.fHomeBackup = it }
                Kv("집 구역", if (FeatLogic.parseZones(prefs.fHomeZones).isEmpty()) "없음(웹 지오펜스에 '집')" else "${FeatLogic.parseZones(prefs.fHomeZones).size}곳")
                f.home?.let { Kv("집 백업", it) }
                Act("지금 백업", enabled = ready) { exec("집 백업") { it.homeBackup("직접") } }
            }
        }

        // 4차 4 안전 확인
        item {
            Panel("사고 후 안전 확인", trailing = { if (prefs.fSos) Tag("켜짐", c.ok) }) {
                FSwitch(prefs, "큰 충격 뒤 멈춰 있으면 확인", { prefs.fSos }, "60초 안에 '괜찮아요'를 누르지 않으면 웹에 등록한 비상 연락처에 위치·영상 링크") { prefs.fSos = it }
                FNum(prefs, "충격 직전 속도", { prefs.fSosMinKmh }, "km/h 이상") { prefs.fSosMinKmh = it.coerceIn(10, 120) }
                FNum(prefs, "충격 뒤 정지", { prefs.fSosStopSec }, "초") { prefs.fSosStopSec = it.coerceIn(60, 900) }
                f.sos?.let { Kv("상태", it) }
                Act("시험하기") { exec("안전 확인 시험") { it.sosTest() } }
                Hint("비상 연락처(ntfy 주제)는 웹 관리 → 기능에서 정하고, 받는 사람이 직접 구독해야 합니다. 119 자동 신고는 하지 않습니다.")
            }
        }

        // 4차 6 장소 프로필 · 타임랩스
        item {
            Panel("장소 프로필 · 타임랩스") {
                Kv("장소 프로필", f.profile ?: if (prefs.fProfileOn.isNotEmpty()) prefs.fProfileOn else "적용 중 아님")
                Hint("지오펜스마다 주차 감도·음량·단속 안내·모션 감지를 다르게(웹 관리 → 지오펜스 → 프로필). 그 장소에 주차하면 적용, 출발하면 되돌립니다.")
                FSwitch(prefs, "집 백업 때 그날 타임랩스 자동", { prefs.fTimelapseAuto }) { prefs.fTimelapseAuto = it }
                FNum(prefs, "타임랩스 간격", { prefs.fTlEverySec }, "초마다 한 장") { prefs.fTlEverySec = it.coerceIn(2, 60) }
                f.tl?.let { Kv("타임랩스", it) }
                Act("오늘 타임랩스 만들기") { exec("타임랩스") { it.timelapse(java.time.LocalDate.now().toString()) } }
            }
        }

        // 2차 8 배터리 보호
        item {
            Panel("차 배터리 보호", trailing = { if (f.voltWarn) Tag("전압 낮음", c.warn) }) {
                Kv("대시캠 전원 전압", f.volt ?: "대시캠이 알려 주지 않음")
                FNum(prefs, "주차 녹화 최대(0=끔)", { prefs.fParkMaxHours }, "시간") { prefs.fParkMaxHours = it.coerceIn(0, 168) }
                if (prefs.managed) Kv("저전압 기준", prefs.fLowVolt.ifBlank { "끔" }, locked = true)
                else {
                    var lv by remember { mutableStateOf(prefs.fLowVolt) }
                    Field("저전압 기준(V, 비우면 끔)", lv) { v -> lv = v.filter { ch -> ch.isDigit() || ch == '.' }.take(5); prefs.fLowVolt = lv }
                }
                Hint("기준 아래로 10분이면 경고, 30분 더 이어지면 주차 녹화를 끝냅니다(stopparkingrec).")
            }
        }

        // 5 ADAS 프로필
        item {
            Panel("⑤ ADAS 상황별 프로필", trailing = { f.adasProfile?.let { Tag(it.substringBefore(" ·"), c.accent) } }) {
                FSwitch(prefs, "속도로 자동 전환", { prefs.fAdasAuto }, "고속(기준 이상 1분) → 차선 이탈·추돌 / 시내(기준 미만 2분) → 앞차 출발·보행자·이륜차") { prefs.fAdasAuto = it }
                FNum(prefs, "고속도로 기준", { prefs.fAdasHighKmh }, "km/h") { prefs.fAdasHighKmh = it }
                FNum(prefs, "시내 기준", { prefs.fAdasCityKmh }, "km/h") { prefs.fAdasCityKmh = it }
                f.adasProfile?.let { Mono(it) }
                Buttons {
                    Act("고속도로", enabled = ready) { exec("ADAS 고속도로") { it.applyProfile("highway") } }
                    Act("시내", enabled = ready) { exec("ADAS 시내") { it.applyProfile("city") } }
                    Act("원래대로", enabled = ready && prefs.fAdasOrig.isNotEmpty()) { exec("ADAS 원래대로") { it.restoreAdas() } }
                }
                Hint("처음 바꿀 때 대시캠의 원래 값을 저장해 두었다가 '원래대로'나 자동 전환을 끄면 되돌립니다.")
            }
        }

        // 6 시계
        item {
            Panel("⑥ 대시캠 시계 맞춤") {
                FSwitch(prefs, "연결될 때·6시간마다 자동", { prefs.fAutoTime }, "5초 넘게 어긋나면 폰 시각으로 맞춥니다(공식 앱과 같은 setsystime)") { prefs.fAutoTime = it }
                Kv("상태", f.clock ?: "아직 확인 전")
                Act("지금 맞추기", enabled = ready) { exec("시계") { it.syncClock(manual = true) } }
            }
        }

        // 2차 7 단속 카메라 안내
        item {
            Panel("단속 카메라 안내", trailing = { f.edogVer?.let { Tag("DB $it", c.muted) } }) {
                if (f.edog.isEmpty()) Hint("대시캠이 단속 안내 설정을 알려 주지 않았습니다(연결 후 잠시 기다리세요).")
                listOf("edog_on" to "단속 안내", "edog_photo_enable" to "카메라 위치 안내", "edog_ratelimit_enable" to "제한 속도 안내", "edog_roadconditions_enable" to "도로 상황 안내").forEach { (k, l) ->
                    f.edog[k]?.let { v -> Toggle(l, v == "1") { on -> exec(l) { fe -> fe.setEdog(k, on) } } }
                }
            }
        }

        // 2차 4 설정 백업 · 9 대시캠 GPS
        item {
            Panel("대시캠 설정 백업 · GPS 보완") {
                Kv("설정 백업", f.cfgBackup ?: "연결되면 자동")
                FSwitch(prefs, "설정 변경 감지 알림", { prefs.fCfgWatch }, "대시픽이 바꾸지 않은 변경(초기화·공식 앱 조작)을 알림. 복원은 웹 관리 → 대시캠 설정 이력") { prefs.fCfgWatch = it }
                Act("지금 백업", enabled = ready) { exec("설정 백업") { it.cfgBackup("manual") } }
                Kv("대시캠 GPS", f.camGps ?: "확인 전")
                FSwitch(prefs, "대시캠 GPS 기록으로 궤적 보완", { prefs.fCamGps }, "폰 GPS가 없던 구간을 대시캠 기록으로 채웁니다(10분마다)") { prefs.fCamGps = it }
            }
        }

        // 7 SD
        item {
            Panel("⑦ SD 카드 관리") {
                Kv("사용량", f.sd ?: "확인 전")
                Buttons {
                    Act("백업된 충격·주차 클립 찾기", enabled = ready) {
                        scope.launch {
                            val fe = RelayService.instance?.features ?: return@launch
                            Bus.set { it.copy(feat = it.feat.copy(busy = "대시캠 앨범 확인")) }
                            sdCands = withContext(Dispatchers.IO) { runCatching { fe.sdCleanCandidates() }.getOrDefault(emptyList()) }
                            Bus.set { it.copy(feat = it.feat.copy(busy = null)) }
                        }
                    }
                    sdCands?.let { l -> Act("${l.size}개 대시캠에서 지우기", enabled = ready && l.isNotEmpty()) { confirmDelete = true } }
                }
                sdCands?.let { Hint(if (it.isEmpty()) "서버에 올라간 충격·주차 클립 중 대시캠에 남은 것이 없습니다." else "서버에 올라간 것만 지웁니다. 폰과 서버의 사본은 그대로입니다.") }
                OutlinedButton({ confirmFormat = true }, enabled = ready, colors = ButtonDefaults.outlinedButtonColors(contentColor = c.bad),
                    modifier = Modifier.heightIn(min = 48.dp)) { Text("SD 카드 포맷") }
            }
        }

        // 8 TPMS
        item {
            Panel("⑧ 타이어 공기압(TPMS)", trailing = { f.tpmsWarn?.let { Tag("이상", c.bad) } }) {
                if (f.tpms.isEmpty()) Hint("대시캠에 연결된 TPMS 센서가 없습니다(센서를 등록하면 자동으로 표시·경보).")
                else f.tpms.forEach { t -> Kv(t.pos.uppercase(), listOfNotNull(t.press?.let { "${it.toInt()} kPa" }, t.temp?.let { "${it.toInt()}℃" }).joinToString(" · ").ifEmpty { "-" }) }
                f.tpmsWarn?.let { Text(it, color = c.bad, fontSize = 14.sp) }
                FNum(prefs, "낮음 경보", { prefs.fTpmsLow }, "kPa") { prefs.fTpmsLow = it }
                FNum(prefs, "높음 경보", { prefs.fTpmsHigh }, "kPa") { prefs.fTpmsHigh = it }
                FNum(prefs, "온도 경보", { prefs.fTpmsTemp }, "℃") { prefs.fTpmsTemp = it }
            }
        }

        // 9 조용한 모드
        item {
            Panel("⑨ 조용한 모드", trailing = { if (f.quiet) Tag("음소거 중", c.accent) }) {
                FSwitch(prefs, "정차 중 자동 음소거", { prefs.fQuiet }, "시간대 안이거나 지오펜스(웹 관리 → 지오펜스) 안에서 1분 넘게 서 있으면. 출발하면 바로 복구") { prefs.fQuiet = it }
                FNum(prefs, "시작", { prefs.fQuietStart }, "시") { prefs.fQuietStart = it.coerceIn(0, 23) }
                FNum(prefs, "끝", { prefs.fQuietEnd }, "시") { prefs.fQuietEnd = it.coerceIn(0, 23) }
                Kv("지오펜스", "${FeatLogic.parseZones(prefs.fQuietZones).size}곳")
                Buttons {
                    Act("지금 음소거", enabled = ready) { exec("음소거") { fe -> fe.onRemote("quiet", org.json.JSONObject().put("on", true))?.optString("result") ?: "" } }
                    Act("소리 켜기", enabled = ready) { exec("소리 켜기") { fe -> fe.onRemote("quiet", org.json.JSONObject().put("on", false))?.optString("result") ?: "" } }
                }
            }
        }

        // 5차 2 데이터 예산
        item {
            Panel("LTE 데이터 · 월 예산") {
                Kv("이번 달", f.data ?: "-")
                Hint("앱이 LTE로 쓴 양(업로드·라이브)입니다. 웹 관리 → 폰 동작에서 월 예산을 정하면 80%부터 일반·후방 업로드를 멈추고, 100%를 넘으면 충격·주차도 경량본만 올립니다(원본은 다음 달 1일에 이어서).")
            }
        }

        // 5차 1 명령 검증표
        item {
            Panel("대시캠 명령 검증표") {
                Hint("대시캠 설정을 바꾸면 같은 값을 다시 읽어 실제로 바뀌었는지 확인합니다. 자동 기능(조용한 모드·ADAS·장소 프로필·주차 감시)의 명령이 ${FeatLogic.BLOCK_STREAK}번 연속 적용되지 않으면 그 명령은 자동으로 보내지 않습니다. '지금 검증'은 지금 값을 같은 값으로 다시 써 보므로 설정이 바뀌지 않습니다(정차 중).")
                f.verify?.let { Kv("요약", it) }
                val recs = remember(f.verify) { svc?.features?.verifyRecords() ?: emptyList() }
                for (r in recs.take(30)) {
                    val (label, col) = when (r.verdict) {
                        FeatLogic.Verdict.VERIFIED -> "확인" to c.ok
                        FeatLogic.Verdict.UNCONFIRMED -> "확인 불가" to c.muted
                        FeatLogic.Verdict.MISMATCH -> "적용 안 됨" to c.bad
                        FeatLogic.Verdict.REJECTED -> "거절" to c.bad
                    }
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("${r.cgi.removeSuffix(".cgi")} · ${r.key}", color = c.txt, fontSize = 13.sp, modifier = Modifier.weight(1f))
                        if (r.blocked) Tag("자동 중지", c.bad)
                        Spacer(Modifier.width(6.dp))
                        Tag(label, col)
                    }
                }
                if (recs.isEmpty()) Hint("아직 기록이 없습니다. '지금 검증'을 눌러 보세요.")
                Buttons {
                    Act("지금 검증", enabled = ready, primary = true) { exec("명령 검증") { it.verifyAll() } }
                    if (recs.any { it.blocked }) Act("자동 중지 모두 풀기") { exec("다시 허용") { it.unblock("") } }
                }
            }
        }

        // 10 주행 리포트
        item {
            Panel("⑩ 주행 리포트 · 운전 점수 · 증거 패키지") {
                Hint("주행이 끝나면 서버가 경로·거리·운전 점수(급가속·급감속·급회전·과속)·녹화 공백·충격·감지를 주행별로 보여 줍니다. 충격과 '지금 보존'은 앞뒤 영상을 묶은 증거 패키지가 되고, 웹에서 기한 있는 공유 링크를 만들 수 있습니다.")
                Act("웹에서 열기") { runCatching { ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(prefs.serverUrl.trimEnd('/') + "/#trips"))) } }
            }
        }
    }

    if (confirmDelete) {
        val n = sdCands?.size ?: 0
        AlertDialog(onDismissRequest = { confirmDelete = false },
            title = { Text("대시캠에서 ${n}개 지우기") },
            text = { Text("서버에 이미 올라간 충격·주차 클립 ${n}개를 대시캠 SD 카드에서 지웁니다. 대시캠의 원본은 되돌릴 수 없습니다(폰·서버 사본은 남음).") },
            confirmButton = { TextButton({ confirmDelete = false; val l = sdCands ?: emptyList(); sdCands = null; exec("SD 정리") { it.sdDelete(l) } }) { Text("지우기", color = c.bad) } },
            dismissButton = { TextButton({ confirmDelete = false }) { Text("취소") } })
    }
    if (confirmFormat) {
        AlertDialog(onDismissRequest = { confirmFormat = false; formatText = "" },
            title = { Text("SD 카드 포맷") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("대시캠 SD 카드의 모든 녹화가 지워지고 되돌릴 수 없습니다. 계속하려면 아래에 '포맷'을 입력하세요.")
                    OutlinedTextField(formatText, { formatText = it }, singleLine = true, modifier = Modifier.fillMaxWidth())
                }
            },
            confirmButton = { TextButton({ confirmFormat = false; formatText = ""; exec("SD 포맷") { it.sdFormat() } }, enabled = formatText.trim() == "포맷") { Text("포맷", color = c.bad) } },
            dismissButton = { TextButton({ confirmFormat = false; formatText = "" }) { Text("취소") } })
    }
}
