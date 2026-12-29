# syntax=docker/dockerfile:1

###############################################################################
# openlist-hls-carousel
# Node.js 零第三方依赖；ffmpeg 用于把源视频切成 HLS 分片
###############################################################################
FROM node:22-alpine

LABEL org.opencontainers.image.title="openlist-hls-carousel" \
      org.opencontainers.image.description="OpenList/115 直链 HLS 伪直播：VLC 单地址轮播，媒体流量直连 115" \
      org.opencontainers.image.source="https://github.com/luvhx/openlist-hls-carousel" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    PORT=8080 \
    CATALOG_PATH=/data/catalog.json

# tini 负责信号处理；ffmpeg 供 ingest 使用（媒体播放本身不经过容器）
RUN apk add --no-cache ffmpeg tini

WORKDIR /app

COPY package.json ./
COPY src ./src

EXPOSE 8080
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "src/index.js"]
