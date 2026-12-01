# syntax=docker/dockerfile:1
# hub 的 image。hub 不跑 yt-dlp、不用 ffmpeg（那是 worker 的事），只要 Node.js 和 ws。
FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts && npm cache clean --force
COPY bin ./bin
COPY src ./src
# 下載好的檔案放 /data，hub 啟動時會清空
RUN mkdir /data && chown node:node /data
USER node
ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:8080/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "bin/yt-relay.js", "hub"]
