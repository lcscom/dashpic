#!/usr/bin/env bash
# 대시픽 서버 VM 원클릭 설치 (Ubuntu 22.04/24.04)
#   사용: sudo CF_TUNNEL_TOKEN=eyJ... bash deploy/install.sh
#   - Docker 설치 → /opt/dashpic 로 배포 → 토큰 자동 생성 → compose 기동
#   - 다시 실행하면 코드만 갱신하고 기존 .env·data는 유지
set -euo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
DEST=/opt/dashpic

command -v rsync >/dev/null || (apt-get update -y && apt-get install -y rsync)
if ! command -v docker >/dev/null; then
  apt-get update -y && apt-get install -y ca-certificates curl rsync openssl
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker

mkdir -p "$DEST"
rsync -a --delete --exclude data --exclude .env --exclude node_modules "$SRC/server/" "$DEST/"
cd "$DEST"

if [ ! -f .env ]; then
  cp .env.example .env
  sed -i "s#^AGENT_TOKEN=.*#AGENT_TOKEN=$(openssl rand -hex 24)#" .env
  sed -i "s#^VIEW_PASS=.*#VIEW_PASS=$(openssl rand -base64 18 | tr -d '/+=')#" .env
fi
if [ -n "${CF_TUNNEL_TOKEN:-}" ]; then
  sed -i "s#^CF_TUNNEL_TOKEN=.*#CF_TUNNEL_TOKEN=${CF_TUNNEL_TOKEN}#" .env
fi
grep -q '^CF_TUNNEL_TOKEN=.\+' .env || echo "⚠ CF_TUNNEL_TOKEN이 비어 있습니다. $DEST/.env 에 넣고 'docker compose up -d' 하세요."

mkdir -p data
docker compose up -d --build
sleep 3
curl -fsS http://127.0.0.1:8080/healthz && echo
echo "-----------------------------------------------"
echo "웹:          https://dashpic.withpic.app"
grep -E '^(VIEW_USER|VIEW_PASS|AGENT_TOKEN)=' .env
echo "폰 앱 설정 → 서버 주소 https://dashpic.withpic.app / 에이전트 토큰 = 위 AGENT_TOKEN"
