'use strict';
// 모든 운영 설정은 DB(kv 'settings')에 둔다. 관리자 UI에서 바꾸면 즉시 반영(재시작 불필요).
// 환경변수는 처음 한 번 기본값을 채우는 용도로만 읽는다(이전 .env 방식에서 옮겨 오기).
const crypto = require('crypto');

const DEFAULTS = {
  publicUrl: 'https://dashpic.withpic.app',
  // 알림
  ntfyUrl: '', ntfyToken: '', webhookUrl: '', quietFrom: '', quietTo: '',
  watchNtfyUrl: '', watchNtfyToken: '', watchAfterMin: 10,   // 5차 3 서버 장애 감시(폰이 직접 알림, 비우면 위 ntfy 사용)
  alertCamPower: false, phoneOfflineAlertS: 180, batteryAlertPct: 15,
  // 보존
  retainDaysNormal: 7, retainDaysEvent: 180, retainDaysGps: 730, maxClipsGb: 0,
  // 라이브(MediaMTX가 폰 터널로 당길 대시캠 RTSP 경로)
  livePath: '/livestream/12', livePath2: '/livestream/13',
  liveAutoFromPhone: true,   // 폰 진단이 영상 있는 경로를 찾으면 기본 경로에 자동 적용
  // 서버 상시 녹화: 폰이 대시캠에 붙어 있는 동안 라이브를 서버가 직접 녹화(폰은 녹화 파일을 올리지 않음)
  liveRec: true, liveRecSide: 'front', liveRecOtherLite: true, liveRecDays: 14, liveRecMaxGb: 200,
  // 인식(서버의 vision 컨테이너): 번호판·차·사람
  vision: true, visionFps: 2, visionObjects: true, visionPlates: true, plateMinConf: 30, plateOsdBand: 15, plateAutoReread: true, plateRereadBelow: 70, plateRereadDaily: 40, gapFill: true, gapFillDaily: 30, selfCheck: true, maintAlert: true, monthlyAlert: true, loginAlert: true, auditDays: 365, adminIpAllow: '', sessIdleMin: 0, chatHookUrl: '', chatHookKind: 'slack', chatHookLevel: 'warn', chatHookSecret: '', plateDays: 90, followAlert: true, recGapAlert: true, liveRecFetch: 'impact', liveRecKeepImpactS: 120, rearRotate180: true,
  // 장면 분석(헤이홈 방식): 1초 사진 움직임 → 주차 중 이벤트 → 사물 확정 → (선택) AI 판독 → 알림·하루 요약
  sceneEnabled: true, motionSens: 1.5, motionMinSec: 2, motionEndSec: 5, motionMaxSec: 300, sceneAlert: true, sceneAlertTargets: 'person,moto,bike',
  sceneMask: '[]', driveCaptionMin: 5,
  camHealthAlert: true, camDarkLevel: 12, camBlurLevel: 40, privacyZones: '', liveMonthGb: 0, restAlertMin: 120, weeklyAlert: true, diskMinFreeGb: 10, pipelineAlert: true,
  aiDescribe: false, aiBaseUrl: '', aiModel: '', aiApiKey: '', aiTimeoutSec: 40, dailySummary: true,
  frameGrab: true, frameQuality: 3, frameDays: 7, frameMaxGb: 200, tailgateKmh: 40, tailgateRatio: 30, pedestrianRatio: 40,
  // 폰 앱에 내려보내는 동작 설정
  phone: {
    uploadPolicy: 'events',      // events | all | none
    dailyCapMb: 2000,
    monthBudgetMb: 0,            // 5차 2 월 LTE 예산(MB, 0=없음): 80% 일반·후방 멈춤, 100% 경량본만
    uploadRearOnNormal: false,
    downloadNormal: false,
    syncLatest: true,        // 대시캠에 붙으면 최신 주행부터 계속 받아 서버로(일반 주행은 720p 경량본)
    syncRear: true,          // 연속 동기화에 후방도 함께
    syncOriginal: false,     // 일반 주행도 원본까지(LTE 1분 약 260MB)
    syncBacklogHours: 3,     // 붙었을 때 거슬러 받을 시간
    maxLocalGb: 20,
    phoneGps: true,
    telemetrySec: 10,
    // 차 안 내부망 공유: 같은 핫스팟·와이파이의 다른 앱이 폰에서 바로 RTSP 로 전방·후방을 가져감(서버 안 거침, 키는 extKey)
    lanShare: true, lanPort: 8554,
    // 블루투스로 대시캠 Wi-Fi 켜기: 폰이 블루투스로 대시캠에 붙으면(또는 Wi-Fi가 안 보이면 찾아서) 켜는 명령을 보냄
    bleWake: true,
    bleWakeSteps: '',        // 켜는 명령(관리 → 블루투스 Wi-Fi 켜기에서 btsnoop으로 학습). 비면 연결만 유지
    bleName: '',             // 대시캠 블루투스 이름 규칙(정규식, 비우면 70mai·A810…)
    // 기능(대시캠 API 조합) — 폰 앱 '기능' 탭과 같은 항목
    features: {
      autoTime: true,                       // 6 대시캠 시계 자동 맞춤
      adasAuto: false, adasHighKmh: 80, adasCityKmh: 50,   // 5 ADAS 속도별 프로필
      peopleAdas: '',                       // 11 대시캠 보행자 경고: '' 그대로 | on | off
      quiet: false, quietStart: 23, quietEnd: 6, quietFences: true,   // 9 조용한 모드(지오펜스 포함 여부)
      parkGuard: false, parkSens: '', parkVoltage: '',     // 4 주차 감시 매니저
      tpmsLow: 180, tpmsHigh: 300, tpmsTemp: 75,           // 8 TPMS 경보
      personClips: true, personSnapSec: 0, personScore: 50, // 11 사람 감지
      personAlert: true,                    // 사람 감지 시 외부 푸시
      // 2차
      recHealth: true,                      // 1 녹화 멈춤 감시
      approachVehicles: true,               // 5 주차 중 가까이 온 차량·이륜차도 알림
      parkMaxHours: 24,                     // 8 주차 녹화 최대 시간(0 = 끔)
      lowVolt: '',                          // 8 이 전압(V) 아래로 10분 → 경고, 30분 더 → 주차 녹화 끝냄(비우면 끔)
      camGps: true,                         // 9 대시캠 GPS 기록으로 궤적 보완
      cfgWatch: true,                       // 4 대시캠 설정 변경 감지 알림
      // 3차: 주차·모션
      parkSpot: true,                       // P1 주차하면 위치 사진
      parkCheck: true,                      // P3 주차 감시 무장 확인
      parkImpactSnap: true,                 // P4 주차 충격 순간 사진
      motion: false,                        // M1 화면 변화 감지(주차 중)
      motionSec: 60, motionPct: 3,          // 주기(초), 기준(바뀐 칸 %)
      motionRoi: 'bottom',                  // M2 감시 영역: all | bottom | center | left | right
      loiterSec: 60,                        // M4 배회 기준(초)
      motionClips: true,                    // M5 모션 앞뒤 영상 확보
      // 4차
      mediaKeys: true,                      // 1 블루투스 리모컨·미디어 버튼(두 번=지금 보존, 길게=스냅샷)
      liteUpload: true,                     // 2 충격·주차·보존 클립은 720p 경량본 먼저
      homeBackup: false,                    // 3 집 지오펜스·주차·충전 중이면 주행 클립 전체를 받아 올림(LTE 한도 무시)
      sos: false, sosMinKmh: 30, sosStopSec: 120,   // 4 사고 후 안전 확인
      timelapseAuto: false, tlEverySec: 5,  // 타임랩스: 집 백업 때 자동, 몇 초마다 한 장
    },
  },
  scoreSpeedKmh: 110,   // 6 운전 점수의 과속 기준
  // 외부 앱 연동(내부망 전용): 다른 앱·NVR·홈 어시스턴트가 전방·후방 라이브를 RTSP·HLS·MJPEG·JPEG 로 가져감 (src/ext.js)
  extApi: true, extKey: '', extHost: '',   // 기본으로 켜짐(키는 처음 실행 때 저절로)
  extCidrs: '192.168.0.0/16, 10.0.0.0/8, 172.16.0.0/12, fc00::/7', extRtsp: true, extMjpegFps: 5, extMaxWidth: 1280, extMaxClients: 8,
  sosNtfyUrl: '', sosNtfyToken: '', sosWebhookUrl: '',
  // 서버 운영
  backupDir: '/backup',   // compose가 호스트 /opt/dashpic/backup을 붙인다(NAS를 거기에 마운트하면 다른 디스크로). 쓸 수 없으면 데이터 폴더
  backupKeep: 14,         // 보관 개수(0 = 백업 끔)
  backupHour: 4,          // 매일 이 시각(KST)
  diskAlertPct: 90,       // 디스크 사용률 경보
  // 5차 5 백업 외부 사본(암호화) — VM을 잃어도 남도록
  offsiteType: 'none',    // none | s3(S3 호환: AWS·R2·B2·MinIO) | dir(마운트한 NAS 폴더)
  offsiteDir: '', offsiteKeep: 30, offsitePass: '',
  s3Endpoint: '', s3Region: 'auto', s3Bucket: '', s3Prefix: 'dashpic', s3Key: '', s3Secret: '',
  restoreCheckDow: 0,     // 복원 점검 요일(0=일 … 6=토, -1=끔)
  // 5차 6 클립 저장 계층화: 이 날수보다 오래된 원본을 NAS 폴더나 S3로 옮김(S3는 외부 사본 암호로 암호화)
  mapCacheMb: 500,        // 지도: API 키 없는 OpenStreetMap 타일을 서버가 중계·캐시하는 용량 상한
  replaySpeedKmh: 0,      // 주행 시뮬레이터에서 '과속'으로 표시할 속도(0=표시 안 함)
  carName: '내 차',        // 5차 8 이 허브가 맡은 차 이름(차가 여러 대일 때 표시)
  // 5차 9 업무용승용차 운행기록부
  logbookCorp: '', logbookBizNo: '', logbookCarType: '', logbookPlate: '', logbookDept: '', logbookUser: '', odoBaseKm: 0, odoBaseDay: '',
  tierType: 'none', tierAfterDays: 30, tierDir: '', tierS3Prefix: 'dashpic-clips', tierCacheGb: 5,
  liveMode: 'auto',       // 라이브: auto(WebRTC 시도 → 안 되면 저지연 HLS) | hls | webrtc
  webrtcHosts: '',        // WebRTC 후보 주소(쉼표): 서버의 내부망 IP, 포트 포워딩 시 공인 IP   // 4차 4 사고 후 비상 연락(받는 사람이 직접 구독하는 ntfy 주제)
  // 3D 복원(주차·주행 영상 분석) — src/scan.js, vision/scan.py
  scanAuto: true, scanCamAuto: true, scanEvent: true, scanCamH: 135, scanDays: 60, scanDaily: 8,
  // 주행 안내(단속·구간단속·목적지·날씨·비서) — src/drive.js
  roadOn: true, roadAlertDist: 600, roadMargin: 5, roadVoicePhone: false, roadBrief: true, roadLimitOsm: true, dataGoKey: '', tmapKey: '', itsKey: '', assistNews: '테슬라',
  priceHome: 0, priceSlow: 0, priceFast: 0,   // 충전 단가(원/kWh, 0 = 요금 계산 안 함)
  // 업데이트
  autoUpdate: true,
  updateBranch: 'server-stable',   // CI(서버 통합 테스트)를 통과한 커밋만 올라오는 브랜치. 없으면 에이전트가 main으로
};

