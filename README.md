# OpenList HLS Carousel

[![build](https://github.com/luvhx/openlist-hls-carousel/actions/workflows/build.yml/badge.svg)](https://github.com/luvhx/openlist-hls-carousel/actions/workflows/build.yml)

把 115 网盘（通过 OpenList 挂载）里的视频变成一条 **24/7 的 HLS 伪直播频道**。
VLC、Kodi、IPTV 等播放器只需要打开一个 `live.m3u8` 地址，所有观众按服务器时间看当前节目；播放时视频分片由 OpenList `/d/` 302 到 115，**媒体字节不经过本服务**。

```
VLC ── GET /live.m3u8 ──────────────> channel（本服务，只返回几 KB 的节目单）
VLC ── GET /d/hls/.../seg_00001.ts ─> OpenList ── 302 ──> 115 CDN ──> VLC
                                              ▲
                          ingest 一次性把源视频切成 .ts 上传到这里
```

本服务本身不转发视频字节，只做两件事：

1. `ingest` 调用 ffmpeg 把源视频切成 HLS 分片，通过 OpenList API 上传回 115；
2. `channel` 按服务器时钟动态生成 live m3u8，分片 URL 指向 115/OpenList。

## 特性

| 能力 | 说明 |
| --- | --- |
| VLC 单地址轮播 | 一个 `http://host:8080/live.m3u8`，所有播放器按同一时间轴观看 |
| 流量直连 115 | 分片 URL 由 OpenList 302 到 115；本服务不代理视频 |
| 动态时间轴 | 按 wall clock 计算当前分片，循环播放；不会写 `EXT-X-ENDLIST` |
| 自动边界处理 | 不同视频之间、循环回到片头时自动插入 `EXT-X-DISCONTINUITY` |
| 两种取链模式 | `openlist` 直接 302；`redirect` 由本服务换链并缓存 115 直链 |
| 自动扫描 | 本地目录或 OpenList 目录；按路径排序 |
| 零 npm 依赖 | Node.js 原生模块，无需 `npm install` |
| Docker Compose | `channel` 常驻 + `ingest` 一次性工具 |
| 多架构镜像 | GitHub Actions 构建 amd64/arm64 并推送到 GHCR |
| 目录热加载 | `catalog.json` 更新后自动加载，无需重启 channel |

## 为什么必须预切片

115 只存原始视频，不能按 HLS 时间轴即时切片。要让 VLC 拿到“一个直播频道地址”，必须有人把视频
变成可分片访问的 HLS 资源；又因为要求媒体直连 115，所以分片必须提前上传到 115。

`ingest` 是**一次性、可以离线运行**的预处理步骤。直播播放阶段，115 只负责把分片字节发给播放器，
本服务和 OpenList 只处理 302/节目单。

代价是 115 里会额外占用一份 HLS 分片存储（与源视频大致相当，取决于 `HLS_TIME` 和编码方式）。
确认频道工作正常后，如果不再需要源视频，可以自行决定是否删除原文件。

## 快速开始

### 1. 准备 OpenList

- OpenList 已挂载 115，且目标存储的 **302 直连开启**（关闭网页代理）。
- 确认 `GET /d/...` 返回 `302 Location: 115...`，而不是 200 或 `/p/`：

```bash
curl -sI -A 'VLC/3.0.20 LibVLC/3.0.20' 'http://OPENLIST/d/某个视频.mp4'
# 期望：HTTP/1.1 302 ... Location: https://...115...
```

- 在 OpenList 后台取得 API 令牌（设置 → 令牌），或准备用户名/密码。
- 记下 VLC 能访问到的 OpenList 地址，例如 `http://192.168.1.10:5244`。
- `ingest` 需要对目标路径有写入权限。

> 115 直链通常绑定获取时的 User-Agent；OpenList 当前 115 驱动会把请求里的 UA 传给 115。
> 因此 VLC 默认 UA 通常可以直接播放，详见下面的 [115 直链与 UA](#115-直链与-ua)。

### 2. 配置

```bash
git clone https://github.com/luvhx/openlist-hls-carousel.git
cd openlist-hls-carousel
cp .env.example .env
```

编辑 `.env`，至少填写：

```dotenv
OPENLIST_PUBLIC_BASE=http://192.168.1.10:5244
OPENLIST_URL=http://192.168.1.10:5244
OPENLIST_TOKEN=你的 OpenList API 令牌
```

> `OPENLIST_PUBLIC_BASE` 是**播放器**访问 OpenList 的地址，必须让 VLC 能访问。
> `OPENLIST_URL` 是**本服务/ingest** 在容器内访问 OpenList 的地址；OpenList 跑在另一台机器或另一个
> Compose 网络时，填其内网 IP/域名，不要填 `127.0.0.1`。
> 如果 OpenList 和本服务在同一个域名下，`OPENLIST_PUBLIC_BASE` 也可以写成根相对路径，如 `/openlist`。

### 3. 生成并上传 HLS 分片

**方式 A：源视频在本地**

把视频放进 `./media/`（按文件名排序），然后：

```bash
docker compose --profile tools run --rm ingest
```

默认扫描 `/media`（即 `./media`），上传到 OpenList 的 `/hls/channel`，并写入 `./data/catalog.json`。

**方式 B：直接从 OpenList 读取源视频**

```bash
docker compose --profile tools run --rm ingest --openlist-input /115/videos
```

`ingest` 会先通过 OpenList 把源文件读到临时目录，切片后再上传到 115。**这一步会经过 OpenList**，
但只在预处理时发生一次；播放时的分片流量仍然由 VLC 直接访问 115。

常用参数：

```bash
# 每 10 秒一个分片（默认），上传并发 4
docker compose --profile tools run --rm ingest --hls-time 10 --concurrency 4

# 源文件无法直接复制封装时，自动改用 H.264/AAC 重新编码
docker compose --profile tools run --rm ingest --fallback-transcode

# 自定义频道名 / 起点
docker compose --profile tools run --rm ingest \
  --channel-name "综合频道" --epoch 2026-01-01T00:00:00Z
```

`ingest` 的完整选项见 `docker compose --profile tools run --rm ingest --help`。

### 4. 启动频道

```bash
docker compose up -d
```

镜像默认使用 GHCR 的 `ghcr.io/luvhx/openlist-hls-carousel:latest`（amd64/arm64）。
想本地构建：

```bash
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
# 同样可用 -f ... 组合运行 ingest
docker compose -f docker-compose.yml -f docker-compose.build.yml --profile tools run --rm ingest
```

### 5. 用 VLC 播放

```bash
vlc http://<宿主机>:8080/live.m3u8
```

或在 VLC 菜单选择“媒体 → 打开网络串流”，Kodi 里添加网络源，IPTV 播放器里填这个 m3u8 地址。

用 ffmpeg 快速验证（等价于播放器拉流）：

```bash
ffmpeg -hide_banner -i http://<宿主机>:8080/live.m3u8 -t 10 -f null -
```

浏览器打开 `http://<宿主机>:8080/` 可以看到当前节目、分片序号和可复制的频道地址。

> 如果 `VLC` 打开后 403，请先看 [115 直链与 UA](#115-直链与-ua)。

## 更新节目

重新运行 `ingest` 即可覆盖上传并原子替换 `data/catalog.json`，`channel` 会自动发现文件变化。

- 只有**相同的源文件集合和相同 `epoch`** 时，时间轴才保持连续；增删视频或改变顺序后，分片序号会变化。
  为拿到一致的时间体验，建议更新节目后让播放器重新打开一次频道。
- `ingest` 默认沿用已有 catalog 的 `epoch`（这样单纯重复运行不会重置时间轴）。
  想强制重新开始，传 `--epoch`。
- 旧的分片文件**不会自动删除**。确认新目录工作正常后，可以在 OpenList 中手动清理 `/hls/channel`
  下不再引用的旧视频目录。

## 配置项

所有配置都通过 `.env` 注入，`channel` 和 `ingest` 共用同一份。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `APP_PORT` | `8080` | 宿主机端口 |
| `TZ` | `Asia/Shanghai` | 容器时区 |
| `IMAGE` | `ghcr.io/luvhx/openlist-hls-carousel:latest` | 镜像地址 |
| `CATALOG_PATH` | `/data/catalog.json` | catalog 文件位置（容器内） |
| `HLS_WINDOW` | `3` | live m3u8 保留最近几个分片（2~20） |
| `SEGMENT_MODE` | `openlist` | `openlist` 或 `redirect` |
| `OPENLIST_PUBLIC_BASE` | 无 | openlist 模式必填；播放器访问 OpenList 的地址 |
| `OPENLIST_URL` | 无 | OpenList API 地址（ingest / redirect 模式） |
| `OPENLIST_TOKEN` | 无 | OpenList API 令牌 |
| `OPENLIST_USERNAME` / `OPENLIST_PASSWORD` | 无 | 不填 Token 时用账号密码自动登录 |
| `OPENLIST_USER_AGENT` | `openlist-hls-carousel/1.0` | 调用 OpenList API 的 UA |
| `INCLUDE_PROGRAM_DATE_TIME` | `true` | 是否在 m3u8 写 `EXT-X-PROGRAM-DATE-TIME` |
| `SEGMENT_LINK_TTL` | `300` | redirect 模式 115 直链缓存秒数；会尊重链接自身的 `t/exp` |
| `INGEST_INPUT` | `/media` | 本地源视频目录（容器内） |
| `INGEST_OPENLIST_INPUT` | 无 | OpenList 源目录；设置后代替本地输入 |
| `INGEST_DEST` | `/hls/channel` | 分片在 OpenList/115 中的目录 |
| `HLS_TIME` | `10` | 目标分片时长（秒） |
| `INGEST_CONCURRENCY` | `4` | 分片上传并发（1~16） |
| `CHANNEL_NAME` | `OpenList Live` | 频道名 |
| `CHANNEL_EPOCH` | 首次为当前时间 | 时间轴起点（ISO 时间） |
| `INGEST_TRANSCODE` | `false` | 强制重新编码为 H.264/AAC |
| `INGEST_FALLBACK_TRANSCODE` | `false` | 直接复制失败时自动重新编码 |

`catalog.json` 也可以手写：

```json
{
  "version": 1,
  "channelName": "OpenList Live",
  "epoch": "2026-01-01T00:00:00.000Z",
  "segments": [
    { "path": "/hls/channel/video-abcd/seg_00000.ts", "duration": 10.0,
      "video": "video-abcd", "title": "Episode 1" }
  ]
}
```

### 两种取链模式

**`openlist`（默认）**

```text
m3u8 里的分片 URL = {OPENLIST_PUBLIC_BASE}/d{encodedPath}
```

VLC 直接请求 OpenList 的 `/d/`，OpenList 返回 302 到 115。OpenList 必须允许匿名访问 `/d/`，
或者至少没有开启签名校验。本服务完全不需要 OpenList 令牌即可运行。

**`redirect`**

```text
m3u8 里的分片 URL = s/<id>.ts
GET s/<id>.ts -> 本服务用请求方的 User-Agent 调 OpenList /api/fs/get
               -> 302 到 115 直链
```

适用于：

- OpenList 开启了 `SignAll` / 存储签名，`/d/` 需要 `?sign=`；
- 不想在 m3u8 里暴露 OpenList 路径；
- 希望通过缓存减少 115 换链次数（按 `(分片路径, User-Agent)` 缓存，解析 115 的 `t` 过期时间并在到期前 60 秒失效）。

开启方式：

```dotenv
SEGMENT_MODE=redirect
OPENLIST_URL=http://openlist:5244
OPENLIST_TOKEN=...
```

仍然只有 302 经过本服务，视频字节由 VLC 从 115 直接读取。

## 115 直链与 UA

115 的下载链接通常绑定获取它时的 **User-Agent**，换一个 UA 去访问可能 403。
这也是为什么本项目在 `redirect` 模式下要转发播放器的 UA，并按 UA 分别缓存。

常见现象与处理：

1. **VLC 403，但浏览器/curl 正常**
   - 检查 OpenList 前面的反向代理是否改写了 `User-Agent`（Nginx/Caddy 默认会保留）。
   - 如果 OpenList 的 115 驱动被配置成固定 UA，让 VLC 使用同一个 UA：

     ```bash
     vlc --http-user-agent='与OpenList获取直链时一致的UA' http://<host>:8080/live.m3u8
     ```

   - 也可以先用 curl 验证 UA 绑定：

     ```bash
     curl -sI -A 'VLC/3.0.20 LibVLC/3.0.20' 'http://OPENLIST/d/...'
     curl -sI -A '另一个UA' '<上一步的 Location>'
     ```

2. **115 返回的直链带 `f=3`**
   - 115 直链的 `f` 参数表示需要哪些请求头：`f=1` 只需要 UA；`f=3` 还需要获取直链时 115 响应里的 Cookie。
   - 纯 302 链路（OpenList 直接 302，或本服务 302）无法把 Cookie 带到 115 CDN。如果你的 OpenList 配置返回的是 `f=3`，
     需要改为代理播放（会让媒体经过 OpenList），或使用会返回 `f=1` 链路的接口。请先用实际链接确认自己的环境。

3. **OpenList 签名 / 密码**
   - 使用 `SEGMENT_MODE=redirect`，本服务通过 `/api/fs/get` 换链，不需要把 OpenList 的 `/d/` 公开。

4. **链接过期**
   - 115 直链带 `t`（过期时间）参数；`redirect` 模式已识别并在到期前 60 秒停止缓存。
   - `openlist` 模式每个分片请求都会重新 302，通常不会遇到长链接过期的问题。

## 播放与同步说明

- 这是 **HLS 伪直播**，不是 RTMP 真直播：没有推流机，所有分片都是事先上传好的。
- 服务器用 wall clock 计算当前分片，播放器从当前 live 窗口里开始播放。不同播放器对 live edge 的处理不同，
  通常会有 **1~2 个分片**的启动差异；不是帧级同步。
  分片越小（`HLS_TIME` 越小），加入越快，但 115 文件数和换链次数越多。
- 时间轴完全依赖服务器时钟；请确保运行 `channel` 的机器/容器时间准确（NTP）。
- `HLS_WINDOW` 控制窗口大小。默认 3；窗口越大启动越稳，但观众之间的启动差异可能越大。
- 一个视频结束到下个视频开始之间，m3u8 会插入 `EXT-X-DISCONTINUITY`；不同编码/分辨率混排时，个别播放器可能有一次短暂花屏。
- 浏览器里的 `hls.js` **不能**直接使用：115 CDN 不返回 CORS 头，浏览器 XHR 会被拦。
  原生 VLC / Kodi / ffmpeg / ExoPlayer / IPTV 播放器不受这个限制。
- 需要 `#EXT-X-PROGRAM-DATE-TIME` 帮助播放器识别直播时间，默认开启；可通过 `INCLUDE_PROGRAM_DATE_TIME=false` 关闭。

## 规模与 115 风控

- `openlist` 模式下，每个观众每播放一个分片都会触发一次 OpenList → 115 的换链 API 请求。
  观众多或分片短时，115 API 压力会明显增大。可以：
  - 增大 `HLS_TIME`（例如 20~30 秒）减少分片数；
  - 使用 `redirect` 模式，让相同 UA 的观众共享缓存的 115 直链；
  - 控制观众规模，不要把链接公开到大规模分发场景。
- 115 直链属于账号资源，不应公开分发；频繁换链、多连接下载可能触发限速或风控。
- 上百/上千并发更适合“拉一次再分发”的 CDN/云直播方案，而不是让每个观众都向 115 取流。

## 已知限制

- `ingest` 只保留源文件的第一个视频流和第一个音频流，丢弃字幕、附件和其他音轨。
- `-c copy` 依赖源编码能直接封装进 MPEG-TS；不兼容时请使用 `--fallback-transcode` 或 `--transcode`。
  重新编码会重新计算关键帧，耗时较长，并可能改变画质。
- 直接复制封装时，分片只能在源视频的关键帧处切开；如果源文件 GOP 很长，实际分片可能远大于 `HLS_TIME`。
  `ingest` 会打印最长分片并给出警告，此时请用 `--transcode` 获得可控的分片长度。
- 手机竖拍视频的旋转元数据在 TS 直复制时可能丢失；需要方向正确时用 `--transcode`。
- 旧的 HLS 分片不会自动清理；重新生成节目后请手动清理不再引用的 `/hls/channel/*` 目录。
- 不要把 `INGEST_DEST` 设置在源目录里再反复扫描整个源目录；ingest 会排除 dest 子树，但手动放进源目录的
  其他 `.ts` 文件仍会被当作视频处理。
- 不提供内置登录/鉴权。需要私有频道时，在反向代理层加认证，并且注意 `redirect` 模式的 `/s/` 请求也要带上凭证。
- 本服务不负责 `OPENLIST_PUBLIC_BASE` 的可达性；如果 VLC 无法访问该地址，分片请求会失败。

## 接口

| 路径 | 说明 |
| --- | --- |
| `/live.m3u8`（别名 `/index.m3u8`、`/channel.m3u8`） | 动态 live HLS 播放列表 |
| `/` | 当前节目预览页 |
| `/healthz` | 健康检查 JSON（catalog 未生成时返回 503） |
| `/api/now` | 当前节目、循环轮次、分片序号、偏移 |
| `/s/<id>.ts` | 仅 `redirect` 模式：换链并 302 |

## 反向代理

`channel` 只监听 HTTP，建议前面放一层 TLS：

```caddy
carousel.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

或 Nginx：

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

**不要改写 `User-Agent`**，否则 115 直链可能 403。`redirect` 模式的 `s/<id>.ts` 使用相对地址，
因此放在子路径下（反代剥离前缀）也能工作。

## 开发与测试

要求 Node.js >= 20；`ingest` 还需要 `ffmpeg`（镜像已包含）。

```bash
npm test                         # 单元测试 + 用 ffmpeg 实际播放 HLS 的端到端测试
npm start                        # 启动 channel（先准备好 catalog）
node src/ingest.js --help        # ingest 帮助
```

端到端测试在没有 ffmpeg 时自动跳过；也可以用 `FFMPEG_PATH=/path/to/ffmpeg npm test` 指定。

目录结构：

```text
src/index.js       channel 入口
src/server.js      HTTP 服务、redirect 换链与缓存
src/schedule.js    时间轴、live playlist 生成
src/catalog.js     catalog 校验与热加载
src/ingest.js      扫描/下载/ffmpeg 切片/上传
src/openlist.js    OpenList/AList API 客户端
src/hls.js         ffmpeg 产物 m3u8 解析
test/e2e.test.js   真实 ffmpeg 生成视频 → 切片上传 → 播放验证
```

## 许可证

MIT
