# 대시픽 (DashPic) — 70mai A810 "폰이 4G 모듈 대신"

```
[70mai A810] ─카메라 Wi-Fi(로컬 전용)─▶ [안드로이드 폰] ─LTE─▶ [VM: hub · mediamtx · cloudflared] ─▶ https://dashpic.withpic.app
```

폰이 대시캠 Wi-Fi와 LTE를 **동시에** 씁니다. 카메라와 주고받는 소켓은 카메라 망에, 서버로 나가는 소켓은 셀룰러 망에 각각 묶습니다(`Links.kt`).

## 기능

| 정품 4G 모듈(UP04) 기능 | 대시픽 |
|---|---|
| 즉시 알림 | 충격(EV)·주차(PA) 클립 감지 즉시 웹 알림 + ntfy/웹훅 푸시, 클립 바로 재생 링크 |
| 원격 라이브 | 웹에서 재생할 때만 서버가 폰을 거쳐 카메라 RTSP를 당겨 HLS로 변환 |
| 내 차 찾기 | 대시캠이 꺼지는 순간(카메라 Wi-Fi 해제) 마지막 위치를 주차 위치로 고정, 카카오맵·구글 길찾기 |
| 지오펜스 | 지도에서 원을 그려 진입·이탈 알림 |

추가 기능:
- **녹화본 즉시 수신**: 카메라 GPS 로그에서 "녹화 중 클립 이름이 바뀌는 순간"을 잡아 직전 클립의 전·후방 파일을 바로 받고, 충격·주차 클립을 먼저 받습니다. 끊기면 이어서 받습니다.
- **주행 기록**: 5분 이상 위치가 끊기면 주행을 나누고 거리·운행 시간·최고 속도·이벤트 수를 기록합니다. 경로는 속도별 색으로 표시합니다.
- **클립 플레이어**: 전·후방 동시 재생, 영상 시각에 맞춰 지도 위 위치 표시, 썸네일(ffmpeg)
- **오프라인 버퍼**: 터널이나 지하주차장에서 LTE가 끊긴 동안의 위치·클립·카메라 상태를 폰에 쌓았다가 재연결되면 한꺼번에 보냅니다. 이렇게 늦게 들어온 데이터는 지오펜스 알림을 울리지 않습니다.
- **데이터 관리**: 하루 LTE 업로드 한도(기본 2,000MB)를 넘으면 일반 주행 클립은 폰에만 둡니다. 충격·주차 클립은 계속 올립니다.
- **폰 상태**: 배터리·충전·오늘 업로드·라이브 중계량을 보고하고, 배터리가 15% 이하로 떨어지면 알립니다.
- **보존 정책**: 일반 클립 7일, 이벤트 클립 180일, 위치 기록 730일이 기본값이고, 클립 전체 용량 상한도 설정할 수 있습니다.

## 1. 서버 VM — 설치는 한 줄, 설정은 전부 관리 UI

서버는 받아서 실행만 합니다. VM에는 실행 환경만 깔고, 설정은 모두 웹 관리 UI(관리 탭)에서 합니다.

```bash
curl -fsSL https://raw.githubusercontent.com/lcscom/dashpic/main/deploy/install.sh | sudo bash
```

1. 설치가 끝나면 `http://<VM 내부 IP>:8080`과 **설정 코드(6자리)**가 출력됩니다.
2. 같은 네트워크의 브라우저로 열어 설정 코드로 **관리자 계정**을 만듭니다.
3. **관리 탭 → Cloudflare 연결 → 로그인으로 연결**을 누르면 나타나는 링크에서 Cloudflare에 로그인하고 도메인(withpic.app)을 승인합니다. 터널 생성, `dashpic.withpic.app` DNS 연결, 서비스 설치까지 자동으로 진행됩니다. 대시보드에서 직접 만든 터널이 있으면 토큰을 붙여넣어도 됩니다(Public Hostname은 `http://localhost:8080`).
4. **관리 탭 → 폰 연결**의 QR을 폰 카메라로 찍으면 앱 연결이 끝납니다. 앱 설치 주소는 `https://dashpic.withpic.app/app`입니다.

