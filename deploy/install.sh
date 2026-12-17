#!/usr/bin/env bash
# 대시픽 서버 원클릭 설치 (Ubuntu 22.04/24.04, Debian 12)
#
#   curl -fsSL https://raw.githubusercontent.com/lcscom/dashpic/main/deploy/install.sh | sudo bash
#   curl -fsSL https://raw.githubusercontent.com/lcscom/dashpic/main/deploy/install.sh | sudo bash -s -- --cf-token eyJ...
#
# 하는 일: 필수 패키지·Docker 설치 → 저장소 받기(/opt/dashpic/src) → 비밀값 자동 생성(.env)
#         → Cloudflare 터널 토큰 입력(없으면 묻기) → 빌드·기동 → 헬스체크 → 'dashpic' 관리 명령 설치
#         → 웹 로그인 정보와 폰 앱 설정 QR 출력
# 다시 실행하면 코드만 최신으로 갱신하고 .env·data는 그대로 둔다.
set -Eeuo pipefail

REPO="${DASHPIC_REPO:-https://github.com/lcscom/dashpic.git}"
BRANCH="${DASHPIC_BRANCH:-main}"
DOMAIN="${DASHPIC_DOMAIN:-dashpic.withpic.app}"
ROOT=/opt/dashpic
CF_TOKEN="${CF_TUNNEL_TOKEN:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --cf-token) CF_TOKEN="$2"; shift 2 ;;
    --domain) DOMAIN="$2"; shift 2 ;;
    --branch) BRANCH="$2"; shift 2 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "알 수 없는 옵션: $1"; exit 1 ;;
  esac
done

c_ok() { printf '\033[32m✔\033[0m %s\n' "$*"; }
c_step() { printf '\n\033[1;34m▶ %s\033[0m\n' "$*"; }
c_warn() { printf '\033[33m! %s\033[0m\n' "$*"; }
die() { printf '\033[31m✘ %s\033[0m\n' "$*" >&2; exit 1; }
trap 'die "설치 중 오류(줄 $LINENO). 위 메시지를 확인하세요."' ERR

[ "$(id -u)" -eq 0 ] || die "root 권한이 필요합니다: curl ... | sudo bash"
command -v apt-get >/dev/null || die "apt 기반 배포판(Ubuntu/Debian)만 지원합니다"

c_step "1/7 필수 패키지"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl git openssl qrencode >/dev/null
c_ok "curl git openssl qrencode"

c_step "2/7 Docker"
if ! command -v docker >/dev/null; then
  curl -fsSL https://get.docker.com | sh >/dev/null
fi
systemctl enable --now docker >/dev/null 2>&1 || true
docker compose version >/dev/null 2>&1 || die "docker compose 플러그인이 없습니다"
c_ok "$(docker --version)"

c_step "3/7 코드 받기 ($REPO@$BRANCH)"
mkdir -p "$ROOT"
if [ -d "$ROOT/src/.git" ]; then
  git -C "$ROOT/src" fetch -q --depth 1 origin "$BRANCH"
  git -C "$ROOT/src" reset -q --hard "origin/$BRANCH"
else
  git clone -q --depth 1 -b "$BRANCH" "$REPO" "$ROOT/src"
fi
c_ok "$(git -C "$ROOT/src" log -1 --format='%h %s')"

c_step "4/7 설정(.env)"
ENV="$ROOT/.env"
if [ ! -f "$ENV" ]; then
  cp "$ROOT/src/server/.env.example" "$ENV"
  sed -i "s#^AGENT_TOKEN=.*#AGENT_TOKEN=$(openssl rand -hex 24)#" "$ENV"
  sed -i "s#^VIEW_PASS=.*#VIEW_PASS=$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-16)#" "$ENV"
  echo "SESSION_SECRET=$(openssl rand -hex 32)" >> "$ENV"
  c_ok "비밀값 생성"
else
  c_ok "기존 설정 유지"
