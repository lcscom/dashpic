FROM node:22-alpine
RUN apk add --no-cache ffmpeg tzdata
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js ./
COPY src ./src
COPY public ./public
ENV DATA_DIR=/data TZ=Asia/Seoul NODE_ENV=production
EXPOSE 8080
CMD ["node", "--no-warnings=ExperimentalWarning", "server.js"]
