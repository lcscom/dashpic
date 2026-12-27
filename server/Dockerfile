# 대시픽 허브 이미지
#  - 의존성 레이어를 먼저 두어 코드만 바뀐 업데이트는 npm ci를 다시 하지 않는다(빌드 시간·네트워크 실패 위험 감소)
#  - 실행은 node(비root) 사용자. 기존 설치의 /opt/dashpic/data는 root 소유이므로 시작 시 entrypoint가
#    소유자만 맞춘 뒤 권한을 내린다. 맞출 수 없는 저장소(NFS root_squash 등)면 경고 후 root로 계속 실행한다
#    (서비스가 멈추는 것보다 낫다). 강제로 root 실행: 환경변수 DASHPIC_RUN_AS_ROOT=1
FROM node:22-alpine

RUN apk add --no-cache ffmpeg tzdata su-exec font-dejavu openssl \
 && printf '%s\n' \
    '#!/bin/sh' \
    'set -e' \
    'D="${DATA_DIR:-/data}"' \
    'if [ "$(id -u)" = 0 ] && [ "${DASHPIC_RUN_AS_ROOT:-0}" != 1 ]; then' \
    '  mkdir -p "$D"' \
    '  find "$D" -xdev \( ! -user node -o ! -group node \) -exec chown -h node:node {} + 2>/dev/null || true' \
    '  if su-exec node sh -c "touch \"$D/.wtest\" && rm -f \"$D/.wtest\"" 2>/dev/null; then exec su-exec node "$@"; fi' \
    '  echo "[entrypoint] 경고: $D 에 node 사용자로 쓸 수 없어 root로 실행합니다" >&2' \
    'fi' \
    'exec "$@"' > /usr/local/bin/dashpic-entrypoint \
 && chmod 0755 /usr/local/bin/dashpic-entrypoint

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
 && npm cache clean --force
COPY server.js ./
COPY src ./src
COPY public ./public

ENV DATA_DIR=/data TZ=Asia/Seoul NODE_ENV=production
EXPOSE 8080 8449
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD wget -q -O /dev/null -T 4 http://127.0.0.1:8080/healthz || exit 1
ENTRYPOINT ["/usr/local/bin/dashpic-entrypoint"]
CMD ["node", "--no-warnings=ExperimentalWarning", "server.js"]
