#!/usr/bin/env bash
# 대시픽 서버 원클릭 설치 (Ubuntu 22.04/24.04, Debian 12)
#
#   curl -fsSL https://raw.githubusercontent.com/lcscom/dashpic/main/deploy/install.sh | sudo bash
#
# 서버는 받아서 실행만 한다. 설치는 실행 환경만 준비하고, 나머지는 전부 웹 관리 UI에서:
#   관리자 계정 · Cloudflare 연결(로그인 링크 한 번) · 도메인 · 폰 연결 QR · 알림 · 보존 · 라이브 · 업데이트
# 설치 후에는 호스트 에이전트가 3분마다 GitHub(lcscom/dashpic)를 확인해 서버 변경을 자동 반영한다
# (새 버전이 헬스체크를 통과하지 못하면 자동으로 이전 버전으로 되돌린다).
#
# 다시 실행해도 안전하다: 데이터(/opt/dashpic/data: DB·영상·설정·비밀값)는 건드리지 않고 코드·실행 환경만 맞춘다.
# 전체를 main 함수로 감싸 두어, 내려받다 끊긴 스크립트가 반쯤 실행되는 일이 없다.
set -Eeuo pipefail

REPO="${DASHPIC_REPO:-https://github.com/lcscom/dashpic.git}"
BRANCH="${DASHPIC_BRANCH:-main}"
ROOT=/opt/dashpic            # docker-compose.yml의 데이터 경로와 같아야 한다
PORT=8080
LOG=/var/log/dashpic-install.log

ok() { printf '\033[32m✔\033[0m %s\n' "$*"; }
warn() { printf '\033[33m! %s\033[0m\n' "$*"; }
step() { printf '\n\033[1;34m▶ %s\033[0m\n' "$*"; }
die() { printf '\033[31m✘ %s\033[0m\n' "$*" >&2; exit 1; }
on_err() {
  local rc=$? line=$1 cmd=$2
  printf '\033[31m✘ 설치 중 오류(줄 %s, 종료코드 %s): %s\033[0m\n' "$line" "$rc" "$cmd" >&2
  printf '  전체 기록: %s  · 다시 실행해도 안전합니다(데이터 유지).\n' "$LOG" >&2
  exit "$rc"
}
APT=(apt-get -o DPkg::Lock::Timeout=300 -qq)   # 첫 부팅 직후 unattended-upgrades가 잠금을 쥐고 있어도 기다린다

preflight() {
  [ "$(id -u)" -eq 0 ] || die "root 권한이 필요합니다: curl ... | sudo bash"
  command -v apt-get >/dev/null || die "apt 기반 배포판(Ubuntu/Debian)만 지원합니다"
  local id="" like="" ver=""
  if [ -r /etc/os-release ]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    id="${ID:-}"; like="${ID_LIKE:-}"; ver="${VERSION_ID:-}"
  fi
  case " $id $like " in
    *" ubuntu "*|*" debian "*) ok "OS: ${PRETTY_NAME:-$id $ver}" ;;
    *) warn "확인되지 않은 배포판(${id:-?}) — Ubuntu 22.04/24.04 · Debian 12 권장, 계속 진행" ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64|aarch64|arm64) ok "아키텍처: $(uname -m)" ;;
    armv7l) warn "armv7: 동작은 하지만 영상 처리 성능이 낮을 수 있습니다" ;;
    *) die "지원하지 않는 CPU 아키텍처: $(uname -m) (x86_64·arm64 지원)" ;;
  esac
  # 8080을 대시픽(docker) 말고 다른 프로그램이 쓰고 있으면 중단(다시 실행 시 우리 컨테이너는 통과)
  if command -v ss >/dev/null; then
    local holders
    holders="$(ss -Hltnp "sport = :$PORT" 2>/dev/null || true)"
    if [ -n "$holders" ] && ! grep -q 'docker-proxy\|dockerd' <<<"$holders"; then
      die "포트 $PORT 을 다른 프로그램이 사용 중입니다: $(grep -o 'users:(([^)]*' <<<"$holders" | head -1 | cut -c9-)"
    fi
  elif (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then
    if ! { command -v docker >/dev/null && [ -n "$(docker ps --filter "publish=$PORT" -q 2>/dev/null || true)" ]; }; then
      die "포트 $PORT 을 다른 프로그램이 사용 중입니다"
    fi
  fi
  mkdir -p "$ROOT"
  local free_mb
  free_mb="$(df -Pm "$ROOT" | awk 'NR==2{print $4}')"
  if [ "${free_mb:-0}" -lt 2048 ]; then die "디스크 여유 공간 부족(${free_mb}MB) — 최소 2GB 필요"; fi
  ok "디스크 여유 ${free_mb}MB"
}

install_packages() {
  step "1/5 기본 패키지"
  export DEBIAN_FRONTEND=noninteractive
  "${APT[@]}" update
  "${APT[@]}" install -y ca-certificates curl git python3 qrencode iproute2 >/dev/null
  ok "curl git python3 qrencode"
}