관리 UI에서 하는 일:

| 영역 | 내용 |
|---|---|
| 시스템·자동 업데이트 | 서버 버전·코드 커밋·마지막 확인/업데이트, 자동 업데이트 켜기/끄기·브랜치, 지금 업데이트, 재시작, 에이전트 로그 |
| Cloudflare 연결 | 공개 주소, 로그인으로 연결(링크 한 번) / 토큰으로 연결 / 해제, 연결 상태 |
| 폰 연결·앱 배포 | 폰 설정 QR, 토큰 교체(연결된 폰에 자동 전달, QR 다시 안 찍음)·즉시 폐기, 폰 상태, 서버의 최신 APK·설치 QR |
| 폰 동작 | 업로드 범위·하루 한도·후방 업로드·폰 저장 상한·폰 GPS·대시캠 상태 주기 → **저장 즉시 폰에 적용** |
| 알림 | ntfy·웹훅·**브라우저 웹 푸시**(이 브라우저로 받기, 수준 선택), 대시캠 전원 알림, 폰 끊김·배터리 기준, 테스트 알림 |
| 차량 | 차를 여러 대 묶기(차마다 따로 도는 허브·라이브·기능 전부, 위에서 차 고르기), 이 차 이름 |
| 운행기록부 | 국세청 고시 별지 서식(①~⑬) 엑셀에 들어갈 차종·번호·법인·사용자, 기준 계기판 |
| 대시캠 명령 검증표 | 설정 명령을 다시 읽어 실제 적용 여부 확인, 2번 연속 실패한 자동 명령은 중지·풀기 |
| 서버 상태·백업 | 디스크·폴더별 용량, LTE 월 사용량, 작업 대기열·재시도, DB 백업(매일·받기·보관), **외부 사본**(암호화해 S3 호환 저장소나 NAS 폴더로), **매주 복원 점검**, **오래된 클립 옮기기**(NAS·S3, 웹에서 그대로 재생), 서버 로그, 디스크 경보 |
| 보존·라이브 | 클립·위치 보존 기간, 용량 상한, 라이브 방식(WebRTC/저지연 HLS)·WebRTC 주소, 라이브 경로(저장 즉시 MediaMTX에 적용) |
| 지오펜스·계정 | 지오펜스, 관리자 비밀번호 변경, **2단계 인증**(인증 앱·복구 코드, 켜면 Basic 인증 끔), **로그인한 기기**(원격 로그아웃) |

### 자동 업데이트 구조

```
main 푸시 ─▶ GitHub Actions 서버 통합 테스트(server.yml) ─통과─▶ server-stable 브랜치
GitHub lcscom/dashpic(server-stable) ──(3분마다 확인)──▶ VM 호스트 에이전트(deploy/agent.py, systemd timer)
   │ server/·deploy/ 변경 → 받아서 docker compose 재빌드          android/만 변경 → 재빌드 없음
   └ GitHub Actions가 APK 빌드·Release ─▶ 에이전트가 받아 /app 에 배치 ─▶ 폰 앱이 새 버전 안내
관리 UI 요청(터널 연결·지금 업데이트·재시작) ─파일─▶ 에이전트가 즉시 실행(systemd path)
```

자동 업데이트 기본 브랜치는 `server-stable`(테스트를 통과한 커밋만)입니다. 아직 그 브랜치가 없으면 main을 받습니다. 관리 UI에서 main으로 바꾸면 테스트 없이 바로 받습니다.

**서버가 죽었을 때**: 서버(VM)는 자기가 죽으면 알림을 못 보냅니다. ① 폰이 정한 시간(기본 10분) 동안 서버에 닿지 못하면 ntfy로 직접 알리고(관리 → 알림), ② GitHub Actions(server-watch)가 30분마다 바깥에서 `/healthz`를 확인합니다(실패하면 GitHub 실패 메일, 저장소 비밀값 `DASHPIC_WATCH_NTFY`가 있으면 ntfy도).

