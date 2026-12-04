# 友见 CMS 运行镜像（无第三方依赖，仅需 Node 22+）
FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data \
    TZ=Asia/Shanghai

WORKDIR /app

COPY package.json ./
COPY server.js ./
COPY lib ./lib
COPY public ./public
COPY scripts ./scripts
COPY deploy ./deploy

RUN mkdir -p /data/uploads && addgroup -S app && adduser -S app -G app && chown -R app:app /data /app

USER app
VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/ >/dev/null || exit 1

CMD ["node", "--no-warnings=ExperimentalWarning", "server.js"]