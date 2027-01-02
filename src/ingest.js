#!/usr/bin/env node
import { spawn } from 'node:child_process';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { parseCatalog } from './catalog.js';
import { parseHlsMediaPlaylist } from './hls.js';
import { OpenListClient } from './openlist.js';
import {
  applySegmentUrlTemplate,
  baseName,
  createLogger,
  extName,
  isHiddenName,
  isVideoFile,
  joinOpenListPath,
  normalizeOpenListPath,
  readJson,
  resolveSegmentUrlTemplate,
  shortHash,
  slugify,
  titleFromPath,
  writeJsonAtomic,
} from './util.js';

const logger = createLogger('ingest');

const USAGE = `hls-carousel ingest

把视频预处理为 HLS 分片，写入任意存储，并生成频道 catalog.json。

用法：
  node src/ingest.js [选项]

输入（二选一）：
  --input <目录或文件>          本地视频目录/文件（默认 $INGEST_INPUT 或 /media）
  --openlist-input <路径>       直接从 OpenList 目录/文件读取（例如 /115/videos）

输出（--output，默认自动：设置了 OPENLIST_URL 时为 openlist，否则为 local）：
  --output <openlist|local>     分片写到哪里
  --dest <路径/URL 路径>        自 --output 起的目标路径（默认 $INGEST_DEST 或 /channel）
  --output-dir <目录>           local 输出根目录（默认 $OUTPUT_DIR 或 /hls）

URL（写进 catalog 的播放地址）：
  --url-template <模板>         例如 https://cdn.example.com{path}
                                默认由 $SEGMENT_URL_TEMPLATE 或 $SEGMENT_PUBLIC_BASE 推导；
                                都没有时 catalog 只写 path，channel 需自行配置映射

行为：
  --catalog <文件>              catalog 输出路径（默认 $CATALOG_PATH 或 /data/catalog.json）
  --hls-time <秒>               目标分片时长（默认 $HLS_TIME 或 10）
  --epoch <ISO 时间>            频道时间轴起点；默认沿用已有 catalog 的 epoch，否则当前时间
  --channel-name <名称>         频道名（默认 $CHANNEL_NAME 或已有名称）
  --concurrency <1-16>          分片上传/写入并发（默认 $INGEST_CONCURRENCY 或 4）
  --incremental                 对比状态文件，只处理新增/修改的视频（删除源文件会从节目单移除）
  --state <文件>                增量状态文件（默认 <catalog>.state.json 或 $SYNC_STATE_PATH）
  --transcode                   强制重新编码为 H.264/AAC（版本兼容性最好，但慢）
  --fallback-transcode          直接复制失败时自动改用重新编码
  -h, --help                    显示帮助

OpenList（可选集成；输入或输出使用 OpenList 时才需要）：
  OPENLIST_URL=http://openlist:5244
  OPENLIST_TOKEN=...            或者 OPENLIST_USERNAME / OPENLIST_PASSWORD
`;

function parseCli() {
  try {
    return parseArgs({
      options: {
        input: { type: 'string' },
        'openlist-input': { type: 'string' },
        output: { type: 'string' },
        dest: { type: 'string' },
        'output-dir': { type: 'string' },
        'url-template': { type: 'string' },
        catalog: { type: 'string' },
        'hls-time': { type: 'string' },
        epoch: { type: 'string' },
        'channel-name': { type: 'string' },
        concurrency: { type: 'string' },
        incremental: { type: 'boolean', default: false },
        state: { type: 'string' },
        transcode: { type: 'boolean', default: false },
        'fallback-transcode': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      allowPositionals: false,
    });
  } catch (error) {
    console.error(`参数错误：${error.message}\n`);
    console.error(USAGE);
    process.exit(2);
  }
}

function parseHlsTime(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0.5 || number > 120) {
    throw new Error('--hls-time 必须是 0.5~120 之间的秒数');
  }
  return number;
}

function parseConcurrency(value) {
  const number = Number.parseInt(value, 10);
  if (!Number.isInteger(number) || number < 1 || number > 16) {
    throw new Error('--concurrency 必须是 1~16 的整数');
  }
  return number;
}

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

