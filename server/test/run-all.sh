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
mkdir -p "$T/rt" && run retention node --no-warnings test/retention.js "$T/rt"
[ $FAIL = 0 ] || { echo "---- 실패한 묶음의 서버 로그(끝부분) ----"; tail -n 40 "$T"/*.log; }
rm -rf "$T"
exit $FAIL