fi
setenv() { if grep -q "^$1=" "$ENV"; then sed -i "s#^$1=.*#$1=$2#" "$ENV"; else echo "$1=$2" >> "$ENV"; fi; }
getenv() { grep -E "^$1=" "$ENV" | tail -1 | cut -d= -f2-; }
setenv PUBLIC_URL "https://$DOMAIN"
chmod 600 "$ENV"

c_step "5/7 Cloudflare 터널"
[ -n "$CF_TOKEN" ] || CF_TOKEN="$(getenv CF_TUNNEL_TOKEN)"
if [ -z "$CF_TOKEN" ] && [ -r /dev/tty ]; then
  echo "Cloudflare Zero Trust → Networks → Tunnels → Create tunnel(cloudflared) → 토큰을 붙여넣으세요."
  echo "Public Hostname: $DOMAIN → HTTP / hub:8080   (Enter만 누르면 터널 없이 로컬로만 실행)"
  read -r -p "터널 토큰: " CF_TOKEN </dev/tty || true
fi
if [ -n "$CF_TOKEN" ]; then
  setenv CF_TUNNEL_TOKEN "$CF_TOKEN"
  setenv COMPOSE_PROFILES tunnel
  c_ok "터널 사용"
else
  setenv COMPOSE_PROFILES ""
  c_warn "터널 없이 실행(VM 안에서만 http://127.0.0.1:8080). 나중에: sudo dashpic tunnel <토큰>"
fi

c_step "6/7 빌드·기동"
SRV="$ROOT/src/server"
ln -sfn "$ENV" "$SRV/.env"
mkdir -p "$ROOT/data"
ln -sfn "$ROOT/data" "$SRV/data"
( cd "$SRV" && docker compose up -d --build --remove-orphans )
for _ in $(seq 1 60); do curl -fsS http://127.0.0.1:8080/healthz >/dev/null 2>&1 && break; sleep 1; done
curl -fsS http://127.0.0.1:8080/healthz >/dev/null || die "hub가 응답하지 않습니다: sudo dashpic logs hub"
c_ok "hub 정상"
if [ -n "$CF_TOKEN" ]; then
  ok=""
  for _ in $(seq 1 30); do
    logs="$(cd "$SRV" && docker compose logs cloudflared 2>&1 || true)"
    if grep -q "Registered tunnel connection" <<<"$logs"; then ok=1; break; fi
    sleep 1
  done
  [ -n "$ok" ] && c_ok "Cloudflare 터널 연결" || c_warn "터널 연결 확인 실패: sudo dashpic logs cloudflared"
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "https://$DOMAIN/healthz" || true)
  [ "$code" = "200" ] && c_ok "https://$DOMAIN 응답 확인" || c_warn "https://$DOMAIN 응답 $code — 터널 Public Hostname(→ http://hub:8080)을 확인하세요"
fi

c_step "7/7 관리 명령"
install -m 755 "$ROOT/src/deploy/dashpic" /usr/local/bin/dashpic
c_ok "dashpic (status · logs · update · qr · password · tunnel · backup)"

trap - ERR
AGENT="$(getenv AGENT_TOKEN)"
LINK="dashpic://setup?s=https%3A%2F%2F$DOMAIN&t=$AGENT"
cat <<EOF

────────────────────────────────────────────────────────
 대시픽 설치 완료
   웹      https://$DOMAIN
   아이디  $(getenv VIEW_USER)
   비밀번호 $(getenv VIEW_PASS)

 폰 앱 설정: 아래 QR을 폰 기본 카메라로 찍으면 앱이 열리며 자동 설정됩니다.
 (웹 → 설정 탭에도 같은 QR이 있습니다. 토큰이 들어 있으니 공유 금지)
EOF
qrencode -t ANSIUTF8 -m 2 "$LINK" || echo "$LINK"
echo "────────────────────────────────────────────────────────"