**차량 여러 대**: 관리 → 차량에서 차를 추가하면 VM 에이전트가 그 차의 허브·MediaMTX 컨테이너를 만들고(데이터 `/opt/dashpic/cars/<ID>`), 웹은 `/car/<ID>/`로 같은 로그인을 씁니다. 그 차 폰은 그 차 화면의 QR로 연결합니다. 차마다 WebRTC 포트가 8189+번호입니다.

**라이브 지연**: 기본은 저지연 HLS(LL-HLS, Cloudflare 터널로 약 1~3초)입니다. 같은 망에서 1초 안쪽을 원하면 관리 → 라이브 경로에서 `WebRTC 주소`에 VM 내부 IP를 넣으세요(호스트 8189 UDP·TCP 사용). 밖에서도 WebRTC를 쓰려면 공유기에서 8189를 VM으로 포워딩하고 공인 IP·도메인을 추가합니다. Cloudflare 터널은 WebRTC 영상을 넘기지 못하므로, 안 되면 웹이 자동으로 HLS로 바꿉니다.

**DB 백업**: 매일 정한 시각(기본 04시)에 `/opt/dashpic/backup`에 SQLite 사본(무결성 확인 후)을 만들고 14개를 보관합니다. NAS를 그 폴더에 마운트하면 다른 디스크에 남습니다. 복원: `sudo dashpic restore /opt/dashpic/backup/<파일>`(무결성 확인 → hub 멈춤 → 교체 → 시작, 이전 DB는 따로 보관).

VM 점검·비상용 명령(`dashpic`): `status`, `logs [hub|mediamtx|agent|cloudflared]`, `sudo dashpic update`, `sudo dashpic setup-code`, `sudo dashpic reset-admin`(비밀번호 분실), `sudo dashpic qr`, `sudo dashpic backup`, `sudo dashpic restore <파일>`.

## 2. 안드로이드 앱

- **빌드**: 이 저장소에 push하면 GitHub Actions(`android-apk`)가 debug APK를 만들어 Artifacts에 올립니다. Android Studio에서 `android/` 폴더를 열어도 됩니다. Android 10 이상이 필요합니다.
- **서버 연결**: 웹 → 관리 탭의 QR을 폰 기본 카메라로 찍으면 앱이 열리면서 서버 주소와 토큰이 자동 저장됩니다(`dashpic://setup` 딥링크).
- **화면**: 하단 탭 4개
  - 홈: 연결 흐름(대시캠 → 폰 → 서버)과 지금 할 일, 속도, 받음·올림 통계, 실시간 미리보기
  - 클립: 폰에 받은 클립 재생, 서버로 직접 올리기
  - 설정: 서버 연결, 자동 시작, 대시캠 Wi-Fi 직접 지정. 업로드·저장·GPS 설정은 서버(관리 UI)가 내려보내며, 앱에서는 읽기 전용으로 표시합니다.
- **자동 업데이트**: 앱이 서버의 `/api/app/latest`를 확인해 새 버전이면 홈 배너와 알림으로 안내하고, 누르면 받아서 설치 화면을 엽니다. 덮어 설치되려면 서명 키가 늘 같아야 합니다. GitHub 빌드는 임시 키로 서명될 수 있어서, 서버 에이전트가 APK를 받을 때 이 서버의 고정 키(`/opt/dashpic/keys`, 처음 한 번 자동 생성)로 다시 서명합니다(`deploy/apksign.py`). 그래서 앱은 GitHub가 아니라 서버의 `/app`에서 받아야 합니다. 서버를 새로 옮길 때 이 폴더를 함께 옮기지 않으면 앱을 한 번 다시 설치해야 합니다.
  - 진단: 진단 실행, 페어링, 대시캠 상태값, 로그
