package app.withpic.dashpic

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject

/**
 * 블루투스로 70mai에 붙으면 대시캠 Wi-Fi도 켠다.
 *
 * 언제 붙나:
 *  - 폰이 대시캠과 블루투스로 연결됐다는 시스템 알림(ACL_CONNECTED) — 이름이 70mai/A810… 이거나 전에 찾은 주소
 *  - 대시캠 Wi-Fi가 안 보일 때 15초마다: 전에 찾은 주소·페어링된 기기로 바로, 없으면 8초 BLE 검색
 * 붙으면: GATT 서비스를 훑어 기록(진단·학습용) → 켜는 명령(서버가 내려준 steps)을 순서대로 보냄
 *  → 바로 Wi-Fi 검색을 다시 시작(Links.kick). 명령을 아직 모르면 연결만 유지(연결만으로 켜지는 모델 대비).
 * 대시캠 Wi-Fi에 붙거나 60초가 지나면 블루투스 연결을 끊는다(공식 앱이 다시 붙을 수 있게).
 */
@SuppressLint("MissingPermission")
class BleWake(
    private val ctx: Context,
    private val prefs: Prefs,
    private val camUp: () -> Boolean,
    private val onWoke: (String) -> Unit,
    private val report: (JSONObject) -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())
    private val bt = ctx.getSystemService(BluetoothManager::class.java)?.adapter
    @Volatile private var running = false
    private var gatt: BluetoothGatt? = null
    private var steps: List<BleLogic.Step> = emptyList()
    private var stepIx = 0
    private var scanning = false
    private var lastScan = 0L
    private var lastTry = 0L
    private var fails = 0
    private var connectedAt = 0L
    private var status = "대기"
    private val notes = ArrayDeque<String>()
    private var gattMap: List<String> = emptyList()

    private val tickTask = Runnable { tick() }
    private val giveUp = Runnable { if (gatt != null && connectedAt == 0L) { log("블루투스 연결 시간 초과"); fails++; close() } }
    private val holdTask = Runnable { hold() }

    private val rx = object : BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) {
            if (!running) return
            when (i.action) {
                BluetoothDevice.ACTION_ACL_CONNECTED -> {
                    val d = devOf(i) ?: return
                    val name = runCatching { d.name }.getOrNull()
                    if (BleLogic.isCam(name, d.address, prefs.bleAddr, prefs.bleName)) {
                        log("블루투스로 대시캠 연결됨(${name ?: d.address}) → Wi-Fi 켜기")
                        if (!camUp()) wake(d, force = true) else set("대시캠 Wi-Fi 이미 연결")
                    }
                }
                BluetoothAdapter.ACTION_STATE_CHANGED -> main.post { tick() }
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun devOf(i: Intent): BluetoothDevice? =
        if (Build.VERSION.SDK_INT >= 33) i.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE, BluetoothDevice::class.java) else i.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE)

    fun start() {
        if (running) return
        running = true
        val f = IntentFilter().apply { addAction(BluetoothDevice.ACTION_ACL_CONNECTED); addAction(BluetoothAdapter.ACTION_STATE_CHANGED) }
        runCatching { if (Build.VERSION.SDK_INT >= 33) ctx.registerReceiver(rx, f, Context.RECEIVER_EXPORTED) else ctx.registerReceiver(rx, f) }
        main.postDelayed(tickTask, 3_000)
    }

    fun stop() {
        running = false
        main.removeCallbacksAndMessages(null)
        runCatching { ctx.unregisterReceiver(rx) }
        stopScan(); close()
    }

    /** 대시캠 Wi-Fi가 붙었을 때(Links.onChange) */
    fun camLinked() { if (gatt != null) main.postDelayed({ if (camUp()) { log("대시캠 Wi-Fi 연결 → 블루투스 끊음"); close(); fails = 0; set("Wi-Fi 켜짐 확인") } }, 3_000) }

    fun hasPerms(): Boolean = if (Build.VERSION.SDK_INT >= 31)
        listOf(Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT).all { ctx.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }
    else ctx.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED

    private fun tick() {
        main.removeCallbacks(tickTask)
        if (!running) return
        main.postDelayed(tickTask, 15_000)
        when {
            !prefs.bleWake -> return set("꺼짐(관리 설정)")
            !hasPerms() -> return set("근처 기기(블루투스) 권한 필요")
            bt == null -> return set("이 폰은 블루투스 없음")
            !bt.isEnabled -> return set("폰 블루투스가 꺼져 있음")
            camUp() -> { if (gatt == null) set("대시캠 Wi-Fi 연결됨"); return }
            gatt != null || scanning -> return
        }
        val now = SystemClock.elapsedRealtime()
        if (now - lastTry < BleLogic.cooldownMs(fails)) return
        // 1) 전에 찾은 주소 / 페어링 목록에 있는 대시캠 → 검색 없이 바로
        val known = prefs.bleAddr.takeIf { BluetoothAdapter.checkBluetoothAddress(it) }?.let { runCatching { bt!!.getRemoteDevice(it) }.getOrNull() }
            ?: runCatching { bt!!.bondedDevices }.getOrNull()?.firstOrNull { BleLogic.isCam(runCatching { it.name }.getOrNull(), it.address, "", prefs.bleName) }
        if (known != null) { wake(known); return }
        // 2) BLE 검색(시스템 제한: 30초에 5번 → 30초에 한 번만)
        if (now - lastScan >= 30_000) scan()
    }

    private val scanCb = object : ScanCallback() {
        override fun onScanResult(type: Int, r: ScanResult) {
            val d = r.device
            val name = r.scanRecord?.deviceName ?: runCatching { d.name }.getOrNull()
            if (!BleLogic.isCam(name, d.address, prefs.bleAddr, prefs.bleName)) return
            main.post {
                if (!scanning) return@post
                stopScan()
                if (prefs.bleAddr != d.address) { prefs.bleAddr = d.address; log("블루투스로 대시캠 찾음: ${name ?: "?"} ${d.address} (${r.rssi} dBm)") }
                wake(d)
            }
        }
        override fun onScanFailed(code: Int) { main.post { scanning = false; set("블루투스 검색 실패($code)") } }
    }

    private fun scan() {
        val sc = bt?.bluetoothLeScanner ?: return
        lastScan = SystemClock.elapsedRealtime()
        scanning = true
        set("블루투스로 대시캠 찾는 중")
        val st = ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build()
        runCatching { sc.startScan(null, st, scanCb) }.onFailure { scanning = false; set("블루투스 검색 못 함: ${it.message}"); return }
        main.postDelayed({ if (scanning) { stopScan(); set("블루투스 대시캠 안 보임(대시캠 전원·거리 확인)") } }, 8_000)
    }

    private fun stopScan() {
        if (!scanning) return
        scanning = false
        runCatching { bt?.bluetoothLeScanner?.stopScan(scanCb) }
    }

    /** 대시캠에 GATT로 붙어 켜는 명령을 보낸다 */
    private fun wake(d: BluetoothDevice, force: Boolean = false) = main.post {
        if (!running || !prefs.bleWake || gatt != null) return@post
        val now = SystemClock.elapsedRealtime()
        if (!force && now - lastTry < BleLogic.cooldownMs(fails)) return@post
        lastTry = now; connectedAt = 0
        steps = BleLogic.parseOrNull(prefs.bleWakeSteps).orEmpty()
        set("블루투스 연결 중 ${d.address}")
        gatt = runCatching { d.connectGatt(ctx, false, cb, BluetoothDevice.TRANSPORT_LE) }.onFailure { log("블루투스 연결 못 함: ${it.message}") }.getOrNull()
        if (gatt == null) { fails++; return@post }
        main.postDelayed(giveUp, 25_000)
    }

    private val cb = object : BluetoothGattCallback() {
        override fun onConnectionStateChange(g: BluetoothGatt, status: Int, state: Int) = main.post {
            if (g !== gatt) { runCatching { g.close() }; return@post }
            if (state == BluetoothProfile.STATE_CONNECTED) {
                connectedAt = SystemClock.elapsedRealtime(); main.removeCallbacks(giveUp)
                if (prefs.bleAddr != g.device.address) prefs.bleAddr = g.device.address
                set("블루투스 연결됨 → 서비스 확인")
                if (!g.discoverServices()) { log("GATT 서비스 확인 실패"); fails++; close() }
            } else {
                if (connectedAt == 0L) {   // 차에서 떨어져 있으면 5분마다 실패하는 게 정상 → 처음 한 번만 기록
                    if (fails == 0) log("블루투스 연결 실패(상태 $status) — 대시캠이 가까워질 때까지 조용히 다시 시도")
                    fails++
                }
                close()
            }
        }.let {}

        override fun onServicesDiscovered(g: BluetoothGatt, st: Int) = main.post {
            if (g !== gatt) return@post
            gattMap = g.services.flatMap { s -> s.characteristics.map { c -> "${s.uuid}/${c.uuid}#${c.instanceId}(${props(c.properties)})" } }.take(80)
            prefs.bleGatt = gattMap.joinToString("\n")
            if (steps.isEmpty()) {
                set("켜는 명령 미학습 — 연결만 유지하며 Wi-Fi 기다림")
                log("블루투스 GATT ${gattMap.size}개 특성 기록(켜는 명령은 관리 화면에서 학습)")
                woke("connect")
            } else { stepIx = 0; set("켜는 명령 보내는 중(${steps.size}단계)"); next() }
            pushReport()
        }.let {}

        override fun onCharacteristicWrite(g: BluetoothGatt, c: BluetoothGattCharacteristic, st: Int) = main.post { stepDone(g, st, "쓰기 ${c.uuid}") }.let {}
        override fun onDescriptorWrite(g: BluetoothGatt, d: BluetoothGattDescriptor, st: Int) = main.post { stepDone(g, st, "알림 켜기 ${d.characteristic.uuid}") }.let {}
        @Deprecated("API 33 미만") override fun onCharacteristicRead(g: BluetoothGatt, c: BluetoothGattCharacteristic, st: Int) {
            @Suppress("DEPRECATION") val v = c.value ?: ByteArray(0)
            main.post { note("읽음 ${c.uuid} ${BleLogic.toHex(v)}"); stepDone(g, st, "읽기 ${c.uuid}") }
        }
        override fun onCharacteristicRead(g: BluetoothGatt, c: BluetoothGattCharacteristic, v: ByteArray, st: Int) =
            main.post { note("읽음 ${c.uuid} ${BleLogic.toHex(v)}"); stepDone(g, st, "읽기 ${c.uuid}") }.let {}
        @Deprecated("API 33 미만") override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic) {
            @Suppress("DEPRECATION") val v = c.value ?: ByteArray(0)
            main.post { note("알림 ${c.uuid} ${BleLogic.toHex(v)}") }
        }
        override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic, v: ByteArray) = main.post { note("알림 ${c.uuid} ${BleLogic.toHex(v)}") }.let {}
    }

    private fun props(p: Int) = buildString {
        if (p and BluetoothGattCharacteristic.PROPERTY_READ != 0) append('r')
        if (p and BluetoothGattCharacteristic.PROPERTY_WRITE != 0) append('w')
        if (p and BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE != 0) append('c')
        if (p and BluetoothGattCharacteristic.PROPERTY_NOTIFY != 0) append('n')
        if (p and BluetoothGattCharacteristic.PROPERTY_INDICATE != 0) append('i')
    }

    private fun find(g: BluetoothGatt, s: BleLogic.Step): BluetoothGattCharacteristic? {
        val svcs = g.services.filter { s.svc == null || it.uuid == s.svc }
        return svcs.flatMap { it.characteristics }.firstOrNull { c -> if (s.handle != null) c.instanceId == s.handle else c.uuid == s.chr }
    }

    private fun stepDone(g: BluetoothGatt, st: Int, what: String) {
        if (g !== gatt) return
        if (st != BluetoothGatt.GATT_SUCCESS) log("$what 실패(상태 $st) — 다음 단계 계속")
        stepIx++; next()
    }

    @Suppress("DEPRECATION")
    private fun next() {
        val g = gatt ?: return
        if (stepIx >= steps.size) { log("켜는 명령 ${steps.size}단계 보냄 → Wi-Fi 검색"); woke("steps"); return }
        val s = steps[stepIx]
        if (s.op == 'd') { main.postDelayed({ if (gatt === g) { stepIx++; next() } }, s.ms); return }
        val c = find(g, s) ?: run { log("특성 ${s.target()} 없음 — 건너뜀"); stepIx++; return next() }
        val ok = when (s.op) {
            'r' -> g.readCharacteristic(c)
            'n' -> {
                g.setCharacteristicNotification(c, true)
                val d = c.getDescriptor(BleLogic.CCCD)
                val v = if (c.properties and BluetoothGattCharacteristic.PROPERTY_INDICATE != 0 && c.properties and BluetoothGattCharacteristic.PROPERTY_NOTIFY == 0)
                    BluetoothGattDescriptor.ENABLE_INDICATION_VALUE else BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                if (d == null) { stepIx++; return next() }
                if (Build.VERSION.SDK_INT >= 33) g.writeDescriptor(d, v) == BluetoothGatt.GATT_SUCCESS else { d.value = v; g.writeDescriptor(d) }
            }
            else -> {
                val type = if (s.op == 'c') BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE else BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
                if (Build.VERSION.SDK_INT >= 33) g.writeCharacteristic(c, s.value, type) == BluetoothGatt.GATT_SUCCESS
                else { c.writeType = type; c.value = s.value; g.writeCharacteristic(c) }
            }
        }
        if (!ok) { log("${s.op}:${s.target()} 보내기 실패 — 건너뜀"); stepIx++; main.postDelayed({ next() }, 200) }
        // 응답 없는 쓰기는 일부 기기에서 콜백이 늦거나 없다 → 1.5초 안에 콜백이 없으면 다음으로
        else if (s.op == 'c') { val ix = stepIx; main.postDelayed({ if (gatt === g && stepIx == ix) { stepIx++; next() } }, 1_500) }
    }

    private fun woke(how: String) {
        pushReport()
        runCatching { onWoke(how) }
        main.removeCallbacks(holdTask); main.postDelayed(holdTask, 60_000)
    }

    /** 60초 안에 Wi-Fi가 안 붙으면 블루투스를 끊고 다음 시도까지 기다림 */
    private fun hold() {
        if (gatt == null) return
        if (camUp()) { close(); fails = 0; set("Wi-Fi 켜짐 확인") }
        else { log("블루투스로 깨웠지만 60초 안에 대시캠 Wi-Fi가 안 보임"); fails++; close(); set("Wi-Fi 안 켜짐 — 켜는 명령 학습 필요할 수 있음") }
        pushReport()
    }

    private fun close() {
        main.removeCallbacks(giveUp); main.removeCallbacks(holdTask)
        val g = gatt; gatt = null; connectedAt = 0
        g?.let { runCatching { it.disconnect() }; runCatching { it.close() } }
    }

    private fun note(s: String) { notes.addLast(s); while (notes.size > 20) notes.removeFirst(); Bus.log("블루투스 $s") }
    private fun log(s: String) = Bus.log(s)
    private fun set(s: String) {
        if (s == status) return
        status = s
        Bus.set { it.copy(ble = s) }
        pushReport()
    }

    private fun pushReport() = runCatching {
        report(JSONObject().put("t", "ble").put("status", status).put("addr", prefs.bleAddr).put("learned", steps.isNotEmpty() || prefs.bleWakeSteps.isNotBlank())
            .put("gatt", JSONArray(gattMap.ifEmpty { prefs.bleGatt.lines().filter { it.isNotBlank() } })).put("notes", JSONArray(notes.toList())).put("perm", hasPerms())
            .put("ts", System.currentTimeMillis() / 1000))
    }
}