const ENV_MAP = {
  PUBLIC_URL: 'publicUrl', NTFY_URL: 'ntfyUrl', NTFY_TOKEN: 'ntfyToken', WEBHOOK_URL: 'webhookUrl',
  PHONE_OFFLINE_ALERT_S: 'phoneOfflineAlertS', RETAIN_DAYS_NORMAL: 'retainDaysNormal', RETAIN_DAYS_EVENT: 'retainDaysEvent',
  RETAIN_DAYS_GPS: 'retainDaysGps', MAX_CLIPS_GB: 'maxClipsGb', LIVE_PATH: 'livePath', LIVE_PATH2: 'livePath2',
};

function merge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') out[k] = merge(base[k], v);
    else if (k in base) out[k] = v;
  }
  return out;
}

/** 값 검증·정규화. 잘못된 값은 Error */
function validate(s) {
  const int = (v, lo, hi, name) => { const n = Math.round(+v); if (!Number.isFinite(n) || n < lo || n > hi) throw new Error(`${name}: ${lo}~${hi}`); return n; };
  const url = (v, name, allowEmpty = true) => {
    v = String(v || '').trim();
    if (!v && allowEmpty) return '';
    if (!/^https?:\/\/[^\s]+$/.test(v)) throw new Error(`${name}: http(s) 주소`);
    return v.replace(/\/+$/, '');
  };
  const path = (v, name) => { v = String(v || '').trim(); if (!/^\/[\w./-]*$/.test(v)) throw new Error(`${name}: /로 시작하는 경로`); return v; };
  return {
    ...s,
    publicUrl: url(s.publicUrl, '공개 주소', false),
    watchNtfyUrl: url(s.watchNtfyUrl, '장애 감시 ntfy 주소'), watchNtfyToken: String(s.watchNtfyToken || '').trim().slice(0, 200),
    watchAfterMin: int(s.watchAfterMin ?? 10, 3, 240, '서버 불통 알림(분)'),
    quietFrom: (() => { const v = String(s.quietFrom ?? '').trim(); if (v && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw new Error('방해 금지 시작은 HH:MM'); return v; })(),
    quietTo: (() => { const v = String(s.quietTo ?? '').trim(); if (v && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw new Error('방해 금지 끝은 HH:MM'); return v; })(),
    ntfyUrl: url(s.ntfyUrl, 'ntfy 주소'), webhookUrl: url(s.webhookUrl, '웹훅 주소'), ntfyToken: String(s.ntfyToken || '').trim(),
    alertCamPower: !!s.alertCamPower,
    phoneOfflineAlertS: int(s.phoneOfflineAlertS, 30, 86400, '폰 끊김 알림(초)'),
    batteryAlertPct: int(s.batteryAlertPct, 0, 100, '배터리 알림(%)'),
    retainDaysNormal: int(s.retainDaysNormal, 1, 3650, '일반 클립 보존(일)'),
    retainDaysEvent: int(s.retainDaysEvent, 1, 3650, '이벤트 클립 보존(일)'),
    retainDaysGps: int(s.retainDaysGps, 1, 36500, '위치 보존(일)'),
    maxClipsGb: int(s.maxClipsGb, 0, 100000, '클립 용량 상한(GB)'),
    livePath: path(s.livePath, '기본 라이브 경로'), livePath2: path(s.livePath2, '대체 라이브 경로'),
    liveAutoFromPhone: !!s.liveAutoFromPhone,
    liveRec: s.liveRec !== false,
    liveRecSide: s.liveRecSide === 'rear' ? 'rear' : 'front',
    liveRecOtherLite: s.liveRecOtherLite !== false,
    liveRecDays: int(s.liveRecDays ?? 14, 1, 3650, '서버 녹화 보존(일)'),
    extApi: !!s.extApi,
    extKey: (() => { const v = String(s.extKey ?? '').trim(); if (v && !/^[A-Za-z0-9_-]{16,80}$/.test(v)) throw new Error('외부 앱 키: 영문·숫자·_- 16~80자'); return v; })(),
    extCidrs: (() => { const v = String(s.extCidrs ?? '').trim().slice(0, 2000); const net = require('net'); for (const raw of v.split(/[\s,]+/).filter(Boolean)) { const [ip, b] = raw.split('/'); const k = net.isIP(ip); if (!k || (b != null && !(Number.isInteger(+b) && +b >= 0 && +b <= (k === 4 ? 32 : 128)))) throw new Error('외부 앱 허용 대역 형식 오류: ' + raw); } return v; })(),
    extHost: (() => { const v = String(s.extHost ?? '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, ''); if (v && !/^[\w.:[\]-]{1,100}$/.test(v)) throw new Error('서버 내부망 주소 형식 오류'); return v; })(),
    extRtsp: s.extRtsp !== false,
    extMjpegFps: int(s.extMjpegFps ?? 5, 1, 15, 'MJPEG 기본 fps'),
    extMaxWidth: int(s.extMaxWidth ?? 1280, 320, 3840, '외부 앱 최대 가로(px)'),
    extMaxClients: int(s.extMaxClients ?? 8, 1, 50, 'MJPEG 동시 시청'),
    liveRecMaxGb: int(s.liveRecMaxGb ?? 200, 0, 100000, '서버 녹화 용량 상한(GB)'),
    vision: s.vision !== false,
    visionFps: int(s.visionFps ?? 2, 1, 10, '인식 프레임(초당)'),
    visionObjects: s.visionObjects !== false,
    visionPlates: s.visionPlates !== false,
    plateMinConf: int(s.plateMinConf ?? 30, 5, 95, '번호판 최소 확신도(%)'),
    plateOsdBand: int(s.plateOsdBand ?? 15, 0, 40, '번호판 인식에서 뺄 화면 아래 띠(%)'),
    plateAutoReread: s.plateAutoReread !== false,
    plateRereadBelow: int(s.plateRereadBelow ?? 70, 10, 95, '자동 다시 읽기 기준 확신도(%)'),
    plateRereadDaily: int(s.plateRereadDaily ?? 40, 0, 50, '자동 다시 읽기 하루 한도'),
    gapFill: s.gapFill !== false,
    gapFillDaily: int(s.gapFillDaily ?? 30, 0, 300, '끊긴 구간 메우기 하루 한도(분)'),
    selfCheck: s.selfCheck !== false,
    maintAlert: s.maintAlert !== false,
    monthlyAlert: s.monthlyAlert !== false,
    loginAlert: s.loginAlert !== false,
    auditDays: int(s.auditDays ?? 365, 30, 3650, '감사 로그 보관(일)'),
    adminIpAllow: (() => { const v = String(s.adminIpAllow ?? '').trim().slice(0, 2000); for (const raw of v.split(/[\s,]+/).filter(Boolean)) { const [ip, b] = raw.split('/'); const k = require('net').isIP(ip); if (!k || (b != null && !(Number.isInteger(+b) && +b >= 0 && +b <= (k === 4 ? 32 : 128)))) throw new Error('관리자 IP 허용 목록 형식 오류: ' + raw); } return v; })(),
    sessIdleMin: int(s.sessIdleMin ?? 0, 0, 43200, '세션 유휴 만료(분)'),
    chatHookUrl: (() => { const v = String(s.chatHookUrl ?? '').trim(); if (v && !/^https:\/\/[^\s]{4,500}$/.test(v)) throw new Error('채팅 알림 주소는 https:// 로 시작해야 합니다'); return v; })(),
    chatHookKind: ['slack', 'teams', 'discord', 'json'].includes(s.chatHookKind) ? s.chatHookKind : 'slack',
    chatHookLevel: ['info', 'warn', 'critical'].includes(s.chatHookLevel) ? s.chatHookLevel : 'warn',
    chatHookSecret: String(s.chatHookSecret ?? '').slice(0, 200),
    plateDays: int(s.plateDays ?? 90, 1, 3650, '번호판 기록 보존(일)'),
    followAlert: s.followAlert !== false,
    recGapAlert: s.recGapAlert !== false,
    liveRecFetch: ['impact', 'events', 'none'].includes(s.liveRecFetch) ? s.liveRecFetch : 'impact',
    rearRotate180: s.rearRotate180 !== false,
    frameGrab: s.frameGrab !== false,
    sceneEnabled: s.sceneEnabled !== false,
    motionSens: (() => { const v = +(s.motionSens ?? 1.5); if (!(v >= 0.1 && v <= 50)) throw new Error('움직임 민감도: 0.1~50(%)'); return Math.round(v * 10) / 10; })(),
    motionMinSec: int(s.motionMinSec ?? 2, 1, 30, '움직임 지속(초)'),
    motionEndSec: int(s.motionEndSec ?? 5, 2, 120, '조용하면 끝(초)'),
    motionMaxSec: int(s.motionMaxSec ?? 300, 30, 3600, '이벤트 최대 길이(초)'),
    sceneAlert: s.sceneAlert !== false,
    sceneAlertTargets: String(s.sceneAlertTargets ?? 'person,moto,bike').split(',').map((x) => x.trim()).filter((x) => ['person', 'car', 'truck', 'bus', 'moto', 'bike', 'dog', 'cat'].includes(x)).join(','),
    sceneMask: (() => {   // 감지 제외 영역: [[x1,y1,x2,y2], ...] 화면 비율(0~1), 최대 12개
      let m; try { m = JSON.parse(String(s.sceneMask ?? '[]') || '[]'); } catch { throw new Error('감지 제외 영역 형식 오류'); }
      if (!Array.isArray(m) || m.length > 12) throw new Error('감지 제외 영역: 최대 12개');
      return JSON.stringify(m.map((r) => { if (!Array.isArray(r) || r.length !== 4 || !r.every((x) => Number.isFinite(+x) && +x >= 0 && +x <= 1)) throw new Error('감지 제외 영역 값 오류'); const [a, b, c, d] = r.map((x) => Math.round(+x * 1000) / 1000); return [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)]; }).filter((r) => r[2] - r[0] > 0.01 && r[3] - r[1] > 0.01));
    })(),
    camHealthAlert: s.camHealthAlert !== false,
    camDarkLevel: int(s.camDarkLevel ?? 12, 1, 100, '어두움 기준'),
    camBlurLevel: int(s.camBlurLevel ?? 40, 1, 5000, '흐림 기준'),
    privacyZones: String(s.privacyZones ?? '').split(',').map((x) => x.trim().replace(/[<>]/g, '')).filter(Boolean).slice(0, 10).join(','),
    liveMonthGb: int(s.liveMonthGb ?? 0, 0, 100000, '라이브 월 예산(GB)'),
    restAlertMin: int(s.restAlertMin ?? 120, 0, 600, '휴식 알림(분)'),
    weeklyAlert: s.weeklyAlert !== false,
    driveCaptionMin: int(s.driveCaptionMin ?? 5, 0, 120, 'AI 주행 일지 간격(분)'),
    diskMinFreeGb: int(s.diskMinFreeGb ?? 10, 1, 10000, '최소 남길 디스크(GB)'),
    pipelineAlert: s.pipelineAlert !== false,
    aiDescribe: !!s.aiDescribe,
    aiBaseUrl: url(s.aiBaseUrl, 'AI 주소'),
    aiModel: String(s.aiModel ?? '').trim().slice(0, 120),
    aiApiKey: String(s.aiApiKey ?? '').trim().slice(0, 300),
    aiTimeoutSec: int(s.aiTimeoutSec ?? 40, 5, 300, 'AI 시간 제한(초)'),
    dailySummary: s.dailySummary !== false,
    frameQuality: int(s.frameQuality ?? 3, 2, 15, '1초 사진 화질(2=최고)'),
    frameDays: int(s.frameDays ?? 7, 1, 3650, '1초 사진 보존(일)'),
    frameMaxGb: int(s.frameMaxGb ?? 200, 0, 100000, '1초 사진 용량 상한(GB)'),
    tailgateKmh: int(s.tailgateKmh ?? 40, 10, 200, '앞차 근접 판단 속도(km/h)'),
    tailgateRatio: int(s.tailgateRatio ?? 30, 10, 90, '앞차 근접 너비(%)'),
    pedestrianRatio: int(s.pedestrianRatio ?? 40, 10, 95, '보행자 근접 키(%)'),
    liveRecKeepImpactS: int(s.liveRecKeepImpactS ?? 120, 0, 1800, '충격 앞뒤 보관(초)'),
    phone: {
      uploadPolicy: ['events', 'all', 'none'].includes(s.phone.uploadPolicy) ? s.phone.uploadPolicy : 'events',
      dailyCapMb: int(s.phone.dailyCapMb, 0, 1000000, '하루 업로드 한도(MB)'),
      monthBudgetMb: int(s.phone.monthBudgetMb ?? 0, 0, 10000000, '월 데이터 예산(MB)'),
      uploadRearOnNormal: !!s.phone.uploadRearOnNormal,
      downloadNormal: !!s.phone.downloadNormal,
      syncLatest: s.phone.syncLatest === undefined ? true : !!s.phone.syncLatest,
      syncRear: s.phone.syncRear !== false,
      syncOriginal: !!s.phone.syncOriginal,
      syncBacklogHours: int(s.phone.syncBacklogHours ?? 3, 0, 48, '거슬러 받을 시간'),
      maxLocalGb: int(s.phone.maxLocalGb, 1, 2000, '폰 저장 상한(GB)'),
      phoneGps: !!s.phone.phoneGps,
      bleWake: s.phone.bleWake !== false,
      bleWakeSteps: require('./btsnoop').validateSteps(s.phone.bleWakeSteps ?? ''),
      bleName: (() => { const v = String(s.phone.bleName ?? '').trim().slice(0, 200); if (v) { try { new RegExp(v, 'i'); } catch { throw new Error('블루투스 이름 규칙(정규식) 오류'); } } return v; })(),
      telemetrySec: int(s.phone.telemetrySec, 3, 600, '대시캠 상태 주기(초)'),
      lanShare: !!s.phone.lanShare,   // 키가 비어 있으면 create·update 가 만들어 넣음
      lanPort: int(s.phone.lanPort ?? 8554, 1024, 65535, '폰 내부망 공유 포트'),
      features: (() => {
        const f = s.phone.features || {};
        const raw = (v, re) => { v = String(v ?? '').trim(); if (v && !re.test(v)) throw new Error('주차 감도·차단 전압: 숫자(또는 비움)'); return v; };
        return {
          autoTime: !!f.autoTime,
          adasAuto: !!f.adasAuto, adasHighKmh: int(f.adasHighKmh, 40, 200, '고속도로 기준(km/h)'), adasCityKmh: int(f.adasCityKmh, 10, 120, '시내 기준(km/h)'),
          peopleAdas: ['on', 'off'].includes(f.peopleAdas) ? f.peopleAdas : '',
          quiet: !!f.quiet, quietStart: int(f.quietStart, 0, 23, '조용한 모드 시작(시)'), quietEnd: int(f.quietEnd, 0, 23, '조용한 모드 끝(시)'), quietFences: !!f.quietFences,
          parkGuard: !!f.parkGuard, parkSens: raw(f.parkSens, /^\d{1,3}$/), parkVoltage: raw(f.parkVoltage, /^\d{1,3}(\.\d{1,2})?$/),
          tpmsLow: int(f.tpmsLow, 0, 1000, 'TPMS 낮음(kPa)'), tpmsHigh: int(f.tpmsHigh, 0, 1000, 'TPMS 높음(kPa)'), tpmsTemp: int(f.tpmsTemp, 0, 200, 'TPMS 온도(℃)'),
          personClips: !!f.personClips, personSnapSec: int(f.personSnapSec, 0, 3600, '주차 감시 주기(초)'), personScore: int(f.personScore, 20, 95, '사람 확신도(%)'),
          personAlert: !!f.personAlert,
          recHealth: !!f.recHealth, approachVehicles: !!f.approachVehicles,
          parkMaxHours: int(f.parkMaxHours, 0, 168, '주차 녹화 최대(시간)'),
          lowVolt: (() => { const v = String(f.lowVolt ?? '').trim(); if (v && !(/^\d{1,2}(\.\d)?$/.test(v) && +v >= 10 && +v <= 15)) throw new Error('저전압 기준: 10~15V(또는 비움)'); return v; })(),
          camGps: !!f.camGps, cfgWatch: !!f.cfgWatch,
          parkSpot: !!f.parkSpot, parkCheck: !!f.parkCheck, parkImpactSnap: !!f.parkImpactSnap,
          motion: !!f.motion, motionSec: int(f.motionSec, 15, 600, '모션 주기(초)'), motionPct: int(f.motionPct, 1, 50, '모션 기준(%)'),
          motionRoi: ['all', 'bottom', 'center', 'left', 'right'].includes(f.motionRoi) ? f.motionRoi : 'bottom',
          loiterSec: int(f.loiterSec, 20, 600, '배회 기준(초)'), motionClips: !!f.motionClips,
          mediaKeys: !!f.mediaKeys, liteUpload: !!f.liteUpload, homeBackup: !!f.homeBackup,
          sos: !!f.sos, sosMinKmh: int(f.sosMinKmh, 10, 120, '안전 확인 속도(km/h)'), sosStopSec: int(f.sosStopSec, 60, 900, '안전 확인 정지(초)'),
          timelapseAuto: !!f.timelapseAuto, tlEverySec: int(f.tlEverySec, 2, 60, '타임랩스 간격(초)'),
        };
      })(),
    },
    scoreSpeedKmh: int(s.scoreSpeedKmh, 60, 200, '운전 점수 과속 기준(km/h)'),
    backupDir: (() => { const v = String(s.backupDir ?? '').trim(); if (v && !/^\/[\w./-]{1,200}$/.test(v)) throw new Error('백업 폴더: 절대 경로'); return v; })(),
    liveMode: ['auto', 'hls', 'webrtc'].includes(s.liveMode) ? s.liveMode : 'auto',
    webrtcHosts: (() => { const v = String(s.webrtcHosts ?? '').trim(); if (v && !/^[\w.:-]{1,80}(\s*,\s*[\w.:-]{1,80}){0,5}$/.test(v)) throw new Error('WebRTC 주소: IP·호스트 이름을 쉼표로'); return v; })(),
    offsiteType: ['none', 's3', 'dir'].includes(s.offsiteType) ? s.offsiteType : 'none',
    offsiteDir: (() => { const v = String(s.offsiteDir ?? '').trim(); if (v && !/^\/[\w./-]{1,200}$/.test(v)) throw new Error('외부 사본 폴더: 절대 경로'); return v; })(),
    offsiteKeep: int(s.offsiteKeep ?? 30, 1, 365, '외부 사본 보관 개수'),
    offsitePass: (() => { const v = String(s.offsitePass ?? ''); if (v && v.length < 12) throw new Error('외부 사본 암호: 12자 이상');
      if (((s.offsiteType && s.offsiteType !== 'none') || s.tierType === 's3') && !v) throw new Error('외부 사본·S3 계층화를 켜려면 암호가 필요합니다'); return v.slice(0, 200); })(),
    s3Endpoint: (() => { const v = String(s.s3Endpoint ?? '').trim(); if (v && !/^https?:\/\/[\w.-]+(:\d+)?(\/[\w./-]*)?$/.test(v)) throw new Error('S3 주소: https://…'); return v; })(),
    s3Region: /^[\w-]{1,40}$/.test(s.s3Region || '') ? s.s3Region : 'auto',
    s3Bucket: (() => { const v = String(s.s3Bucket ?? '').trim(); if (v && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(v)) throw new Error('S3 버킷 이름 형식'); return v; })(),
    s3Prefix: String(s.s3Prefix ?? '').trim().replace(/[^\w./-]/g, '').slice(0, 100),
    s3Key: String(s.s3Key ?? '').trim().slice(0, 200), s3Secret: String(s.s3Secret ?? '').trim().slice(0, 200),
    restoreCheckDow: int(s.restoreCheckDow ?? 0, -1, 6, '복원 점검 요일'),
    replaySpeedKmh: int(s.replaySpeedKmh ?? 0, 0, 250, '과속 표시 속도'),
    mapCacheMb: int(s.mapCacheMb ?? 500, 50, 100000, '지도 캐시(MB)'),
    carName: String(s.carName ?? '내 차').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 30) || '내 차',
    ...Object.fromEntries(['logbookCorp', 'logbookBizNo', 'logbookCarType', 'logbookPlate', 'logbookDept', 'logbookUser'].map((k) => [k, String(s[k] ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60)])),
    odoBaseKm: (() => { const n = +(s.odoBaseKm ?? 0); if (!Number.isFinite(n) || n < 0 || n > 3e6) throw new Error('기준 계기판 거리: 0~3,000,000km'); return Math.round(n * 10) / 10; })(),
    odoBaseDay: (() => { const v = String(s.odoBaseDay ?? '').trim(); if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error('기준일: YYYY-MM-DD'); return v; })(),
    tierType: ['none', 's3', 'dir'].includes(s.tierType) ? s.tierType : 'none',
    tierAfterDays: int(s.tierAfterDays ?? 30, 1, 3650, '옮길 날수'),
    tierDir: (() => { const v = String(s.tierDir ?? '').trim(); if (v && !/^\/[\w./-]{1,200}$/.test(v)) throw new Error('클립 옮길 폴더: 절대 경로'); return v; })(),
    tierS3Prefix: String(s.tierS3Prefix ?? 'dashpic-clips').trim().replace(/[^\w./-]/g, '').slice(0, 100) || 'dashpic-clips',
    tierCacheGb: int(s.tierCacheGb ?? 5, 1, 1000, '재생 캐시(GB)'),
    backupKeep: int(s.backupKeep, 0, 365, '백업 보관 개수'), backupHour: int(s.backupHour, 0, 23, '백업 시각'), diskAlertPct: int(s.diskAlertPct, 50, 99, '디스크 경보(%)'),
    sosNtfyUrl: url(s.sosNtfyUrl, '비상 연락 ntfy 주소'), sosNtfyToken: String(s.sosNtfyToken || '').trim(), sosWebhookUrl: url(s.sosWebhookUrl, '비상 연락 웹훅'),
    autoUpdate: !!s.autoUpdate,
    scanAuto: s.scanAuto !== false, scanCamAuto: s.scanCamAuto !== false, scanEvent: s.scanEvent !== false, scanCamH: int(s.scanCamH ?? 135, 60, 300, '카메라 높이(cm)'), scanDays: int(s.scanDays ?? 60, 1, 3650, '3D 복원 보관(일)'), scanDaily: int(s.scanDaily ?? 8, 0, 50, '하루 자동 분석 수'),
    roadOn: s.roadOn !== false, roadVoicePhone: !!s.roadVoicePhone, roadBrief: s.roadBrief !== false, roadLimitOsm: s.roadLimitOsm !== false,
    roadAlertDist: int(s.roadAlertDist ?? 600, 200, 2000, '단속 안내 거리(m)'), roadMargin: int(s.roadMargin ?? 5, 0, 30, '과속 여유(km/h)'),
    ...Object.fromEntries([['dataGoKey', '공공데이터 인증키'], ['tmapKey', 'TMAP 앱 키'], ['itsKey', 'ITS 인증키']].map(([k, n]) => { const v = String(s[k] ?? '').trim(); if (v && !/^[\x21-\x7e]{10,300}$/.test(v)) throw new Error(n + ' 형식 오류'); return [k, v]; })),
    assistNews: String(s.assistNews ?? '테슬라').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40), priceHome: int(s.priceHome ?? 0, 0, 2000, '집 충전 단가'), priceSlow: int(s.priceSlow ?? 0, 0, 2000, '완속 단가'), priceFast: int(s.priceFast ?? 0, 0, 2000, '급속 단가'),
    updateBranch: /^[\w./-]{1,60}$/.test(s.updateBranch || '') ? s.updateBranch : 'server-stable',
  };
}

function create(db, env) {
  let cur = db.kv.get('settings');
  if (!cur) {
    cur = { ...DEFAULTS };
    for (const [e, k] of Object.entries(ENV_MAP)) if (env[e]) cur[k] = typeof DEFAULTS[k] === 'number' ? +env[e] : env[e];
    db.kv.set('settings', cur);
  }
  cur = merge(DEFAULTS, cur);
  const listeners = [];
  // 외부 앱 연동은 기본으로 켬: 예전 설치(꺼진 채 저장됨)도 한 번 켜 줌. 그 뒤 관리 UI에서 끄면 그대로 둠
  // 기본값이 빠져 있던 판에서 저장해 '허용 대역'이 빈 값(모두 거절)으로 굳은 것을 한 번 되돌림
  if (!db.kv.get('migExtCidr')) { if (cur.extCidrs === '') { cur = { ...cur, extCidrs: DEFAULTS.extCidrs }; db.kv.set('settings', cur); } db.kv.set('migExtCidr', 1); }
  if (!db.kv.get('migExtOn')) { cur = { ...cur, extApi: true, phone: { ...cur.phone, lanShare: true } }; db.kv.set('migExtOn', 1); db.kv.set('settings', cur); }
  // 켜져 있는데 키가 없으면 만들어 둠 (관리 → 외부 앱 연동에서 보고 바꿈)
  if ((cur.extApi || cur.phone?.lanShare) && !cur.extKey) { cur = { ...cur, extKey: crypto.randomBytes(24).toString('base64url') }; db.kv.set('settings', cur); }

  // 비밀값: 폰 토큰·세션 키. 처음 실행 때 생성(이전 .env 값이 있으면 이어받음)
  if (!db.kv.get('agentToken')) db.kv.set('agentToken', env.AGENT_TOKEN || crypto.randomBytes(24).toString('hex'));
  if (!db.kv.get('sessionSecret')) db.kv.set('sessionSecret', crypto.randomBytes(32).toString('hex'));

  return {
    get: () => cur,
    /** 부분 갱신. 검증 실패 시 Error */
    update(patch) {
      let next = validate(merge(cur, patch));
      if ((next.extApi || next.phone?.lanShare) && !next.extKey) next = { ...next, extKey: crypto.randomBytes(24).toString('base64url') }; // 외부 앱 연동을 켰는데 키가 없으면 만듦
      const prev = cur; cur = next;
      db.kv.set('settings', cur);
      for (const f of listeners) { try { f(cur, prev); } catch {} }
      return cur;
    },
    onChange(f) { listeners.push(f); },
    agentToken: () => db.kv.get('agentToken'),
    /** 폰 토큰 재발급. graceS>0 이면 이전 토큰을 그 시간 동안(또는 폰이 새 토큰을 받았다고 알릴 때까지) 같이 받는다 */
    rotateAgentToken(graceS = 0) {
      const old = db.kv.get('agentToken'), t = crypto.randomBytes(24).toString('hex');
      db.kv.set('agentToken', t);
      db.kv.set('agentTokenPrev', graceS > 0 && old ? { t: old, until: Math.floor(Date.now() / 1000) + graceS } : null);
      return t;
    },
    agentTokenPrev() { const p = db.kv.get('agentTokenPrev'); return p?.t && p.until > Date.now() / 1000 ? p : null; },
    dropPrevAgentToken() { db.kv.set('agentTokenPrev', null); },
    sessionSecret: () => db.kv.get('sessionSecret'),
    rotateSessionSecret() { db.kv.set('sessionSecret', crypto.randomBytes(32).toString('hex')); },
  };
}

module.exports = { create, DEFAULTS, validate };