- **계속 켜져 있기**: 폰을 재부팅하거나 앱이 업데이트되면 열지 않아도 중계가 다시 켜집니다(`BootReceiver`, 자동 시작 설정 시). 포그라운드 서비스 유형은 `connectedDevice|location`입니다. `dataSync`는 Android 15에서 하루 6시간 제한이 있어 쓰지 않습니다. 재부팅 직후처럼 백그라운드에서 시작되어 위치 유형이 거부되면, 폰 GPS 없이 시작합니다(대시캠 GPS는 그대로 받음).
- **클립 대기열**:
  - 올리기는 충격·주차 → 웹에서 요청한 클립 → 일반 순이고, 같은 등급은 오래된 것부터 올립니다.
  - 앱이 다시 켜지면 폰에 있는데 아직 못 올린 클립(이벤트 전부, 일반은 최근 3일)을 다시 대기열에 넣습니다.
  - 한 클립이 8번 연속 실패하면 다음 클립으로 넘어가 대기열이 막히지 않게 합니다.
  - 폰 저장 공간 정리는 올린 일반 → 안 올린 일반 → 올린 이벤트 → 안 올린 이벤트 순입니다.
- **폰에만 있는 클립 가져오기**: 폰은 서버에 연결될 때마다 보유 클립 목록을 보냅니다. 웹 클립 목록에는 "폰에만"으로 표시되고, 플레이어의 "폰에서 가져오기"를 누르면 폰이 LTE로 바로 올립니다. 업로드 정책과 하루 한도는 무시하고, 올라오면 플레이어가 자동으로 다시 열립니다.
- **대시캠 Wi-Fi 자동 연결**(`Links.kt`):
  1. 폰이 이미 시스템 Wi-Fi로 대시캠에 붙어 있으면(SSID가 `70mai`로 시작하거나, 게이트웨이가 알려진 대시캠 IP) 그 연결을 그대로 씁니다.
  2. 붙어 있지 않으면 주변 스캔에서 `70mai`로 시작하는 SSID 중 신호가 가장 센 것을 골라 연결합니다. 비밀번호는 저장된 값을 먼저, 그다음 공식 기본값 `12345678`을 시도합니다. 둘 다 맞지 않을 때만 화면에 비밀번호 입력 칸이 나타나고, 한 번 입력하면 기억합니다.
  3. 대시캠 IP는 연결된 망의 DHCP 서버/게이트웨이 주소로 자동 설정합니다.
  4. 특정 대시캠에 고정하려면 설정 → "고급"에서 SSID를 지정할 수 있습니다.
- **사용**: 앱을 열면 중계가 자동으로 시작됩니다. 처음 한 번은 Android "기기 연결" 팝업을 허용하세요. A810은 인증 없는 요청을 `-6677`로 거부하므로, 처음에는 **차를 세운 상태에서 페어링**해야 합니다. 정차 중이면 앱이 자동으로 요청하고, 대시캠에 안내가 뜨면 대시캠 버튼을 눌러 승인합니다. Wi-Fi 검색에는 위치 권한과 위치 서비스가 필요합니다.

### 처음 한 번은 꼭 '진단'

A810은 Novatek NT98529 기반이고, 공개 자료만으로는 아래 항목이 모두 확인되지 않았습니다. 진단 기능이 후보를 전부 시도하고 결과를 보여줍니다.

| 항목 | 근거 | A810에서 |
|---|---|---|
| 클립 직접 경로 `///mnt/sd/{Normal,Event,Parking}/{Front,Rear}/…` (무인증, Range 지원) | A800SE 실측 | 같은 계열. 진단으로 확인 |
| GPS 로그 `GPSData000001.txt` 실시간 꼬리 읽기 | A800SE 실측, A810 파일 형식이 같다는 보고 | 경로(루트 또는 .GPS)를 진단으로 확인 |
| 인증 | 실기기: 무인증 요청에 `ResultCode -6677` | **페어링 필수 확인됨** |
| 페어링 `BindByBanya`, 서명 `md5(cgi?query+token)` | A500S 캡처 로그. 해시를 재현해 일치 확인 | A810 실기기 확인 대기 |
| 상태 API(getgpsstatus, getadasattr 등) | 공식 앱 디컴파일 명령 목록 | 모델에 없는 명령은 자동으로 건너뜀 |
| 라이브 RTSP | 실기기: 554 열림, **어떤 경로든 DESCRIBE 200 OK** | 200 OK만으로는 판정 불가 → 진단이 SDP의 비디오 트랙·코덱으로 판정. 서버 `.env`의 `LIVE_PATH`에 같은 값을 넣음 |
| Wi-Fi | 실기기: SSID `70mai_A810_xxxx`, 대시캠 192.168.0.1, 기본 비밀번호 12345678 | 자동 연결 |

