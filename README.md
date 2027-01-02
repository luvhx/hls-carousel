# HLS Carousel

[![build](https://github.com/luvhx/hls-carousel/actions/workflows/build.yml/badge.svg)](https://github.com/luvhx/hls-carousel/actions/workflows/build.yml)

把**任意直链存储**上的视频变成 **24/7 的 HLS 伪直播频道**（单频道或多频道）。
VLC、Kodi、IPTV 等播放器只打开一个 `live.m3u8`；所有观众按服务器时间观看当前节目。
本服务只生成节目单（必要时做 302 换链），**视频分片由你选择的存储/CDN 直接发给播放器**。

```
播放器 ── GET /live.m3u8 或 /<id>/live.m3u8 ──> channel（本服务，只返回几 KB 节目单）
播放器 ── GET <分片 URL> ───────────────> 你的直链存储/CDN/OpenList/Nginx ──> 播放器
                                                        ▲
                           ingest / sync 把源视频切成 .ts 并放到这里
```

核心不绑定任何一家网盘：只要 HLS 分片能通过 HTTP(S) 地址访问，就可以接入。

## 支持的存储与接入方式

| 存储 | 接入方式 |
| --- | --- |
| **OpenList / AList**（115、123、阿里、百度、夸克、OneDrive、Google Drive、WebDAV 等任意已挂载存储） | `OUTPUT_BACKEND=openlist` 上传分片；播放 URL 用 OpenList `/d/` 302，或使用 `SEGMENT_MODE=redirect` |
| **S3 / R2 / MinIO / OSS / COS / B2 / 七牛等对象存储与 CDN** | 用本项目的 local 输出写到一个目录，再用 rclone/aws-cli/同步工具上传；或直接把桶挂载成本地目录；`SEGMENT_PUBLIC_BASE` 填 CDN/桶前缀 |
| **WebDAV / Nextcloud / 群晖 / NAS / SMB / NFS** | 挂载为本地目录后用 local 输出；或把已有的 HTTP/WebDAV 直链写入 catalog |
| **Nginx / Caddy / 静态托管** | local 输出 + 公开 URL 前缀；本服务不提供媒体文件 |
| **自定义上传器** | 用你习惯的工具上传分片，在 catalog 里写 `url` 字段即可 |

> 媒体流量经过哪里，取决于你把分片放在哪里：放在对象存储/CDN 或 OpenList 302 后，媒体不经过本服务；
> 如果把 `./hls` 交给自己的 Nginx 提供，媒体会经过那台 Nginx。本服务本身永远不转发视频字节。

## 设计原则

1. **媒体与控制分离**：channel 只返回 `m3u8`（偶尔做 302），不读取、不代理视频字节。
2. **分片是真正的资产**：每个视频提前切成 MPEG-TS 分片，放在最终提供 HTTP 访问的位置。
3. **时间轴在服务端**：用 wall clock 计算“当前是哪个分片”，循环播放，并生成永不结束的 live m3u8。
4. **平台无关**：catalog 的每个分片可以带 `url`（现成播放地址），也可以带 `path`（由 URL 模板映射）。

## 为什么必须预切片

网盘/对象存储只存原始视频，通常不能按 HLS 时间轴即时切片。要得到一个“直播频道地址”，必须有人先把视频
切成 HLS 分片；又因为要求媒体不经过控制服务，所以分片必须提前放到播放器能直接访问的存储/CDN。

`ingest` / 自动 `sync` 负责这个一次性/增量预处理；之后播放阶段只需要静态 HTTP 访问。

## 快速开始

### 1. 准备一个“分片 URL”

你有三种典型选择：

1. **OpenList**：任意已挂载存储，且 `/d/` 返回 302（不是 `/p/`）。
   `SEGMENT_PUBLIC_BASE=http://192.168.1.10:5244/d`
2. **对象存储 / CDN / Nginx**：分片放在桶或目录里，对外前缀是 HTTPS。
   `SEGMENT_PUBLIC_BASE=https://cdn.example.com`
3. **手动/自定义**：分片已经在某个 HTTP 地址上，写好 catalog 的 `url` 字段即可。

如果使用需要签名的存储（S3 预签名、WebDAV 鉴权等），优先保证分片可以被稳定访问；否则请使用平台自己的
公开 bucket/公共分享，或使用 OpenList `redirect` 模式。

本项目不内置所有平台的鉴权 resolver：内置的 redirect 换链目前针对 OpenList。其他平台的鉴权请通过
公开分享/CDN 签名/反向代理，或把分片放到公开可读的 URL 后再交给 channel。

### 2. 配置

```bash
git clone https://github.com/luvhx/hls-carousel.git
cd hls-carousel
cp .env.example .env
```

编辑 `.env`。下面任选一种典型配置：

**A. OpenList（任意网盘，302 直链）**

```dotenv
OUTPUT_BACKEND=openlist
OPENLIST_URL=http://192.168.1.10:5244
OPENLIST_TOKEN=你的 OpenList API 令牌
SEGMENT_PUBLIC_BASE=http://192.168.1.10:5244/d
SEGMENT_MODE=direct
```

旧变量 `OPENLIST_PUBLIC_BASE=<OpenList 根地址>` 仍然兼容（会自动补 `/d`），新项目建议直接用
`SEGMENT_PUBLIC_BASE`。

**B. 对象存储 / CDN / 本地目录**

```dotenv
OUTPUT_BACKEND=local
OUTPUT_DIR=/hls
SEGMENT_PUBLIC_BASE=https://cdn.example.com
SEGMENT_MODE=direct
```

`./hls` 会挂载到容器的 `/hls`；你需要让 `https://cdn.example.com` 的内容根对应这个目录，
或者 sync 之后用 rclone/aws-cli 把 `./hls/<dest>/...` 同步到桶/CDN。

### 3. 配置频道（channels.json）

单频道和多频道都使用同一个文件：`./data/channels.json`（容器内 `/data/channels.json`）。
**单频道就是 `channels` 数组里只有一项。**

```bash
# 单频道
cp channels.single.example.json data/channels.json

# 或多频道
cp channels.example.json data/channels.json
```

单频道示例：

```json
{
  "defaultChannel": "anime",
  "channels": [
    {
      "id": "anime",
      "name": "Anime",
      "source": { "type": "openlist", "path": "/115/Media/Anime" },
      "dest": "/115/hls/anime",
      "hlsTime": 10,
      "concurrency": 1
    }
  ]
}
```

字段和完整配置见下文“频道配置（channels.json）”。修改 `channels.json` 后需要重启
`channel` 和 `sync`。

### 4. 启动频道

```bash
docker compose up -d
```

`channel` 和 `sync` 会同时启动。首次没有 catalog 时 channel 会返回 503，sync 处理完成后自动恢复；
可以用 `docker compose logs -f sync` 查看同步进度。

镜像：`ghcr.io/luvhx/hls-carousel:latest`（公开可拉取，支持多架构，详见下文）。

想本地构建：

```bash
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
# 运行时同样追加 -f docker-compose.yml -f docker-compose.build.yml
docker compose -f docker-compose.yml -f docker-compose.build.yml --profile tools run --rm sync-once
```

### 5. 用 VLC 播放

```bash
vlc http://<宿主机>:7811/<channel-id>/live.m3u8
```

单频道或设置了 `defaultChannel` 时，也可以用 `/live.m3u8`。
也可以打开 `http://<宿主机>:7811/` 查看所有频道和可复制的频道地址。
用 ffmpeg 快速验证：

```bash
ffmpeg -hide_banner -i http://<宿主机>:7811/<channel-id>/live.m3u8 -t 10 -f null -
```

> 单频道与多频道使用同一套 `channels.json` 配置，详见下文“频道配置（channels.json）”。

## 自动同步（sync）

compose 默认包含一个常驻的 `sync` 服务，按 `channels.json` 逐个频道扫描源目录并做**增量同步**：

```bash
docker compose logs -f sync
```

行为：

- **新视频**：下载/切片/上传，并加入 catalog；
- **视频发生变化**：根据文件大小和修改时间判断，只重新处理变化的视频；
- **未变化**：直接跳过，不重复下载、切片和上传；
- **源文件被删除**：从 catalog 移除（旧分片不会自动删除）；
- **没有变化**：不重写 catalog，channel 不会产生无意义的重载；
- **中途失败**：catalog 保持上一次成功的内容；每处理完一个视频就保存增量状态，
  中断后重启会跳过已完成的视频，只重做未完成/发生变化的视频。

同步间隔由 `SYNC_INTERVAL` 控制（默认 300 秒，最小 30 秒）：

```dotenv
SYNC_INTERVAL=300
```

如果某一轮有频道失败，会在 `SYNC_RETRY_INTERVAL` 后重试（默认 300 秒，最小 30 秒），
而不是等完整个 `SYNC_INTERVAL`；成功一轮后恢复使用 `SYNC_INTERVAL`。

增量状态保存在 `catalog.json.state.json`；每个频道各自一份。`sync` 每处理完一个视频就写一次
状态文件（原子写入）；**catalog 仍然只在整轮全部成功后替换**，所以首次同步中断时 channel 仍是 503，
已有 catalog 时则继续使用旧 catalog。
**如果从旧版本升级，第一次 sync 没有状态文件，会全量处理一次**；之后才进入增量。
也可以手动执行：

```bash
docker compose --profile tools run --rm sync-once
```

只同步某个频道：

```bash
docker compose --profile tools run --rm sync-once --once --channel anime
```

注意事项：

- 手动 `sync-once`/`ingest` 与常驻 `sync` 不要同时运行，避免同时写同一批分片/catalog；
- sync 成功替换 catalog 后，如果增删了视频，分片序号可能变化，建议让播放器重新打开频道；
- 变更检测使用文件大小 + 修改时间，不计算内容哈希；文件内容变了但大小和修改时间都没变的情况不会被发现；
- 删除视频只从节目单移除，不会自动删除 115/对象存储上的旧分片；
- `OUTPUT_BACKEND=local` 时 sync 只负责写本地 `./hls`；如果还要把分片上传到 S3/CDN，仍需额外的同步/上传步骤；
- 如果不需要自动同步，从 compose 中删除 `sync` 服务即可；`sync-once` 工具仍然可以手动执行。

## 频道配置（channels.json）

单频道和多频道都读取同一个 `/data/channels.json`（也可用 `CHANNELS_FILE` 指定）。
**单频道就是 `channels` 数组里只有一项。** 单频道的 `CATALOG_PATH`、`CHANNEL_NAME`、
`INGEST_*` 环境变量已移除，频道定义全部写在 JSON 里。

```bash
cp channels.single.example.json data/channels.json   # 单频道
cp channels.example.json data/channels.json          # 多频道
```

多频道示例：

```json
{
  "defaultChannel": "anime",
  "channels": [
    {
      "id": "anime",
      "name": "Anime",
      "source": { "type": "openlist", "path": "/115/Media/Anime" },
      "dest": "/115/hls/anime",
      "hlsTime": 10,
      "concurrency": 1
    },
    {
      "id": "movie",
      "name": "Movie",
      "source": { "type": "openlist", "path": "/115/Media/Movie" },
      "dest": "/115/hls/movie"
    }
  ]
}
```

单频道只有一个 channel 且未显式设置 `defaultChannel` 时，会自动把它设为默认频道，
因此根路径 `/live.m3u8` 也可以播放。

不写 `source`/`dest` 的频道被视为“手动 catalog 频道”：channel 只读取它的 `catalog`，
`sync` 会自动跳过它。已有 HLS 分片或外部工具生成 catalog 时使用这种方式。

字段：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | URL 路径名，只能是小写 `a-z`、`0-9`、`-`、`_`，必须唯一；不能是 `healthz`、`api`、`s` 等保留路径 |
| `name` | 否 | 频道显示名；同时写入该频道 catalog 的 `channelName` |
| `source.type` | 否 | `openlist` 或 `local`；写了 `source` 时必填 |
| `source.path` | 否 | OpenList 目录/文件路径，或容器内本地路径；本地相对路径按 `channels.json` 所在目录解析 |
| `dest` | 否 | 输出目标路径（OpenList 路径或 local 的 `OUTPUT_DIR` 相对路径），必须唯一；写了 `source` 时必填 |
| `catalog` | 否 | catalog 路径；默认 `/data/channels/<id>/catalog.json` |
| `state` | 否 | 增量状态文件；默认 `<catalog>.state.json` |
| `hlsTime` / `concurrency` | 否 | 该频道的分片时长（秒）/ 上传并发（1~16） |
| `epoch` | 否 | 该频道的时间轴起点 |
| `transcode` / `fallbackTranscode` | 否 | 覆盖该频道的转码策略 |
| `segmentUrlTemplate` | 否 | 覆盖该频道的分片 URL 模板 |
| `window` / `includeProgramDateTime` | 否 | 覆盖该频道的 live 窗口 / PDT 设置 |
| `defaultChannel` | 否 | 顶层字段；设置后根路径 `/live.m3u8`、`/s/` 映射到该频道 |

仍然使用**全局**配置的部分：

- `SEGMENT_MODE`（`direct` / `redirect`）；
- `OPENLIST_URL` / Token / 用户名密码 / UA；
- `OUTPUT_BACKEND`、`OUTPUT_DIR`；
- `SEGMENT_PUBLIC_BASE` / `SEGMENT_URL_TEMPLATE`（作为各频道默认值）；
- `SYNC_INTERVAL`。

每个频道自己的 `hlsTime`、`concurrency`、`epoch`、`transcode`、`fallbackTranscode`、
`window`、`includeProgramDateTime`、`segmentUrlTemplate` 写在 `channels.json` 对应的频道项里。

### URL

```text
http://<host>:7811/                         频道列表页
http://<host>:7811/anime/                   频道页
http://<host>:7811/anime/live.m3u8          频道播放列表
http://<host>:7811/anime/healthz            频道健康状态
http://<host>:7811/anime/api/now            当前节目 JSON
http://<host>:7811/anime/s/<id>.ts          redirect 模式换链
http://<host>:7811/live.m3u8                defaultChannel（单频道自动默认）
http://<host>:7811/healthz                  所有频道的聚合状态
```

根 `/healthz` 在至少一个频道可用时返回 200，并列出每个频道的状态；单个频道自己的
`/<id>/healthz` 在该频道 catalog 尚未生成时返回 503。

### 频道同步

`sync` 服务运行 `node src/sync.js`，启动后按 `channels.json` 顺序依次同步所有频道，
每个频道都是独立的 catalog/state，互不影响：

```bash
docker compose logs -f sync
```

- 每个频道第一次同步没有 state 时都做全量；
- 之后只处理新增/修改的视频；
- 没有 `source` 的手动 catalog 频道会被跳过，不会改动它的 catalog；
- 某个频道失败不会阻止其他频道继续同步；
- 多个频道首次全量会串行处理，115 场景建议每个频道 `concurrency: 1`；
- 修改 `channels.json` 后需要重启 `channel` 和 `sync` 容器才能生效（catalog 本身仍会自动热加载）。

手动触发一轮所有频道同步：

```bash
docker compose --profile tools run --rm sync-once
```

只同步某个频道：

```bash
docker compose --profile tools run --rm sync-once --once --channel anime
```

> 上述手动命令与常驻 `sync` 同时运行可能同时写同一批分片；使用前建议先停止 `sync` 服务。

`ingest` CLI 仍保留用于开发或特殊参数场景；compose 中不再提供单频道 `ingest` 服务，
常规同步请使用 `sync-once`。
每个频道的源目录和 `dest` 必须彼此独立，并且不要把任何 HLS 输出目录放进另一个频道的源目录。

## 预构建镜像

每次 main 分支构建都会由 GitHub Actions 推送多架构镜像到公开 GHCR，无需本地安装 Docker 构建：

| 平台 | 说明 |
| --- | --- |
| `linux/amd64` | x86_64 服务器/虚拟机 |
| `linux/arm64` | 64 位 ARM NAS、树莓派 4/5、Apple Silicon Docker |
| `linux/arm/v7` | 32 位 ARM（部分老 NAS、树莓派 3） |

```bash
docker pull ghcr.io/luvhx/hls-carousel:latest

# 查看实际包含的架构
docker buildx imagetools inspect ghcr.io/luvhx/hls-carousel:latest
```

标签规则：

| 标签 | 含义 |
| --- | --- |
| `latest` | main 分支最新构建 |
| `main` | main 分支构建 |
| `sha-<短 SHA>` | 特定提交 |
| `v3.x.y` / `3.x.y` / `3.x` | 版本标签（由 tag 构建产生，当前为 `v3.1.0` / `3.1.0` / `3.1`） |

镜像包地址：[github.com/users/luvhx/packages/container/package/hls-carousel](https://github.com/users/luvhx/packages/container/package/hls-carousel)。

`docker-compose.yml` 默认使用 `latest`；想固定版本可设置 `IMAGE=ghcr.io/luvhx/hls-carousel:3.1.0`。

## 三种典型接法

### A. OpenList / 任意网盘

1. OpenList 挂载目标存储（115、123、阿里、百度、夸克、OneDrive、WebDAV 等都可以）。
2. 确保目标存储的 **302 直连**开启：分片 URL 请求 `/d/...` 返回 `302 Location: ...`。
3. `OUTPUT_BACKEND=openlist`，`SEGMENT_PUBLIC_BASE=<OpenList 对外地址>/d`。
4. sync/ingest 上传分片；channel 的 m3u8 里分片 URL 是 `${SEGMENT_PUBLIC_BASE}${path}`，
   由 OpenList 302 到存储/CDN。
5. 如果 OpenList 开了签名/登录保护，使用 `SEGMENT_MODE=redirect`。

OpenList 本身支持很多存储，所以这一条已经覆盖大量网盘。

### B. S3 / R2 / OSS / CDN / Nginx

```dotenv
OUTPUT_BACKEND=local
OUTPUT_DIR=/hls
SEGMENT_PUBLIC_BASE=https://cdn.example.com
```

sync 把分片写到 `./hls/<dest>/...`（`dest` 在各频道的 `channels.json` 里），同时 catalog 里写入
`https://cdn.example.com/<dest>/...`。

把这个目录对外提供的方式任选：

- 用 rclone/aws-cli 同步到对象存储/CDN；
- 把对象存储 FUSE 挂载到 `./hls`；
- 用 Caddy/Nginx 静态托管（但媒体会经过那台 Web 服务器）；
- 用任何能映射 URL 到该目录的服务。

如果使用 Nginx，确保支持 HTTP Range（默认支持），因为播放器会 seek 分片。

### C. 已有 HLS 分片或自定义上传

不需要运行 sync。把分片上传到任意 HTTP 地址，然后写一个 catalog：

`data/channels.json` 中的频道项不写 `source`/`dest`（sync 会跳过该频道）：

```json
{
  "defaultChannel": "custom",
  "channels": [
    {
      "id": "custom",
      "name": "Custom",
      "catalog": "/data/channels/custom/catalog.json"
    }
  ]
}
```

把 catalog 写到上面的 `catalog` 路径：

```json
{
  "version": 1,
  "channelName": "My Channel",
  "epoch": "2026-01-01T00:00:00.000Z",
  "segments": [
    {
      "url": "https://cdn.example.com/hls/movie/seg_00000.ts",
      "duration": 10.0,
      "video": "movie",
      "title": "Movie"
    }
  ]
}
```

只给 `url`（不写 `path`）也可以；这样 channel 完全不需要配置任何存储 URL 模板。
`epoch` 只是时间轴起点；`duration` 用于计算当前播放位置。每个分片需要有准确的 EXTINF 时长。

## URL 映射规则

channel 为每个分片生成播放 URL 的顺序：

1. 如果配置了 `SEGMENT_URL_TEMPLATE` 或 `SEGMENT_PUBLIC_BASE`，且分片有 `path`：
   - `SEGMENT_URL_TEMPLATE`：把 `{path}` 替换为**按目录段 URL 编码后的 path**；
   - `SEGMENT_PUBLIC_BASE`：`前缀 + 编码后的 path`。
2. 否则使用分片自己的 `url`。
3. 都没有则报错（HTTP 500，提示配置 URL 模板或写 url）。

`SEGMENT_URL_TEMPLATE` 示例：

```dotenv
SEGMENT_URL_TEMPLATE=https://cdn.example.com/hls{path}
# path=/channel/x/seg.ts -> https://cdn.example.com/hls/channel/x/seg.ts
```

ingest 在生成 catalog 时会用同一个规则预先填好 `url`。因此：

- 同一份 `.env` 下 ingest 和 channel 都设置模板，结果一致；
- 如果希望 catalog 自带 URL、channel 不配置模板，启动 channel 时不要设 `SEGMENT_*`；
- 如果只想运行时覆盖地址（例如把内网地址换成公网 CDN），设置 channel 的 `SEGMENT_*` 即可，优先于 catalog 里的 `url`。

`SEGMENT_URL_TEMPLATE` 可以包含路径前缀和 query；`{path}` 是 URL 编码后的分片路径。

### 取链模式

**`SEGMENT_MODE=direct`（默认）**

m3u8 里的分片 URL 直接指向存储/CDN。适用于公开直链、OpenList `/d/` 302、公开 bucket 等。

**`SEGMENT_MODE=redirect`**

```text
m3u8 分片 URL = s/<id>.ts
GET s/<id>.ts -> 本服务换链 -> 302 到真实 URL
```

当前 redirect resolver 是 OpenList（`/api/fs/get`，按请求方 UA 换链，并按 `(path, UA)` 缓存）。
适用于 OpenList 开启签名/需要登录、或想减少换链次数。仍然只有 302 经过本服务，视频字节由播放器直取。

```dotenv
SEGMENT_MODE=redirect
OPENLIST_URL=http://openlist:5244
OPENLIST_TOKEN=...
```

其他平台通常不需要 redirect：它们的公开 URL 可以直接写进 catalog，或通过 `SEGMENT_PUBLIC_BASE` 映射。

## 配置项

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `APP_PORT` | `7811` | 宿主机端口 |
| `TZ` | `Asia/Shanghai` | 容器时区 |
| `IMAGE` | `ghcr.io/luvhx/hls-carousel:latest` | 镜像地址 |
| `CHANNELS_FILE` | `/data/channels.json` | 频道配置文件；单频道和多频道都用它 |
| `SEGMENT_MODE` | `direct` | `direct` 或 `redirect` |
| `SEGMENT_PUBLIC_BASE` | 无 | 分片 path 的 URL 前缀；也用于 ingest 写 `url` |
| `SEGMENT_URL_TEMPLATE` | 无 | 完整模板，必须含 `{path}`；优先于 base |
| `SEGMENT_LINK_TTL` | `300` | redirect 模式直链缓存秒数；会尊重链接自身 `t/exp` |
| `OUTPUT_BACKEND` | 自动 | `openlist` 或 `local`；自动规则：有 `OPENLIST_URL` 用 openlist，否则 local |
| `OUTPUT_DIR` | `/hls` | local 输出根目录（容器内） |
| `OPENLIST_URL` | 无 | OpenList API 地址（仅使用 OpenList 输入/输出或 redirect 时需要） |
| `OPENLIST_TOKEN` | 无 | OpenList API 令牌 |
| `OPENLIST_USERNAME` / `OPENLIST_PASSWORD` | 无 | 不填令牌时自动登录 |
| `OPENLIST_USER_AGENT` | `hls-carousel/1.0` | 调 OpenList API 的 UA |
| `SYNC_INTERVAL` | `300` | 自动同步间隔（秒，最少 30） |
| `SYNC_RETRY_INTERVAL` | `300` | 有频道失败时的重试间隔（秒，最少 30） |

频道的 `source`、`dest`、`name`、`catalog`、`state`、`hlsTime`、`concurrency`、
`epoch`、`transcode`、`fallbackTranscode`、`window`、`includeProgramDateTime`、
`segmentUrlTemplate` 都写在 `channels.json`，不放在 `.env`。
`ingest` CLI 仍支持自己的 `--input`、`--dest`、`--hls-time` 等参数，仅用于开发或特殊场景。

旧版本兼容：

- `OPENLIST_PUBLIC_BASE=<root>` 等价于 `SEGMENT_PUBLIC_BASE=<root>/d`；
- `SEGMENT_MODE=openlist` 等价于 `SEGMENT_MODE=direct`。

## OpenList / 115 注意事项（可选集成）

- OpenList 任意存储的 `/d/` 302 都能配合本项目的 direct 模式；115 只是其中一种。
- **User-Agent**：115 的下载链接通常绑定获取它时的 UA。OpenList 当前 115 驱动会把请求里的 UA 传给 115，
  所以 VLC 默认 UA 通常可用。若 403，给 VLC 指定与 OpenList 获取直链时一致的 UA：

  ```bash
  vlc --http-user-agent='与OpenList一致的UA' http://<host>:7811/live.m3u8
  ```

  也可以先用 curl 验证：

  ```bash
  curl -sI -A 'VLC/3.0.20 LibVLC/3.0.20' 'http://OPENLIST/d/...'
  curl -sI -A '另一个UA' '<上一步的 Location>'
  ```

- **签名/登录**：OpenList 开启 `SignAll` 或存储签名时，`/d/` 需要 `?sign=`，请用 `SEGMENT_MODE=redirect`
  让本服务通过 `/api/fs/get` 换链。
- **115 `f=3`**：115 直链参数 `f` 表示需要哪些请求头：`f=1` 只需 UA；`f=3` 还需要获取直链时响应里的 Cookie。
  纯 302 链路无法把 Cookie 带到 115 CDN；如果你的环境返回 `f=3`，需要让 OpenList 代理播放，或使用返回 `f=1` 的接口。
- **链接过期**：115 直链带 `t`（过期时间）参数；redirect 模式已识别并在到期前 60 秒停止缓存。
  direct 模式每个分片请求都会重新 302，通常无需担心长链接过期。
- **上传偶发报错 `OpenList upload failed with code 500: runtime error: slice bounds out of range [:N] with capacity 144`**：
  这是 OpenList 的 115 Cloud 驱动（`115driver v1.3.5` 的 ec115 解密）已知问题：115 偶发返回 144 字节短响应，
  驱动解密时 panic。参考 [OpenList #3229](https://github.com/OpenListTeam/OpenList/issues/3229)、
  [#3230](https://github.com/OpenListTeam/OpenList/issues/3230)、
  [#3231](https://github.com/OpenListTeam/OpenList/issues/3231) 和
  [115driver #104](https://github.com/SheltonZhu/115driver/issues/104)、
  [PR #105](https://github.com/SheltonZhu/115driver/pull/105)。
  `hls-carousel` v2.0.2 起会对这类 `code=500` 响应自动重试（指数退避）；如果仍频繁失败，
  请把频道 JSON 里的 `concurrency` 设为 1~2，并更新到包含 115driver #105 修复的 OpenList 构建
  （OpenList v4.2.10 使用的仍是 v1.3.5），或改用 115 Open 驱动。
- **创建目录偶发 `POST /api/fs/mkdir failed with code 500: ... errno 20018`**：
  115 Cloud/OpenList 偶发的瞬时错误。v3.0.1 起 `ensureDir` 会逐级检查目录并自动重试；
  如果频繁出现，`sync` 会在 `SYNC_RETRY_INTERVAL` 后重试该轮，而不是等完整个 `SYNC_INTERVAL`。
- 以上 UA / `f` / Cookie 说明仅针对 115；其他存储按该平台自己的直链规则处理。

## 播放与同步说明

- 这是 **HLS 伪直播**：没有推流机，所有分片事先放在存储上；服务器只按时间轴出节目单。
- 不同播放器对 live edge 的处理不同，通常有 **1~2 个分片**的启动差异；不是帧级同步。
  分片越小（`hlsTime` 越小），加入越快，但文件数量和取链次数越多。
- 频道的 `window` 控制窗口大小；越大启动越稳，但观众之间的启动差异可能越大。
- 不同视频之间、循环回到片头时会插入 `EXT-X-DISCONTINUITY`；不同编码/分辨率混排时，个别播放器可能短暂花屏。
- 浏览器里的 `hls.js` 不能直接使用：如果分片来自无 CORS 头的存储（如 115 CDN），浏览器 XHR 会被拦。
  原生 VLC / Kodi / ffmpeg / ExoPlayer / IPTV 播放器不受这个限制。
- 时间轴依赖服务器时钟；请保证 NTP 正常。

## 更新节目

默认由 `sync` 自动增量更新；`sync-once` 可手动触发一轮。成功后会自动替换对应频道的 catalog，
channel 自动热加载。每个频道默认是 `data/channels/<id>/catalog.json`（或 `channels.json` 里指定的路径）。

- 相同的源文件集合和相同 `epoch` 时，时间轴连续；增删/重排视频后分片序号会变化，建议重新打开播放器。
- 频道默认沿用已有 catalog 的 `epoch`；需要重新开始可以在 `channels.json` 里设置新的 `epoch`。
- 旧的分片文件不会自动删除。确认新目录工作正常后，手动清理不再引用的旧视频目录。
- 如果使用对象存储/CDN，记得在 sync 之后同步 `./hls` 或重新上传。

## 规模与风控

- direct 模式由播放器直接访问你的存储/CDN；OpenList `redirect` 模式会按 UA 缓存换链，减少上游 API 请求。
- 如果每个观众都触发上游换链（例如 OpenList 直连模式），观众数和分片数会放大上游请求量；可以增大频道的 `hlsTime`，
  或把分片放到 CDN/对象存储，或使用 redirect 缓存。
- 网盘类的直链通常受账号级限速/风控约束，不适合公开大规模分发；大规模请用对象存储/CDN 或真正推流。

## 已知限制

- `ingest` 只保留源文件的第一个视频流和第一个音频流，丢弃字幕、附件和其他音轨。
- `-c copy` 依赖源编码能直接封装进 MPEG-TS；不兼容时请在频道配置里设置 `fallbackTranscode` 或 `transcode`。
  直接复制只能在源关键帧处切分；GOP 很长时分片会远大于 `hlsTime`，ingest 会警告。
- 手机竖拍视频的旋转元数据在 TS 直复制时可能丢失；需要方向正确时设置 `transcode: true`。
- local 输出只是把分片写到目录，**不包含 Web 服务器**；需要你自己暴露为 URL。
- 不提供内置登录/鉴权。私有频道请用反代认证；`redirect` 模式的 `/s/` 请求也要带凭证。
- 不提供一次性登录/Token 管理；使用私有平台时请确保分片 URL 长期有效，或使用本服务的 redirect/自定义换链。
- 所有频道共享全局 `SEGMENT_MODE`、OpenList 连接和 `OUTPUT_BACKEND`；暂不支持每个频道使用不同 OpenList 账号或不同取链模式。
- 修改 `channels.json` 后需要重启 `channel` 和 `sync`；catalog 文件本身仍会自动热加载。
- catalog 只在整轮全部成功后替换；首次同步大目录时 channel 会保持 503，直到该频道处理完（进度会按视频保存）。

## 接口

| 路径 | 说明 |
| --- | --- |
| `/` | 频道列表页 |
| `/<channel-id>/` | 频道预览页 |
| `/<channel-id>/live.m3u8`（别名 `index.m3u8`、`channel.m3u8`） | 频道播放列表 |
| `/<channel-id>/healthz` | 该频道健康检查（无 catalog 时 503） |
| `/<channel-id>/api/now` | 该频道当前节目 |
| `/<channel-id>/s/<id>.ts` | 该频道 `redirect` 模式换链 |
| `/live.m3u8`（别名 `/index.m3u8`、`/channel.m3u8`） | `defaultChannel`；单频道时自动指向唯一频道 |
| `/s/<id>.ts` | 默认频道 `redirect` 模式换链 |
| `/healthz` | 所有频道的聚合状态（至少一个频道有 catalog 时 200） |
| `/api/now` | 所有频道的当前节目 |

## 反向代理

```caddy
carousel.example.com {
    reverse_proxy 127.0.0.1:7811
}
```

```nginx
location / {
    proxy_pass http://127.0.0.1:7811;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

不要改写 `User-Agent`（OpenList/115 场景可能需要 UA 一致）。`redirect` 模式的 `s/<id>.ts` 是相对地址，
放在反代子路径下也能工作。

频道模式下，`/<channel-id>/` 已经是根路径下的原生路径；如果前面还有一层外部前缀（例如把
`/iptv/anime/` 反代到服务的 `/anime/`），需要改写或在代理里处理，服务本身不读取外部路径前缀。

## 开发与测试

要求 Node.js >= 20；`ingest` 还需要 `ffmpeg`（镜像已包含）。

```bash
npm test                         # 单元测试 + 真实 ffmpeg 端到端测试
npm start                        # 启动 channel（需要 CHANNELS_FILE，默认 /data/channels.json）
node src/ingest.js --help
node src/sync.js --help
```

端到端测试覆盖：

- 本地源 → OpenList 上传 → 动态 m3u8 → 302 直连 → ffmpeg 实际播放；
- 从 OpenList 读取源视频、排除输出子树；
- local 输出 + catalog 自带 URL，不依赖 OpenList；
- redirect 模式按 UA 换链并缓存。
- 增量同步：未变化跳过、新增处理、删除从 catalog 移除。
- 增量断点：处理完一个视频保存状态，失败后重启跳过已完成视频。
- 频道：一个 HTTP 服务按 `/<channel>/` 路由多个 catalog，`sync` 一次处理多个频道。

没有 ffmpeg 时端到端测试会跳过；可用 `FFMPEG_PATH=/path/to/ffmpeg npm test`。

目录结构：

```text
src/index.js       channel 入口
src/server.js      HTTP 服务、redirect 换链与缓存、URL 模板
src/channels.js    频道配置读取与校验
src/schedule.js    时间轴、live playlist 生成
src/catalog.js     catalog 校验与热加载
src/ingest.js      扫描/下载/ffmpeg 切片/写入 local 或 OpenList；增量+按视频断点
src/sync.js        频道常驻增量同步入口
src/openlist.js    OpenList/AList API 客户端（可选集成）
src/hls.js         ffmpeg 产物 m3u8 解析
channels.example.json  多频道配置示例
channels.single.example.json  单频道配置示例
test/              单元测试、mock OpenList、静态文件、真实 ffmpeg 播放测试
```

## 许可证

MIT