async function collectLocalVideos(inputPath) {
  const absoluteInput = path.resolve(inputPath);
  const inputStat = await stat(absoluteInput);

  if (inputStat.isFile()) {
    if (!isVideoFile(absoluteInput)) {
      throw new Error(`不是支持的视频文件：${absoluteInput}`);
    }
    return [{
      kind: 'local',
      absolutePath: absoluteInput,
      title: baseName(absoluteInput),
      key: baseName(absoluteInput),
      size: inputStat.size,
      modified: String(inputStat.mtimeMs),
    }];
  }
  if (!inputStat.isDirectory()) {
    throw new Error(`输入路径既不是文件也不是目录：${absoluteInput}`);
  }

  const videos = [];
  const walk = async (directory) => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (isHiddenName(entry.name)) continue;
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && isVideoFile(entry.name)) {
        const fileStat = await stat(fullPath);
        videos.push({
          kind: 'local',
          absolutePath: fullPath,
          title: entry.name,
          key: path.relative(absoluteInput, fullPath).split(path.sep).join('/'),
          size: fileStat.size,
          modified: String(fileStat.mtimeMs),
        });
      }
    }
  };
  await walk(absoluteInput);
  videos.sort((a, b) => a.key.localeCompare(b.key));
  return videos;
}

async function collectOpenListVideos(client, openlistPath, { excludePath } = {}) {
  const normalized = normalizeOpenListPath(openlistPath);
  const info = await client.get(normalized);
  if (info?.is_dir) {
    const files = await client.listRecursive(normalized, {
      exclude: excludePath ? [excludePath] : [],
    });
    return files
      .filter((file) => !isHiddenName(baseName(file.path)))
      .map((file) => ({
        kind: 'openlist',
        remotePath: file.path,
        title: file.title,
        key: file.path,
        size: file.size ?? null,
        modified: String(file.modified ?? ''),
      }));
  }
  if (!info?.name) {
    throw new Error(`OpenList 路径不存在：${normalized}`);
  }
  if (!isVideoFile(info.name)) {
    throw new Error(`OpenList 路径不是视频文件：${normalized}`);
  }
  return [{
    kind: 'openlist',
    remotePath: normalized,
    title: info.name,
    key: normalized,
    size: info.size ?? null,
    modified: String(info.modified ?? ''),
  }];
}

function ffmpegArguments({ inputPath, outDir, hlsTime, transcode }) {
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-nostdin',
    '-y',
    '-i', inputPath,
    '-map', '0:v:0',
    '-map', '0:a:0?',
    '-sn',
    '-dn',
  ];

  if (transcode) {
    args.push(
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '21',
      '-pix_fmt', 'yuv420p',
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-force_key_frames', `expr:gte(t,n_forced*${hlsTime})`,
      '-c:a', 'aac',
      '-b:a', '192k',
      '-ac', '2',
    );
  } else {
    args.push('-c', 'copy');
  }

  args.push(
    '-f', 'hls',
    '-hls_time', String(hlsTime),
    '-hls_list_size', '0',
    '-hls_playlist_type', 'vod',
    '-hls_flags', 'independent_segments',
    '-start_number', '0',
    '-hls_segment_filename', path.join(outDir, 'seg_%05d.ts'),
    path.join(outDir, 'index.m3u8'),
  );
  return args;
}