install_runtime() {
  step "2/5 Docker · cloudflared"
  if ! command -v docker >/dev/null; then
    local tmp
    tmp="$(mktemp)"
    curl -fsSL --retry 3 --max-time 120 https://get.docker.com -o "$tmp"
    sh "$tmp" >/dev/null
    rm -f "$tmp"
  fi
  systemctl enable --now docker >/dev/null 2>&1 || true
  for _ in $(seq 1 30); do docker info >/dev/null 2>&1 && break; sleep 1; done
  docker info >/dev/null 2>&1 || die "docker 데몬이 시작되지 않습니다: journalctl -u docker"
  docker compose version >/dev/null 2>&1 || "${APT[@]}" install -y docker-compose-plugin >/dev/null 2>&1 || true
  docker compose version >/dev/null 2>&1 || die "docker compose 플러그인이 없습니다"
  if ! command -v cloudflared >/dev/null; then
    install -d -m 0755 /usr/share/keyrings
    curl -fsSL --retry 3 --max-time 60 https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
    echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' > /etc/apt/sources.list.d/cloudflared.list
    "${APT[@]}" update && "${APT[@]}" install -y cloudflared >/dev/null
  fi
  ok "$(docker --version | cut -d, -f1) · $(cloudflared --version 2>/dev/null | head -1 | cut -d' ' -f1-3)"
}

fetch_code() {
  step "3/5 코드 ($REPO@$BRANCH)"
  mkdir -p "$ROOT/data/control" "$ROOT/data/rec"
  chown 1000:1000 "$ROOT/data/rec" 2>/dev/null || true   # 서버 녹화(MediaMTX가 1000으로 씀)
  local src="$ROOT/src"
  if [ -d "$src/.git" ] && git -C "$src" rev-parse -q --verify 'HEAD^{commit}' >/dev/null 2>&1 \
     && git -C "$src" fetch -q --depth 1 --no-tags origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"; then
    git -C "$src" reset -q --hard "refs/remotes/origin/$BRANCH"
    git -C "$src" clean -q -fd
  else
    # 처음 설치이거나 저장소가 망가진 경우: 새로 받은 뒤 교체(받기 실패 시 기존 것 유지)
    rm -rf "$src.new"
    git clone -q --depth 1 -b "$BRANCH" "$REPO" "$src.new"
    if [ -e "$src" ]; then rm -rf "$src.old"; mv "$src" "$src.old"; fi
    mv "$src.new" "$src"
    rm -rf "$src.old"
  fi
  ok "$(git -C "$src" log -1 --format='%h %s')"
}

start_server() {
  step "4/5 실행"
  # 먼저 빌드한다. 다시 실행(업데이트)하는 경우 빌드가 실패해도 기존 컨테이너는 계속 동작한다.
  # 차 여러 대(관리 → 차량)를 쓰고 있으면 그 차들의 compose도 함께(빠뜨리면 --remove-orphans가 지운다)
  local files=(-f docker-compose.yml)
  [ -f "$ROOT/data/control/cars.compose.yml" ] && files+=(-f "$ROOT/data/control/cars.compose.yml")
  ( cd "$ROOT/src/server" && docker compose "${files[@]}" build && docker compose "${files[@]}" up -d --remove-orphans )
  local i
  for i in $(seq 1 120); do curl -fsS --max-time 3 "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 && break; sleep 1; done
  curl -fsS --max-time 5 "http://127.0.0.1:$PORT/healthz" >/dev/null || die "서버가 응답하지 않습니다: dashpic logs hub"
  ok "서버 실행 (${i}초)"
}

install_agent() {
  step "5/5 자동 업데이트 에이전트"
  python3 "$ROOT/src/deploy/agent.py" install
  python3 "$ROOT/bin/agent.py" mark-good || true
  timeout 900 python3 "$ROOT/bin/agent.py" tick >/dev/null 2>&1 || true
  ok "3분마다 GitHub 확인 · 실패 시 자동 롤백 · 관리 UI 요청 실행 · 앱 APK 수신"
}

summary() {
  local ip code
  ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  code="$(cat "$ROOT/data/control/setup-code.txt" 2>/dev/null || true)"
  echo
  echo "────────────────────────────────────────────────────────"
  if [ -n "$code" ]; then
    echo " 설치 완료. 같은 네트워크의 PC·폰 브라우저에서 여세요:"
    echo
    echo "   http://${ip:-<이 VM의 IP>}:$PORT"
    echo "   설정 코드  $code"
    echo
    echo " 관리자 계정을 만든 뒤 관리 탭에서 Cloudflare 연결(로그인 한 번),"
    echo " 폰 앱 QR, 알림 등 모든 설정을 진행합니다."
    qrencode -t ANSIUTF8 -m 2 "http://$ip:$PORT/setup" 2>/dev/null || true
  else
    echo " 업데이트 완료(기존 설정 유지). 관리 UI: http://${ip:-<이 VM의 IP>}:$PORT"
  fi
  echo " 점검: dashpic status"
  echo "────────────────────────────────────────────────────────"
}

main() {
  if [ "$(id -u)" -eq 0 ]; then
    touch "$LOG" && chmod 600 "$LOG"
    exec > >(tee -a "$LOG") 2>&1
    echo "=== $(date '+%F %T') 대시픽 설치 시작 ==="
  fi
  trap 'on_err "$LINENO" "$BASH_COMMAND"' ERR
  preflight
  install_packages
  install_runtime
  fetch_code
  start_server
  install_agent
  trap - ERR
  summary
}

main "$@"
