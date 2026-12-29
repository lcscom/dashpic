#!/bin/bash
# 서버 통합 테스트 전체(로컬·CI 공통). 각 묶음은 자기 데이터 폴더·포트로 서버를 따로 띄운다.
# 사용: bash test/run-all.sh   (server 폴더에서, node 22 + ffmpeg 필요)
cd "$(dirname "$0")/.." || exit 2
export PORT=8199 RTSP_TUNNEL_PORT=18654 HTTP_TUNNEL_PORT=18180 CAM_PORT=15654 NTFY_PORT=8198
T=$(mktemp -d)
stop() { pkill -f "node --no-warnings server.js #e2e" 2>/dev/null; sleep 0.5; }
start() { rm -rf "$T/$1"; (env "${@:2}" DATA_DIR="$T/$1" MEDIAMTX_API=http://127.0.0.1:1 node --no-warnings server.js '#e2e' > "$T/$1.log" 2>&1 &); sleep 1.2; }
FAIL=0
run() { local name=$1; shift; if timeout 300 "$@"; then echo "== $name 통과"; else echo "== $name 실패"; FAIL=1; fi; }

start dp AGENT_TOKEN=agenttok VIEW_PASS=viewpass NTFY_URL=http://127.0.0.1:8198/t PHONE_OFFLINE_ALERT_S=2
run e2e2 node test/e2e2.js .
run e2e node test/e2e.js .
stop
for n in 3 5 6 7 8 9; do
  [ -f "test/e2e$n.js" ] || continue
  start "dp$n"
  run "e2e$n" env DATA_DIR="$T/dp$n" node test/e2e$n.js .
  stop
done
run e2e4 env E2E4_PORT=8299 E2E4_DATA="$T/dp4" node test/e2e4.js .
run e2e10 env E2E10_PORT=8399 E2E10_DATA="$T/dp10" node test/e2e10.js .     # 5차: 검증표·예산·2단계 인증·외부 사본·계층화·차량 여러 대·운행기록부
run e2e-tesla env TS_PORT=8599 TS_DATA="$T/ts" node test/e2e-tesla.js .     # 테슬라 연동(가짜 테슬라 서버)
run ui-smoke env UI_PORT=8499 UI_DATA="$T/ui" node test/ui-smoke.js .       # 실제 크롬으로 화면 오류(없으면 건너뜀)
mkdir -p "$T/rt" && run retention node --no-warnings test/retention.js "$T/rt"
mkdir -p "$T/vu" && run vision-unit node --no-warnings test/vision-unit.js "$T/vu"   # 인식 결과: 경계 중복·내 차·따라오는 차·충격 알림·보존
mkdir -p "$T/fu" && run frames-unit node --no-warnings test/frames-unit.js "$T/fu"   # 1초 사진: 원래 크기·1초 간격·폴더·보존·재연결
mkdir -p "$T/su" && run scene-unit node --no-warnings test/scene-unit.js "$T/su"   # 장면 분석(헤이홈 방식): 이벤트·확정·AI·요약·타임랩스
run guard-unit node --no-warnings test/guard-unit.js   # 안정화: 디스크 비상 정리·파이프라인 점검 알림
mkdir -p "$T/hu" && run highlight-unit node --no-warnings test/highlight-unit.js "$T/hu"   # 하이라이트: 순간 모으기·조각 이어 붙이기
mkdir -p "$T/mu" && run more-unit node --no-warnings test/more-unit.js "$T/mu"   # 추가 기능 10종
run tesla-wire-unit node --no-warnings test/tesla-wire-unit.js   # 테슬라 스트리밍 규격·서명(공식 값과 대조)
run tesla-cmd-unit node --no-warnings test/tesla-cmd-unit.js   # 테슬라 차 명령 서명(공개 라이브러리 값과 대조)·재시도·깨우기
run insight-unit node --no-warnings test/insight-unit.js   # 3D 지도 자료·3D 길·합친 값·테슬라 변화
run road-unit node --no-warnings test/road-unit.js   # 단속·구간단속·경로 엔진
run e2e-road env RD_PORT=8699 RD_DATA="$T/rd" node test/e2e-road.js .   # 주행 안내 전체(가짜 공공데이터·TMAP·날씨)와 차 화면
run e2e-scan env SC_PORT=8697 SC_DATA="$T/sc" node test/e2e-scan.js .   # 3D 복원: 영상 모으기·작업자·올리기·자동·화면
run btsnoop-unit node --no-warnings test/btsnoop-unit.js   # 블루투스 켜는 명령 학습기
mkdir -p "$T/m2u" && run more2-unit node --no-warnings test/more2-unit.js "$T/m2u"   # 추가 기능 10종(2)
run ext-unit node --no-warnings test/ext-unit.js   # 외부 앱 연동(내부망): 키·대역·RTSP 인증·사진·MJPEG 공유
mkdir -p "$T/entu" && run ent-unit node --no-warnings test/ent-unit.js "$T/entu"   # 엔터프라이즈 운영
[ $FAIL = 0 ] || { echo "---- 실패한 묶음의 서버 로그(끝부분) ----"; tail -n 40 "$T"/*.log; }
rm -rf "$T"
exit $FAIL