## 3. 가져오는 정보와 한계

- **위치·속도**: 카메라 GPS 로그(필드 [0] 시각, [1] 측위 A/V, [2][3] 위경도, [5] 속도 0.01 m/s)를 씁니다. 의미가 확인되지 않은 필드는 `raw`로 그대로 보관합니다. 폰 GPS는 정확도·방향·고도를 함께 보냅니다. 대표 위치는 카메라 GPS이고, 카메라 GPS가 10초 이상 끊기면 폰 GPS로 대체합니다.
- **카메라 상태**: 기기 정보, 녹화, SD 카드, 파일 수, GPS·위성, ADAS 설정, 기능 목록, 전원, 주차 설정, 후방 센서, 시간, TPMS(지원 시)를 10초마다 읽고, 전체 메뉴와 로그는 1분마다 읽습니다.
- **ADAS 실시간 경고**: 공개된 엔드포인트가 없어 받지 못합니다. ADAS는 설정값만 읽고, 충격은 EV 클립이 생기는 즉시 알립니다.
- **실측 참고**: 대시캠 Wi-Fi 속도는 A800SE(2.4GHz) 실측 기준 1–7 MB/s입니다. 공식 70mai 앱과 동시에 연결되지 않을 수 있습니다.

## 4. 서버 API

| 경로 | 인증 | 설명 |
|---|---|---|
| `GET /setup` `POST /setup` | 설정 코드 | 첫 실행 관리자 생성 |
| `GET /`, `/login` | 세션 | 웹 |
| `GET /app` `/app/dashpic.apk` `/api/app/latest` | 없음 | 앱 설치·자동 업데이트 |
| `WS /agent` · `/api/upload[/status]` | 폰 토큰 | 폰 연결·클립 이어 올리기 |
| `GET /api/stream` `/api/state` `/api/car` `/api/stats` `/api/days` `/api/trips` `/api/track` `/api/clips` `/api/clipgps/<이름>` `/api/alerts` | 세션 | 실시간·기록 |
| `GET/POST/DELETE /api/geofences` · `POST /api/cmd` · `POST /api/clips/fetch` | 세션 | 지오펜스·원격 명령·폰에만 있는 클립 가져오기 |
| `GET /api/admin/phone` · `POST /api/admin/phone/diag` · `DELETE /api/admin/phone/crashes` | 세션 | 폰 로그·원격 진단·앱 오류 보고 |
| `GET/PUT /api/admin/settings` · `POST /api/admin/token` `/api/admin/password` `/api/admin/control` `/api/admin/test-alert` · `GET /api/admin/system` · `GET /api/setup-qr[?kind=app]` | 세션 | 관리 |
| `GET /api/admin/status` · `GET/POST /api/admin/backups` · `GET /api/admin/backups/<파일>` · `POST /api/admin/jobs/retry` · `GET /api/admin/push` | 세션(관리자) | 서버 상태·백업·작업 대기열·웹 푸시 구독 목록 |
| `GET /api/near?lat&lon&r&days` | 세션 | 그 장소를 지난 시간과 당시 클립 |
| `GET /api/push/key` · `POST /api/push/subscribe` `/api/push/unsubscribe` `/api/push/test` · `GET /sw.js` | 세션(sw.js는 없음) | 브라우저 웹 푸시 |
| `GET /hls/{cam,cam2}/index.m3u8` · `POST/PATCH/DELETE /webrtc/{cam,cam2}/whep` | 세션 | 라이브(저지연 HLS · WebRTC 신호) |
| `GET /car` · `GET /teslacam` | 세션 | 차 화면(속도·단속·구간 평균·경로·카메라·비서·HUD) · 테슬라캠 분석(영상은 브라우저 안에서만 읽음) |
| `GET /api/road` `/api/road/search` `/api/road/passes` `/api/road/charge` · `POST /api/road/{go,cancel,send,refresh,import,spot,hide,say}` | 세션(바꾸기는 관리자) | 주행 안내 |
| `GET/POST /api/assist` · `POST /api/assist/buttons` · `POST /api/tesla/cmd` | 관리자 | 비서 · 테슬라 차 명령 |

