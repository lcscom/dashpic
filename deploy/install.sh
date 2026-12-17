#!/usr/bin/env bash
# 대시픽 서버 원클릭 설치 (Ubuntu 22.04/24.04, Debian 12)
#
#   curl -fsSL https://raw.githubusercontent.com/lcscom/dashpic/main/deploy/install.sh | sudo bash
#
# 서버는 받아서 실행만 한다. 설치는 실행 환경만 준비하고, 나머지는 전부 웹 관리 UI에서:
#   관리자 계정 · Cloudflare 연결(로그인 링크 한 번) · 도메인 · 폰 연결 QR · 알림 · 보존 · 라이브 · 업데이트
# 설치 후에는 호스트 에이전트가 3분마다 GitHub(lcscom/dashpic)를 확인해 서버 변경을 자동 반영한다.
set -Eeuo pipefail

REPO="${DASHPIC_REPO:-https://github.com/lcscom/dashpic.git}"
BRANCH="${DASHPIC_BRANCH:-main}"
ROOT=/opt/dashpic

ok() { printf '\033[32m✔\033[0m %s\n' "$*"; }
step() { printf '\n\033[1;34m▶ %s\033[0m\n' "$*"; }
die() { printf '\033[31m✘ %s\033[0m\n' "$*" >&2; exit 1; }
trap 'die "설치 중 오류(줄 $LINENO). 위 메시지를 확인하세요."' ERR

[ "$(id -u)" -eq 0 ] || die "root 권한이 필요합니다: curl ... | sudo bash"
command -v apt-get >/dev/null || die "apt 기반 배포판(Ubuntu/Debian)만 지원합니다"

step "1/5 기본 패키지"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl git python3 qrencode >/dev/null
ok "curl git python3 qrencode"

step "2/5 Docker · cloudflared"
command -v docker >/dev/null || curl -fsSL https://get.docker.com | sh >/dev/null
systemctl enable --now docker >/dev/null 2>&1 || true
docker compose version >/dev/null 2>&1 || die "docker compose 플러그인이 없습니다"
if ! command -v cloudflared >/dev/null; then
  mkdir -p --mode=0755 /usr/share/keyrings
  curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
  echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' > /etc/apt/sources.list.d/cloudflared.list
  apt-get update -qq && apt-get install -y -qq cloudflared >/dev/null
fi
ok "$(docker --version | cut -d, -f1) · $(cloudflared --version 2>/dev/null | head -1 | cut -d' ' -f1-3)"

step "3/5 코드 ($REPO@$BRANCH)"
mkdir -p "$ROOT/data/control"
if [ -d "$ROOT/src/.git" ]; then
  git -C "$ROOT/src" fetch -q --depth 1 origin "$BRANCH" && git -C "$ROOT/src" reset -q --hard FETCH_HEAD
else
  git clone -q --depth 1 -b "$BRANCH" "$REPO" "$ROOT/src"
fi
ok "$(git -C "$ROOT/src" log -1 --format='%h %s')"

step "4/5 실행"
( cd "$ROOT/src/server" && docker compose up -d --build --remove-orphans )
for _ in $(seq 1 90); do curl -fsS http://127.0.0.1:8080/healthz >/dev/null 2>&1 && break; sleep 1; done
curl -fsS http://127.0.0.1:8080/healthz >/dev/null || die "서버가 응답하지 않습니다: dashpic logs hub"
ok "서버 실행"

step "5/5 자동 업데이트 에이전트"
python3 "$ROOT/src/deploy/agent.py" install
python3 "$ROOT/src/deploy/agent.py" tick >/dev/null 2>&1 || true
ok "3분마다 GitHub 확인 · 관리 UI 요청 실행 · 앱 APK 수신"

trap - ERR
IP="$(hostname -I | awk '{print $1}')"
CODE="$(cat "$ROOT/data/control/setup-code.txt" 2>/dev/null || true)"
echo
echo "────────────────────────────────────────────────────────"
if [ -n "$CODE" ]; then
  echo " 설치 완료. 같은 네트워크의 PC·폰 브라우저에서 여세요:"
  echo
  echo "   http://$IP:8080"
  echo "   설정 코드  $CODE"
  echo
  echo " 관리자 계정을 만든 뒤 관리 탭에서 Cloudflare 연결(로그인 한 번),"
  echo " 폰 앱 QR, 알림 등 모든 설정을 진행합니다."
  qrencode -t ANSIUTF8 -m 2 "http://$IP:8080/setup" 2>/dev/null || true
else
  echo " 업데이트 완료(기존 설정 유지). 관리 UI: http://$IP:8080"
fi
echo " 점검: dashpic status"
echo "────────────────────────────────────────────────────────"