async function runFfmpeg(ffmpegPath, args) {
  await new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 20_000) stderr = stderr.slice(-20_000);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg 退出码 ${code}：${stderr.trim().split('\n').slice(-8).join(' | ')}`));
    });
  });
}

async function hlsSegmentsFromPlaylist(playlistPath, outDir) {
  const text = await readFile(playlistPath, 'utf8');
  const parsed = parseHlsMediaPlaylist(text);
  const segments = [];
  for (const entry of parsed) {
    const fileName = baseName(entry.file);
    if (!fileName || fileName === '.' || fileName === '..') continue;
    const localPath = path.join(outDir, fileName);
    const fileStat = await stat(localPath);
    if (!fileStat.isFile()) continue;
    segments.push({ fileName, localPath, duration: entry.duration, size: fileStat.size });
  }
  if (segments.length === 0) {
    throw new Error('ffmpeg 没有产出任何 HLS 分片');
  }
  return segments;
}

async function buildHls({ ffmpegPath, sourcePath, outDir, hlsTime, transcode, fallbackTranscode }) {
  const attempt = async (useTranscode) => {
    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });
    await runFfmpeg(ffmpegPath, ffmpegArguments({
      inputPath: sourcePath,
      outDir,
      hlsTime,
      transcode: useTranscode,
    }));
    return hlsSegmentsFromPlaylist(path.join(outDir, 'index.m3u8'), outDir);
  };

  try {
    return await attempt(transcode);
  } catch (error) {
    if (!transcode && fallbackTranscode) {
      logger.warn(`直接复制失败，改用重新编码：${error.message}`);
      return attempt(true);
    }
    throw error;
  }
}

async function mapLimit(items, limit, worker) {
  let nextIndex = 0;
  let firstError = null;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      if (firstError) return;
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      try {
        await worker(items[index], index);
      } catch (error) {
        if (!firstError) firstError = error;
        return;
      }
    }
  });
  await Promise.all(runners);
  if (firstError) throw firstError;
}

async function loadExistingCatalog(filePath) {
  try {
    const raw = await readJson(filePath);
    if (raw && typeof raw === 'object') return raw;
  } catch {
    // Missing or unreadable catalog: treat as a fresh channel.
  }
  return null;
}

async function loadExistingState(filePath) {
  try {
    const raw = await readJson(filePath);
    if (raw && typeof raw === 'object' && Array.isArray(raw.videos)) return raw;
  } catch {
    // Missing/invalid state: the next run will process every video.
  }
  return null;
}

function stateMatches(state, expected) {
  if (!state || state.version !== 1 || !Array.isArray(state.videos)) return false;
  return state.input?.kind === expected.inputKind
    && state.input?.root === expected.inputRoot
    && state.output?.backend === expected.outputBackend
    && state.output?.dest === expected.dest
    && (expected.outputBackend !== 'local' || state.output?.outputDir === expected.outputDir)
    && Number(state.settings?.hlsTime) === expected.hlsTime
    && Boolean(state.settings?.transcode) === expected.transcode
    && Boolean(state.settings?.fallbackTranscode) === expected.fallbackTranscode;
}

function catalogContentEqual(existing, next) {
  if (!existing) return false;
  return existing.channelName === next.channelName
    && existing.epoch === next.epoch
    && JSON.stringify(existing.segments) === JSON.stringify(next.segments);
}

function assertSafeDest(dest) {
  const parts = normalizeOpenListPath(dest).split('/').filter(Boolean);
  if (parts.length === 0) {
    throw new Error('--dest 不能是根目录');
  }
  if (parts.some((part) => part === '.' || part === '..')) {
    throw new Error('--dest 不能包含 . 或 .. 路径段');
  }
}

function safeLocalJoin(root, logicalPath) {
  const rootResolved = path.resolve(root);
  const parts = normalizeOpenListPath(logicalPath).split('/').filter(Boolean);
  if (parts.some((part) => part === '.' || part === '..')) {
    throw new Error(`不安全的输出路径：${logicalPath}`);
  }
  const full = path.resolve(rootResolved, ...parts);
  if (full !== rootResolved && !full.startsWith(`${rootResolved}${path.sep}`)) {
    throw new Error(`输出路径逃出了 OUTPUT_DIR：${logicalPath}`);
  }
  return full;
}

async function main() {
  const { values } = parseCli();
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (values.input !== undefined && values['openlist-input'] !== undefined) {
    throw new Error('--input 与 --openlist-input 只能指定一个');
  }

  const env = process.env;
  const openlistInput = values['openlist-input'] ?? env.INGEST_OPENLIST_INPUT ?? '';
  const inputPath = values.input ?? env.INGEST_INPUT ?? '/media';
  const openlistUrl = env.OPENLIST_URL ?? '';
  const requestedOutput = String(values.output ?? env.OUTPUT_BACKEND ?? '').trim().toLowerCase();
  const outputBackend = requestedOutput || (openlistUrl ? 'openlist' : 'local');
  if (outputBackend !== 'openlist' && outputBackend !== 'local') {
    throw new Error('--output / OUTPUT_BACKEND 只能是 openlist 或 local');
  }

  const dest = normalizeOpenListPath(values.dest ?? env.INGEST_DEST ?? '/channel');
  assertSafeDest(dest);
  const outputDir = path.resolve(values['output-dir'] ?? env.OUTPUT_DIR ?? '/hls');
  if (outputDir === path.parse(outputDir).root) {
    throw new Error('--output-dir / OUTPUT_DIR 不能是文件系统根目录');
  }

  const catalogPath = path.resolve(values.catalog ?? env.CATALOG_PATH ?? '/data/catalog.json');
  const hlsTime = parseHlsTime(values['hls-time'] ?? env.HLS_TIME ?? '10');
  const concurrency = parseConcurrency(values.concurrency ?? env.INGEST_CONCURRENCY ?? '4');
  const ffmpegPath = env.FFMPEG_PATH || 'ffmpeg';
  const urlTemplate = values['url-template'] ?? resolveSegmentUrlTemplate(env);
  if (urlTemplate && !urlTemplate.includes('{path}')) {
    throw new Error('URL 模板必须包含 {path} 占位符');
  }

  const incremental = Boolean(values.incremental) || parseBoolean(env.INGEST_INCREMENTAL, false);
  const transcode = Boolean(values.transcode) || parseBoolean(env.INGEST_TRANSCODE, false);
  const fallbackTranscode = Boolean(values['fallback-transcode'])
    || parseBoolean(env.INGEST_FALLBACK_TRANSCODE, false);
  const inputKind = openlistInput ? 'openlist' : 'local';
  const inputRoot = inputKind === 'openlist'
    ? normalizeOpenListPath(openlistInput)
    : path.resolve(inputPath);
  const statePath = path.resolve(
    values.state ?? env.SYNC_STATE_PATH ?? `${catalogPath}.state.json`,
  );

  const existingCatalog = await loadExistingCatalog(catalogPath);
  let syncState = null;
  if (incremental) {
    const previousState = await loadExistingState(statePath);
    if (previousState && stateMatches(previousState, {
      inputKind,
      inputRoot,
      outputBackend,
      dest,
      outputDir,
      hlsTime,
      transcode,
      fallbackTranscode,
    })) {
      syncState = previousState;
      logger.info(`增量同步：状态文件 ${statePath}`);
    } else if (previousState) {
      logger.info('状态文件与当前输入/输出/编码配置不一致，执行全量处理');
    }
  }

  let epoch = values.epoch ?? env.CHANNEL_EPOCH ?? existingCatalog?.epoch ?? '';
  if (!epoch) epoch = new Date().toISOString();
  if (!Number.isFinite(Date.parse(epoch))) {
    throw new Error('--epoch 必须是 ISO 时间，例如 2026-01-01T00:00:00Z');
  }

  const channelName = String(
    values['channel-name']
    ?? env.CHANNEL_NAME
    ?? existingCatalog?.channelName
    ?? 'HLS Carousel',
  ).trim() || 'HLS Carousel';

  const needsOpenList = Boolean(openlistInput) || outputBackend === 'openlist';
  let client = null;
  if (needsOpenList) {
    if (!openlistUrl) {
      throw new Error('使用 OpenList 输入或 OPENLIST_URL 输出时需要设置 OPENLIST_URL（例如 http://openlist:5244）');
    }
    client = new OpenListClient({
      baseUrl: openlistUrl,
      token: env.OPENLIST_TOKEN ?? '',
      username: env.OPENLIST_USERNAME ?? '',
      password: env.OPENLIST_PASSWORD ?? '',
      userAgent: env.OPENLIST_USER_AGENT || 'hls-carousel/1.0',
      logger,
    });
  }
  const sourceUserAgent = client ? (env.OPENLIST_SOURCE_USER_AGENT || client.userAgent) : '';

  if (outputBackend === 'local') {
    await mkdir(outputDir, { recursive: true });
  }
  if (urlTemplate) {
    logger.info(`播放 URL 模板：${urlTemplate}`);
  } else {
    logger.warn('未配置 SEGMENT_PUBLIC_BASE / SEGMENT_URL_TEMPLATE：catalog 只写 path，channel 需要额外配置 URL 映射');
  }

  let videos;
  if (openlistInput) {
    let excludeDest = null;
    if (outputBackend === 'openlist') {
      const sourceRoot = normalizeOpenListPath(openlistInput);
      if (sourceRoot === dest) {
        throw new Error('INGEST_DEST 不能与 OpenList 源目录相同；请把源目录和 HLS 输出目录分开');
      }
      // Only exclude the output tree when it sits inside the source tree. If
      // the source itself lives under the output directory (e.g. .../originals),
      // it must not be filtered out.
      excludeDest = dest.startsWith(`${sourceRoot}/`) ? dest : null;
    }
    logger.info(`扫描 OpenList 目录：${openlistInput}`);
    videos = await collectOpenListVideos(client, openlistInput, { excludePath: excludeDest });
  } else {
    logger.info(`扫描本地目录：${path.resolve(inputPath)}`);
    videos = await collectLocalVideos(inputPath);
  }
  if (videos.length === 0) throw new Error('没有找到任何视频文件');
  const targetDescription = outputBackend === 'openlist'
    ? `OpenList ${dest}`
    : `本地目录 ${safeLocalJoin(outputDir, dest)}`;
  logger.info(`发现 ${videos.length} 个视频（按路径排序），输出：${targetDescription}`);

  if (outputBackend === 'openlist') {
    await client.ensureDir(dest);
  }

  const stateByKey = new Map((syncState?.videos ?? []).map((item) => [item.key, item]));
  const baseState = {
    version: 1,
    input: { kind: inputKind, root: inputRoot },
    output: {
      backend: outputBackend,
      dest,
      outputDir: outputBackend === 'local' ? outputDir : null,
    },
    settings: { hlsTime, transcode, fallbackTranscode },
  };
  const checkpointVideos = new Map(
    (syncState?.videos ?? []).map((item) => [item.key, item]),
  );
  const currentKeys = new Set(videos.map((video) => video.key));
  const removedCount = syncState
    ? syncState.videos.filter((item) => !currentKeys.has(item.key)).length
    : 0;
  const catalogSegments = [];
  const nextVideos = [];
  let processed = 0;
  let skipped = 0;
  let index = 0;

  for (const video of videos) {
    index += 1;
    const title = titleFromPath(video.title);
    const videoId = `${slugify(title, 'video', 28)}-${shortHash(video.key, 8)}`;
    const existingVideo = incremental ? stateByKey.get(video.key) : null;
    const unchanged = Boolean(
      existingVideo
      && existingVideo.videoId === videoId
      && existingVideo.title === title
      && existingVideo.size === video.size
      && String(existingVideo.modified ?? '') === String(video.modified ?? '')
      && Array.isArray(existingVideo.segments)
      && existingVideo.segments.length > 0,
    );

    if (unchanged) {
      const nextSegments = existingVideo.segments.map((segment) => {
        const url = urlTemplate && segment.path
          ? applySegmentUrlTemplate(urlTemplate, segment.path)
          : segment.url;
        return {
          path: segment.path,
          duration: segment.duration,
          ...(url ? { url } : {}),
        };
      });
      for (const segment of nextSegments) {
        catalogSegments.push({
          path: segment.path,
          ...(segment.url ? { url: segment.url } : {}),
          duration: segment.duration,
          video: videoId,
          title,
        });
      }
      nextVideos.push({
        key: video.key,
        kind: video.kind,
        title,
        size: video.size ?? null,
        modified: String(video.modified ?? ''),
        videoId,
        segments: nextSegments,
      });
      skipped += 1;
      continue;
    }

    processed += 1;
    const videoDest = joinOpenListPath(dest, videoId);
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'olhls-'));
    const outDir = path.join(tempDir, 'hls');
    logger.info(`[${index}/${videos.length}] ${title} -> ${videoId}`);

    try {
      let sourcePath;
      if (video.kind === 'local') {
        sourcePath = video.absolutePath;
      } else {
        const rawUrl = await client.rawUrl(video.remotePath, { userAgent: sourceUserAgent });
        sourcePath = path.join(tempDir, `source${extName(video.title) || '.bin'}`);
        logger.info(`  下载源文件：${video.remotePath}`);
        await client.downloadToFile(rawUrl, sourcePath, { userAgent: sourceUserAgent });
      }

      const segments = await buildHls({
        ffmpegPath,
        sourcePath,
        outDir,
        hlsTime,
        transcode,
        fallbackTranscode,
      });
      const totalSegmentSeconds = segments.reduce((sum, segment) => sum + segment.duration, 0);
      const longestSegment = Math.max(...segments.map((segment) => segment.duration));
      logger.info(`  已生成 ${segments.length} 个分片，共 ${totalSegmentSeconds.toFixed(1)} 秒，最长 ${longestSegment.toFixed(1)} 秒`);
      if (longestSegment > hlsTime * 2.5 + 1) {
        logger.warn(
          `  分片明显长于 HLS_TIME=${hlsTime}（源文件关键帧间隔较大）。`
          + ' 这会让直播窗口/同步粒度变粗；需要更短分片请加 --transcode。',
        );
      }

      if (outputBackend === 'local') {
        await mkdir(safeLocalJoin(outputDir, videoDest), { recursive: true });
      } else {
        await client.ensureDir(videoDest);
      }

      let written = 0;
      await mapLimit(segments, concurrency, async (segment) => {
        const logicalPath = joinOpenListPath(videoDest, segment.fileName);
        if (outputBackend === 'openlist') {
          await client.uploadFile(segment.localPath, logicalPath);
        } else {
          await copyFile(segment.localPath, safeLocalJoin(outputDir, logicalPath));
        }
        written += 1;
        if (written % 25 === 0 || written === segments.length) {
          logger.info(`  已${outputBackend === 'openlist' ? '上传' : '写入'} ${written}/${segments.length}`);
        }
      });

      const nextSegments = segments.map((segment) => {
        const logicalPath = joinOpenListPath(videoDest, segment.fileName);
        const url = urlTemplate ? applySegmentUrlTemplate(urlTemplate, logicalPath) : null;
        return {
          path: logicalPath,
          duration: segment.duration,
          ...(url ? { url } : {}),
        };
      });
      for (const segment of nextSegments) {
        catalogSegments.push({
          path: segment.path,
          ...(segment.url ? { url: segment.url } : {}),
          duration: segment.duration,
          video: videoId,
          title,
        });
      }
      nextVideos.push({
        key: video.key,
        kind: video.kind,
        title,
        size: video.size ?? null,
        modified: String(video.modified ?? ''),
        videoId,
        segments: nextSegments,
      });
      checkpointVideos.set(video.key, nextVideos[nextVideos.length - 1]);
      await writeJsonAtomic(statePath, {
        ...baseState,
        videos: [...checkpointVideos.values()],
      });
      logger.info(`  断点已保存：${index}/${videos.length}，已处理 ${processed} 个视频`);
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  const nextState = {
    ...baseState,
    videos: nextVideos,
  };
  const catalog = {
    version: 1,
    channelName,
    generatedAt: new Date().toISOString(),
    epoch,
    segments: catalogSegments,
  };
  const catalogChanged = !catalogContentEqual(existingCatalog, catalog);
  const stateChanged = !syncState || JSON.stringify(syncState) !== JSON.stringify(nextState);

  if (catalogChanged) {
    parseCatalog(catalog);
    await writeJsonAtomic(catalogPath, catalog);
  }
  if (stateChanged) {
    await writeJsonAtomic(statePath, nextState);
  }

  const totalSeconds = catalogSegments.reduce((sum, segment) => sum + segment.duration, 0);
  if (!catalogChanged && !stateChanged) {
    logger.info(`没有变化：${videos.length} 个视频，${catalogSegments.length} 个分片`);
    return;
  }
  logger.info(
    `完成：${videos.length} 个视频（处理 ${processed}，跳过 ${skipped}，移除 ${removedCount}），`
    + `${catalogSegments.length} 个分片，${totalSeconds.toFixed(1)} 秒一轮 -> ${catalogPath}`,
  );
}

main().catch((error) => {
  logger.error(error.message);
  process.exitCode = 1;
});
