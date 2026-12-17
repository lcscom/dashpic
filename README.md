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

## 1. 서버 VM (원클릭)

권장 사양: Ubuntu 22.04/24.04 또는 Debian 12, 2 vCPU, 2–4 GB RAM. 외부로 여는 포트는 없습니다.

1. Cloudflare Zero Trust → Networks → Tunnels → **Create tunnel (cloudflared)** → 토큰 복사
2. 그 터널의 Public Hostname을 `dashpic.withpic.app` → `HTTP` / `hub:8080`으로 설정
3. VM에서 한 줄 실행:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/lcscom/dashpic/main/deploy/install.sh | sudo bash
   ```
   토큰을 미리 넘기려면 `... | sudo bash -s -- --cf-token eyJ...`처럼 실행합니다. 토큰을 넘기지 않으면 실행 중에 물어봅니다.

설치 스크립트는 패키지·Docker 설치, 코드 받기(`/opt/dashpic/src`), 비밀값 생성(`/opt/dashpic/.env`), 빌드·실행, hub와 터널·도메인 연결 확인까지 진행합니다. 마지막에 **웹 로그인 정보**와 **폰 앱 설정 QR**을 출력합니다. 다시 실행하면 코드만 갱신하고, 설정과 데이터(`/opt/dashpic/data`)는 유지합니다.

관리 명령:

| 명령 | 설명 |
|---|---|
| `dashpic status` | 컨테이너 상태·헬스·데이터 용량 |
| `dashpic logs [hub\|mediamtx\|cloudflared]` | 로그 |
| `sudo dashpic update` | 최신 코드로 재빌드 |
| `sudo dashpic qr` | 폰 설정 QR 다시 표시 |
| `sudo dashpic password [새 비밀번호]` | 웹 비밀번호 변경(기존 세션 만료) |
| `sudo dashpic token` | 폰 토큰 재발급 |
| `sudo dashpic tunnel <토큰>` | Cloudflare 터널 설정·교체 |
| `sudo dashpic backup` | 설정·DB 백업 |
| `sudo dashpic env` | `.env` 편집 후 적용 |

푸시 알림을 받으려면 `sudo dashpic env`에서 `NTFY_URL=https://ntfy.sh/<추측하기 어려운 토픽>`을 넣고, 폰의 ntfy 앱에서 그 토픽을 구독하세요. Cloudflare Access를 걸 경우 `/agent`와 `/api/upload*`는 예외로 두세요(폰은 Bearer 토큰으로 인증합니다).

## 2. 안드로이드 앱

- **빌드**: 이 저장소에 push하면 GitHub Actions(`android-apk`)가 debug APK를 만들어 Artifacts에 올립니다. Android Studio에서 `android/` 폴더를 열어도 됩니다. Android 10 이상이 필요합니다.
- **서버 연결**: 서버 설치 마지막 화면(또는 웹 → 설정 탭)의 QR을 폰 기본 카메라로 찍으면 앱이 열리면서 서버 주소와 토큰이 자동 저장됩니다(`dashpic://setup` 딥링크).
- **화면**: 하단 탭 4개
  - 홈: 연결 흐름(대시캠 → 폰 → 서버)과 지금 할 일, 속도, 받음·올림 통계, 실시간 미리보기
  - 클립: 폰에 받은 클립 재생, 서버로 직접 올리기
  - 설정: 업로드 범위·한도, 폰 저장 상한, 자동 시작
  - 진단: 진단 실행, 페어링, 대시캠 상태값, 로그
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
| `GET /`, `/login` | 쿠키 세션(또는 Basic) | 웹 뷰어 |
| `WS /agent` | Bearer | 폰 연결(JSON 메시지 + 터널 바이너리) |
| `GET/POST /api/upload[/status]` | Bearer | 이어 올리기(offset이 맞지 않으면 409와 현재 크기) |
| `GET /api/stream` | 세션 | SSE 실시간 |
| `GET /api/state` `/api/car` `/api/stats` `/api/days` | 세션 | 상태·내 차·통계·날짜 목록 |
| `GET /api/trips?day=` `/api/track?day=` `?trip=` `?from=&to=` | 세션 | 주행·궤적 |
| `GET /api/clips?day=&kind=` `/api/clipgps/<이름>` | 세션 | 클립(전·후방 묶음)·클립 구간 위치 |
| `GET /api/alerts` · `GET/POST/DELETE /api/geofences` | 세션 | 알림·지오펜스 |
| `POST /api/cmd {cgi, params}` | 세션 | 원격 명령(폰의 허용 목록 안에서만) |
| `GET /hls/{cam,cam2}/index.m3u8` | 세션 | 라이브 |

## 5. 개발·테스트

```bash
cd server && npm ci
PORT=8099 AGENT_TOKEN=agenttok VIEW_PASS=viewpass DATA_DIR=/tmp/dp NTFY_URL=http://127.0.0.1:8098/t PHONE_OFFLINE_ALERT_S=2 node --no-warnings server.js &
node test/e2e.js .      # 터널·업로드·원격 명령
node test/e2e2.js .     # 로그인·주행 분할·지오펜스·알림·썸네일·주차·오프라인 버퍼·보존
```

## 참고 자료

- alu.dog — 70mai 앱 리버스 엔지니어링(A500S): 페어링·서명·파일 목록
- github.com/davewins/70mai-dashcam-sync — A800SE의 무인증 HTTP 경로, GPS 로그로 클립 찾기
- github.com/XuZhen86/70MaiM300Toolbox — 공식 앱 명령 목록(HisiCommand.java)
- github.com/trunone/70mai_file_protocaol — Kotlin 구현, 카메라 망 소켓 바인딩
- github.com/lorenzo-deluca/70maiclient — 정품 4G 원격 라이브는 TUTK P2P 사용(이 프로젝트는 쓰지 않음)
- GPXSee `txtparser.cpp`, PyPI `dashcam-gpx-converter` — GPS 로그 필드
- dashcamtalk.com — A810은 Novatek NT98529 기반