**주행 안내(테슬라픽 기능)**: 서버가 폰·대시캠 GPS로 단속·구간단속·경로를 한 번 계산해 차 화면·웹·폰 소리가 같은 안내를 씁니다. 단속 자료는 관리 → 주행 안내에 공공데이터포털 인증키를 넣거나 CSV를 넣고, 목적지 찾기는 TMAP 앱 키를 넣습니다. 키가 없으면 OpenStreetMap 단속만 씁니다. 엔진은 `src/road.js`, 서비스는 `src/drive.js`, 차 명령 서명은 `src/tesla-cmd.js`입니다.

**3D 복원**(`/scan`): 주행이 끝나면 주차까지의 마지막 2분 30초를 복원합니다. 허브(`src/scan.js`)가 폰이 올린 영상 또는 서버 녹화를 영상 하나로 만들고, vision 컨테이너가 따로 띄운 `scan.py`가 카메라 이동·3D 점(COLMAP) → 실제 크기(속도계, 없으면 관리 → 3D 복원의 카메라 높이) → 차 윤곽(RF-DETR-Seg) → 차 자리·방향 → 기둥 번호·동 표시(PP-OCR 한글) → 상황 순으로 분석합니다. 시뮬레이터의 '3D 복원'이나 '내 영상 분석'으로 아무 구간이나 할 수 있습니다. 결과는 `data/scans/`. 속도·위치·기어는 테슬라 기록, 대시캠 화면 글자, GPS를 영상 시각에 맞춰 쓰고(`vision/tele.py`), 끝에 선 이유(주차·신호 대기·정차)는 그 뒤의 움직임 → 기어 → 신호등·지나가는 차 순으로 판단합니다. 달리다 충격이 나면 앞 15초~뒤 45초를 자동으로 복원하고, 어떤 분석이든 '상황 보고서'로 인쇄할 수 있습니다. 경사로로 층이 바뀌면 층마다 따로 복원해 지금 층의 지도를 보여 주고, 화면이 잠깐 가려진 곳은 앞뒤 속도로 잇습니다. 결과마다 신뢰도와 이유를 적고, 길이 끊기면 더 촘촘히 한 번 더 분석합니다. 잘못 잡은 차는 2D 지도에서 눌러 지우고, 끝 상황은 더 보기에서 고칠 수 있습니다. 표시 이름이 겹치는 주차 복원은 한 주차장 지도로 쌓입니다(`src/garages.js`). 시험: `vision/test_scan.py`.

| `GET /scan` · `GET /api/scans[/<id>[.json|.mp4|.jpg]]` | 세션 | 3D 복원 보기 |
|---|---|---|
| `POST /api/scans` `{a,b,side,parked}` · `POST/DELETE /api/scans/<id>` · `POST /api/scans/part` `/finish` | 관리자 | 만들기·고치기·올리기 |

## 4-1. 외부 앱 연동 (내부망) — 다른 앱이 전방·후방 라이브를 가져가기

관리 → **외부 앱 연동**에서 켜면 키가 저절로 만들어집니다(바꾸기 버튼 있음). 공개 주소(Cloudflare)로 들어온 요청은 항상 거절하고, 허용 대역(기본 사설망)에서 온 것만 받습니다.

