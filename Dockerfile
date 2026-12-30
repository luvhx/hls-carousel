# syntax=docker/dockerfile:1

###############################################################################
# hls-carousel
# Node.js 零第三方依赖；ffmpeg 用于把源视频切成 HLS 分片
###############################################################################
FROM node:22-alpine

LABEL org.opencontainers.image.title="hls-carousel" \
      org.opencontainers.image.description="通用 HLS 伪直播轮播：任意直链存储上的视频，VLC/IPTV 单地址或多频道观看，媒体流量不经过服务端" \
      org.opencontainers.image.source="https://github.com/luvhx/hls-carousel" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    PORT=7811 \
    CATALOG_PATH=/data/catalog.json

# tini 负责信号处理；ffmpeg 供 ingest 使用（媒体播放本身不经过容器）
RUN apk add --no-cache ffmpeg tini

WORKDIR /app

COPY package.json ./
COPY src ./src

EXPOSE 7811
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||7811)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "src/index.js"]