| 어디서 | 형식 | 주소 | 비고 |
|---|---|---|---|
| 집·랩 내부망 (서버 VM) | RTSP | `rtsp://dashpic:<키>@<VM IP>:8554/cam` (전방) · `/cam2` (후방) | 원본 그대로·변환 없음·지연 최소. TCP 만(UDP 요청은 곧바로 TCP 로) |
| | 저지연 HLS | `http://<VM IP>:8080/ext/<키>/hls/front/index.m3u8` · `rear` | 브라우저·TV 앱 |
| | MJPEG | `http://<VM IP>:8080/ext/<키>/front.mjpg?fps=5&w=1280` · `rear.mjpg` | `<img src>` 로 바로. 같은 화면·크기·fps 는 여럿이 봐도 변환 한 번 |
| | JPEG 한 장 | `http://<VM IP>:8080/ext/<키>/front.jpg` · `rear.jpg` (`?w=`) | 전방은 1초 사진의 원본 크기 최신 장을 바로 |
| | 목록·상태 | `…/ext/<키>/streams.json` · `state.json`(GPS·속도) | |
| 차 안 (같은 핫스팟·와이파이) | RTSP | `rtsp://dashpic:<키>@<폰 IP>:8554/front` · `/rear` (비밀번호 칸이 없으면 `rtsp://<폰 IP>:8554/<키>/front`) | 폰이 대시캠 RTSP 를 그대로 넘김 — 서버·LTE 안 거침. 관리 → 외부 앱 연동의 '차 안 폰에서 바로 공유' |

- 알고리즘: MJPEG·사진은 서버가 화면·크기·fps 별로 ffmpeg 하나만 돌려 여러 앱에 나눠 줌, 느린 앱은 그 장만 건너뜀(소켓 1MB 넘게 밀리면), 아무도 안 보면 15초 뒤 끔, 끊기면 1~30초 간격으로 다시, 변환기 4개·동시 시청 상한(설정). 사진은 돌고 있는 변환기의 최신 장(2초 이내) → 1초 사진(전방, 3초 이내) → 1fps 변환기를 잠깐 켜 첫 장 순.
- RTSP 인증은 mediamtx 가 `authMethod: http` 로 허브(`/internal/mtx-auth`)에 물어봄: 서버 안 컨테이너는 그대로, 밖은 켜짐 + 허용 대역 + 키 + cam·cam2 읽기만(녹화 재생·올리기 없음).
- 폰 공유는 키가 맞기 전엔 대시캠에 한 바이트도 보내지 않고(401), 사설·링크로컬·폰 자신 주소에서 온 연결만, 동시 4개.
- **A810 은 라이브를 한 번에 한 화면만** 내보냅니다 — 전방·후방을 동시에 열면 한쪽이 끊길 수 있습니다(서버 상시 녹화 중인 쪽이 우선).

## 5. 개발·테스트

```bash
cd server && npm ci
bash test/run-all.sh    # 전체 서버 통합 테스트(e2e·e2e2~e2e9·보존) — CI(server.yml)와 같은 것
# 하나씩:
PORT=8099 AGENT_TOKEN=agenttok VIEW_PASS=viewpass DATA_DIR=/tmp/dp NTFY_URL=http://127.0.0.1:8098/t PHONE_OFFLINE_ALERT_S=2 node --no-warnings server.js &
node test/e2e.js .      # 터널·업로드·원격 명령
node test/e2e2.js .     # 로그인·주행 분할·지오펜스·알림·썸네일·주차·오프라인 버퍼·보존
# 관리 UI 흐름(새 DB): PORT=8099 DATA_DIR=/tmp/dp3 node --no-warnings server.js &  →  DATA_DIR=/tmp/dp3 node test/e2e3.js .
```

## 참고 자료

- alu.dog — 70mai 앱 리버스 엔지니어링(A500S): 페어링·서명·파일 목록
- github.com/davewins/70mai-dashcam-sync — A800SE의 무인증 HTTP 경로, GPS 로그로 클립 찾기
- github.com/XuZhen86/70MaiM300Toolbox — 공식 앱 명령 목록(HisiCommand.java)
- github.com/trunone/70mai_file_protocaol — Kotlin 구현, 카메라 망 소켓 바인딩
- github.com/lorenzo-deluca/70maiclient — 정품 4G 원격 라이브는 TUTK P2P 사용(이 프로젝트는 쓰지 않음)
- GPXSee `txtparser.cpp`, PyPI `dashcam-gpx-converter` — GPS 로그 필드
- dashcamtalk.com — A810은 Novatek NT98529 기반
