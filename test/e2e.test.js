import { spawn, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CatalogStore } from '../src/catalog.js';
import { loadConfig } from '../src/config.js';
import { OpenListClient } from '../src/openlist.js';
import { LinkResolver, createServer } from '../src/server.js';
import {
  shortHash,
  slugify,
  titleFromPath,
} from '../src/util.js';
import { startMockOpenList } from './helpers/mock-openlist.js';
import { startStaticServer } from './helpers/static-server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const quietLogger = { info() {}, warn() {}, error() {} };

function ffmpegAvailable() {
  const result = spawnSync(FFMPEG, ['-version'], { encoding: 'utf8' });
  return !result.error && result.status === 0;
}

function generateTestVideo(filePath, frequency) {
  const result = spawnSync(FFMPEG, [
    '-hide_banner',
    '-loglevel', 'error',
    '-y',
    '-f', 'lavfi',
    '-i', 'testsrc2=size=320x240:rate=25:duration=4',
    '-f', 'lavfi',
    '-i', `sine=frequency=${frequency}:sample_rate=44100:duration=4`,
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-pix_fmt', 'yuv420p',
    '-g', '25',
    '-keyint_min', '25',
    '-sc_threshold', '0',
    '-c:a', 'aac',
    '-b:a', '64k',
    '-shortest',
    filePath,
  ], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.status, 0, `failed to generate test video:\n${result.stderr}`);
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
    let stdout = '';
    let stderr = '';
    const timer = options.timeout
      ? setTimeout(() => child.kill('SIGKILL'), options.timeout)
      : null;
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
  });
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function closeServer(server) {
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
}

test('ingest -> dynamic live playlist -> 302 direct playback (openlist + redirect)', {
  timeout: 180_000,
}, async (t) => {
  if (!ffmpegAvailable()) {
    t.skip('ffmpeg is not available; set FFMPEG_PATH or install ffmpeg');
    return;
  }

  const workDir = await mkdtemp(path.join(os.tmpdir(), 'olhls-e2e-'));
  const mediaDir = path.join(workDir, 'media');
  const catalogPath = path.join(workDir, 'catalog.json');
  await mkdir(mediaDir, { recursive: true });

  const mock = await startMockOpenList({ token: 'test-token' });
  t.after(async () => {
    await mock.close();
    await rm(workDir, { recursive: true, force: true });
  });

  generateTestVideo(path.join(mediaDir, '01-first.mp4'), 440);
  generateTestVideo(path.join(mediaDir, '02-second.mp4'), 880);

  const epoch = new Date(Date.now() - 3_600_000).toISOString();
  const ingest = await runCommand(process.execPath, [
    path.join(ROOT, 'src/ingest.js'),
    '--input', mediaDir,
    '--dest', '/hls/e2e',
    '--catalog', catalogPath,
    '--hls-time', '2',
    '--epoch', epoch,
    '--concurrency', '2',
  ], {
    cwd: ROOT,
    env: {
      ...process.env,
      OPENLIST_URL: mock.url,
      OPENLIST_TOKEN: mock.token,
      OPENLIST_USERNAME: '',
      OPENLIST_PASSWORD: '',
      SEGMENT_PUBLIC_BASE: `${mock.url}/d`,
      FFMPEG_PATH: FFMPEG,
    },
    timeout: 120_000,
  });
  assert.equal(ingest.status, 0, `ingest failed\nstdout:\n${ingest.stdout}\nstderr:\n${ingest.stderr}`);
  assert.equal(mock.stats.uploads > 0, true);

  const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
  assert.equal(catalog.segments.length >= 2, true);
  assert.equal(catalog.epoch, epoch);
  assert.equal(catalog.segments.every((segment) => segment.path.startsWith('/hls/e2e/')), true);
  assert.equal(catalog.segments.every((segment) => mock.files.has(segment.path)), true);

  // ── direct mode: playlist points at OpenList /d/, which 302s to the CDN ─────
  const directConfig = loadConfig({
    PORT: '0',
    CATALOG_PATH: catalogPath,
    SEGMENT_MODE: 'direct',
    SEGMENT_PUBLIC_BASE: `${mock.url}/d`,
    HLS_WINDOW: '3',
  });
  const directServer = createServer({
    config: directConfig,
    catalogStore: new CatalogStore(catalogPath),
    logger: quietLogger,
  });
  const directUrl = await listen(directServer);
  t.after(() => closeServer(directServer));

  const playlistResponse = await fetch(`${directUrl}/live.m3u8`);
  assert.equal(playlistResponse.status, 200);
  assert.match(playlistResponse.headers.get('content-type') ?? '', /mpegurl/i);
  const playlist = await playlistResponse.text();
  assert.match(playlist, /^#EXTM3U/);
  assert.doesNotMatch(playlist, /#EXT-X-ENDLIST/);
  const segmentUris = playlist.split('\n').filter((line) => line && !line.startsWith('#'));
  assert.equal(segmentUris.length >= 1, true);
  assert.equal(segmentUris.every((uri) => uri.startsWith(`${mock.url}/d/hls/e2e/`)), true);

  const redirectResponse = await fetch(segmentUris[0], { redirect: 'manual' });
  assert.equal(redirectResponse.status, 302);
  assert.match(redirectResponse.headers.get('location') ?? '', /\/blob\//);
  assert.equal(mock.stats.dRequests, 1);
  const blobResponse = await fetch(redirectResponse.headers.get('location'));
  assert.equal(blobResponse.status, 200);
  const blob = Buffer.from(await blobResponse.arrayBuffer());
  assert.equal(blob[0], 0x47, 'segment should be an MPEG-TS packet');

  const healthResponse = await fetch(`${directUrl}/healthz`);
  assert.equal(healthResponse.status, 200);
  const health = await healthResponse.json();
  assert.equal(health.ok, true);
  assert.equal(health.mode, 'direct');
  assert.equal(health.channelName, 'HLS Carousel');

  const nowResponse = await fetch(`${directUrl}/api/now`);
  assert.equal(nowResponse.status, 200);
  const now = await nowResponse.json();
  assert.equal(now.ok, true);
  assert.equal(now.segment.offsetSeconds < now.segment.durationSeconds, true);

  // Let ffmpeg itself load the live playlist, follow per-segment 302s and
  // decode MPEG-TS. This is the closest available equivalent to VLC in CI.
  const playback = await runCommand(FFMPEG, [
    '-hide_banner',
    '-loglevel', 'error',
    '-i', `${directUrl}/live.m3u8`,
    '-t', '3',
    '-f', 'null',
    '-',
  ], { timeout: 60_000 });
  assert.equal(playback.status, 0, `ffmpeg HLS playback failed:\n${playback.stderr}`);

  // ── redirect mode: channel resolves the 115 link per UA and caches it ──────
  const client = new OpenListClient({
    baseUrl: mock.url,
    token: mock.token,
    userAgent: 'e2e-test',
  });
  const resolver = new LinkResolver({ client, ttlMs: 60_000 });
  const redirectConfig = loadConfig({
    PORT: '0',
    CATALOG_PATH: catalogPath,
    SEGMENT_MODE: 'redirect',
    OPENLIST_URL: mock.url,
    OPENLIST_TOKEN: mock.token,
    HLS_WINDOW: '3',
  });
  const redirectServer = createServer({
    config: redirectConfig,
    catalogStore: new CatalogStore(catalogPath),
    resolver,
    logger: quietLogger,
  });
  const redirectUrl = await listen(redirectServer);
  t.after(() => closeServer(redirectServer));

  const redirectPlaylistResponse = await fetch(`${redirectUrl}/live.m3u8`);
  assert.equal(redirectPlaylistResponse.status, 200);
  const redirectPlaylist = await redirectPlaylistResponse.text();
  const relativeUris = redirectPlaylist.split('\n').filter((line) => line && !line.startsWith('#'));
  assert.equal(relativeUris.length >= 1, true);
  assert.equal(relativeUris.every((uri) => uri.startsWith('s/')), true);
  const segmentUrl = new URL(relativeUris[0], `${redirectUrl}/live.m3u8`).toString();

  const before = mock.stats.gets;
  const first = await fetch(segmentUrl, { redirect: 'manual' });
  assert.equal(first.status, 302);
  assert.match(first.headers.get('location') ?? '', /\/blob\//);
  assert.equal(mock.stats.gets, before + 1);

  const second = await fetch(segmentUrl, { redirect: 'manual' });
  assert.equal(second.status, 302);
  assert.equal(mock.stats.gets, before + 1, 'same UA should reuse the cached 115 link');

  const resolvedBlob = await fetch(second.headers.get('location'));
  assert.equal(resolvedBlob.status, 200);
  const resolvedA = Buffer.from(await resolvedBlob.arrayBuffer());
  assert.equal(resolvedA[0], 0x47);

  const redirectPlayback = await runCommand(FFMPEG, [
    '-hide_banner',
    '-loglevel', 'error',
    '-i', `${redirectUrl}/live.m3u8`,
    '-t', '2',
    '-f', 'null',
    '-',
  ], { timeout: 60_000 });
  assert.equal(redirectPlayback.status, 0, `ffmpeg HLS playback (redirect mode) failed:\n${redirectPlayback.stderr}`);
});

test('ingest can read sources from OpenList and skips its own output subtree', {
  timeout: 120_000,
}, async (t) => {
  if (!ffmpegAvailable()) {
    t.skip('ffmpeg is not available; set FFMPEG_PATH or install ffmpeg');
    return;
  }

  const workDir = await mkdtemp(path.join(os.tmpdir(), 'olhls-openlist-input-'));
  const sourceFile = path.join(workDir, 'movie.mp4');
  const catalogPath = path.join(workDir, 'catalog.json');
  t.after(() => rm(workDir, { recursive: true, force: true }));

  generateTestVideo(sourceFile, 660);
  const sourceBuffer = await readFile(sourceFile);

  const mock = await startMockOpenList({ token: 'source-token' });
  t.after(() => mock.close());
  mock.files.set('/source/movie.mp4', sourceBuffer);
  // A stale HLS segment in the output subtree must not be picked up as a source.
  mock.files.set('/source/hls/channel/old/seg_00000.ts', Buffer.from('old segment'));
  for (const dir of ['/source', '/source/hls', '/source/hls/channel', '/source/hls/channel/old']) {
    mock.dirs.add(dir);
  }

  const ingest = await runCommand(process.execPath, [
    path.join(ROOT, 'src/ingest.js'),
    '--openlist-input', '/source',
    '--dest', '/source/hls/channel',
    '--catalog', catalogPath,
    '--hls-time', '2',
    '--concurrency', '2',
  ], {
    cwd: ROOT,
    env: {
      ...process.env,
      OPENLIST_URL: mock.url,
      OPENLIST_TOKEN: mock.token,
      OPENLIST_USERNAME: '',
      OPENLIST_PASSWORD: '',
      FFMPEG_PATH: FFMPEG,
    },
    timeout: 90_000,
  });
  assert.equal(ingest.status, 0, `ingest failed\nstdout:\n${ingest.stdout}\nstderr:\n${ingest.stderr}`);
  assert.equal(mock.stats.gets > 0, true);
  assert.equal(mock.stats.listRequests > 0, true);

  const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
  assert.equal(catalog.segments.length > 0, true);
  assert.equal(catalog.segments.every((segment) => segment.path.startsWith('/source/hls/channel/')), true);
  assert.equal(catalog.segments.every((segment) => segment.title === 'movie'), true);
  assert.equal(new Set(catalog.segments.map((segment) => segment.video)).size, 1);
  assert.equal(catalog.segments.every((segment) => mock.files.has(segment.path)), true);
  assert.equal(mock.files.get('/source/hls/channel/old/seg_00000.ts').toString(), 'old segment');
});

test('local output backend + catalog URL fields work without OpenList', {
  timeout: 120_000,
}, async (t) => {
  if (!ffmpegAvailable()) {
    t.skip('ffmpeg is not available; set FFMPEG_PATH or install ffmpeg');
    return;
  }

  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hls-carousel-local-'));
  const mediaDir = path.join(workDir, 'media');
  const outputDir = path.join(workDir, 'www');
  const catalogPath = path.join(workDir, 'catalog.json');
  await mkdir(mediaDir, { recursive: true });
  t.after(() => rm(workDir, { recursive: true, force: true }));

  generateTestVideo(path.join(mediaDir, 'local-only.mp4'), 550);

  const staticServer = await startStaticServer(outputDir);
  t.after(() => staticServer.close());

  const epoch = new Date(Date.now() - 1_800_000).toISOString();
  const ingest = await runCommand(process.execPath, [
    path.join(ROOT, 'src/ingest.js'),
    '--input', mediaDir,
    '--output', 'local',
    '--output-dir', outputDir,
    '--dest', '/channel',
    '--catalog', catalogPath,
    '--hls-time', '2',
    '--epoch', epoch,
    '--concurrency', '2',
  ], {
    cwd: ROOT,
    env: {
      ...process.env,
      OPENLIST_URL: '',
      OPENLIST_TOKEN: '',
      OPENLIST_USERNAME: '',
      OPENLIST_PASSWORD: '',
      OPENLIST_PUBLIC_BASE: '',
      OUTPUT_BACKEND: 'local',
      SEGMENT_URL_TEMPLATE: '',
      SEGMENT_PUBLIC_BASE: staticServer.url,
      FFMPEG_PATH: FFMPEG,
    },
    timeout: 90_000,
  });
  assert.equal(ingest.status, 0, `ingest failed\nstdout:\n${ingest.stdout}\nstderr:\n${ingest.stderr}`);

  const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
  assert.equal(catalog.segments.length > 0, true);
  for (const segment of catalog.segments) {
    assert.equal(segment.url, `${staticServer.url}${segment.path}`);
    const bytes = await readFile(path.join(outputDir, segment.path));
    assert.equal(bytes[0], 0x47);
  }

  // No SEGMENT_PUBLIC_BASE / SEGMENT_URL_TEMPLATE: the channel must use the
  // ready-to-play URLs embedded in the catalog.
  const config = loadConfig({
    PORT: '0',
    CATALOG_PATH: catalogPath,
    SEGMENT_MODE: 'direct',
    HLS_WINDOW: '3',
  });
  assert.equal(config.segmentUrlTemplate, null);
  const server = createServer({
    config,
    catalogStore: new CatalogStore(catalogPath),
    logger: quietLogger,
  });
  const channelUrl = await listen(server);
  t.after(() => closeServer(server));

  const playlistResponse = await fetch(`${channelUrl}/live.m3u8`);
  assert.equal(playlistResponse.status, 200);
  const playlist = await playlistResponse.text();
  const uris = playlist.split('\n').filter((line) => line && !line.startsWith('#'));
  assert.equal(uris.length > 0, true);
  assert.equal(uris.every((uri) => uri.startsWith(`${staticServer.url}/channel/`)), true);

  const playback = await runCommand(FFMPEG, [
    '-hide_banner',
    '-loglevel', 'error',
    '-i', `${channelUrl}/live.m3u8`,
    '-t', '2',
    '-f', 'null',
    '-',
  ], { timeout: 60_000 });
  assert.equal(playback.status, 0, `ffmpeg HLS playback failed:\n${playback.stderr}`);
});

test('incremental sync processes only added/changed videos and drops removed ones', {
  timeout: 180_000,
}, async (t) => {
  if (!ffmpegAvailable()) {
    t.skip('ffmpeg is not available; set FFMPEG_PATH or install ffmpeg');
    return;
  }

  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hls-carousel-incremental-'));
  const mediaDir = path.join(workDir, 'media');
  const catalogPath = path.join(workDir, 'catalog.json');
  await mkdir(mediaDir, { recursive: true });

  const mock = await startMockOpenList({ token: 'incremental-token' });
  t.after(async () => {
    await mock.close();
    await rm(workDir, { recursive: true, force: true });
  });

  generateTestVideo(path.join(mediaDir, '01-first.mp4'), 440);
  generateTestVideo(path.join(mediaDir, '02-second.mp4'), 550);

  const runIngest = (extra = []) => runCommand(process.execPath, [
    path.join(ROOT, 'src/ingest.js'),
    '--input', mediaDir,
    '--dest', '/hls/inc',
    '--catalog', catalogPath,
    '--hls-time', '2',
    '--concurrency', '2',
    ...extra,
  ], {
    cwd: ROOT,
    env: {
      ...process.env,
      OPENLIST_URL: mock.url,
      OPENLIST_TOKEN: mock.token,
      OPENLIST_USERNAME: '',
      OPENLIST_PASSWORD: '',
      OPENLIST_PUBLIC_BASE: '',
      SEGMENT_PUBLIC_BASE: `${mock.url}/d`,
      OUTPUT_BACKEND: 'openlist',
      FFMPEG_PATH: FFMPEG,
    },
    timeout: 120_000,
  });

  const first = await runIngest();
  assert.equal(first.status, 0, `initial ingest failed\n${first.stdout}\n${first.stderr}`);
  const uploadsAfterFirst = mock.stats.uploads;
  assert.equal(uploadsAfterFirst > 0, true);
  const firstCatalog = JSON.parse(await readFile(catalogPath, 'utf8'));
  const firstVideo = firstCatalog.segments.find((segment) => segment.title === '01-first').video;
  assert.equal(firstCatalog.segments.length > 0, true);
  await readFile(`${catalogPath}.state.json`, 'utf8'); // state file exists
  const catalogStatBeforeNoChange = await stat(catalogPath);
  const stateStatBeforeNoChange = await stat(`${catalogPath}.state.json`);

  const noChange = await runIngest(['--incremental']);
  assert.equal(noChange.status, 0, `no-change incremental failed\n${noChange.stdout}\n${noChange.stderr}`);
  assert.equal(mock.stats.uploads, uploadsAfterFirst, 'unchanged videos must not be re-uploaded');
  assert.equal((await stat(catalogPath)).mtimeMs, catalogStatBeforeNoChange.mtimeMs);
  assert.equal((await stat(`${catalogPath}.state.json`)).mtimeMs, stateStatBeforeNoChange.mtimeMs);

  generateTestVideo(path.join(mediaDir, '03-third.mp4'), 660);
  const added = await runIngest(['--incremental']);
  assert.equal(added.status, 0, `add incremental failed\n${added.stdout}\n${added.stderr}`);
  assert.equal(mock.stats.uploads > uploadsAfterFirst, true, 'the new video must be processed');
  const afterAdd = JSON.parse(await readFile(catalogPath, 'utf8'));
  assert.equal(new Set(afterAdd.segments.map((segment) => segment.video)).size, 3);
  const uploadsAfterAdd = mock.stats.uploads;

  await unlink(path.join(mediaDir, '01-first.mp4'));
  const removed = await runIngest(['--incremental']);
  assert.equal(removed.status, 0, `remove incremental failed\n${removed.stdout}\n${removed.stderr}`);
  assert.equal(mock.stats.uploads, uploadsAfterAdd, 'removing a video must not upload anything');
  const afterRemove = JSON.parse(await readFile(catalogPath, 'utf8'));
  assert.equal(new Set(afterRemove.segments.map((segment) => segment.video)).size, 2);
  assert.equal(afterRemove.segments.some((segment) => segment.video === firstVideo), false);
});

test('incremental ingest saves a per-video checkpoint and resumes after a failure', {
  timeout: 180_000,
}, async (t) => {
  if (!ffmpegAvailable()) {
    t.skip('ffmpeg is not available; set FFMPEG_PATH or install ffmpeg');
    return;
  }

  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hls-carousel-checkpoint-'));
  const mediaDir = path.join(workDir, 'media');
  const catalogPath = path.join(workDir, 'catalog.json');
  const statePath = `${catalogPath}.state.json`;
  await mkdir(mediaDir, { recursive: true });
  generateTestVideo(path.join(mediaDir, 'first.mp4'), 330);
  generateTestVideo(path.join(mediaDir, 'second.mp4'), 550);

  const secondId = `${slugify(titleFromPath('second.mp4'), 'video', 28)}-${shortHash('second.mp4', 8)}`;
  let failSecond = true;
  const mock = await startMockOpenList({
    token: 'checkpoint-token',
    onUpload: ({ filePath }) => {
      if (failSecond && filePath.startsWith(`/hls/checkpoint/${secondId}/`)) {
        return { code: 403, message: 'simulated upload failure' };
      }
      return null;
    },
  });
  t.after(async () => {
    await mock.close();
    await rm(workDir, { recursive: true, force: true });
  });

  const runIngest = (extra = []) => runCommand(process.execPath, [
    path.join(ROOT, 'src/ingest.js'),
    '--input', mediaDir,
    '--dest', '/hls/checkpoint',
    '--catalog', catalogPath,
    '--hls-time', '2',
    '--concurrency', '1',
    ...extra,
  ], {
    cwd: ROOT,
    env: {
      ...process.env,
      OPENLIST_URL: mock.url,
      OPENLIST_TOKEN: mock.token,
      OPENLIST_USERNAME: '',
      OPENLIST_PASSWORD: '',
      OPENLIST_PUBLIC_BASE: '',
      SEGMENT_PUBLIC_BASE: `${mock.url}/d`,
      OUTPUT_BACKEND: 'openlist',
      FFMPEG_PATH: FFMPEG,
    },
    timeout: 120_000,
  });

  const failed = await runIngest(['--incremental']);
  assert.notEqual(failed.status, 0);
  const checkpoint = JSON.parse(await readFile(statePath, 'utf8'));
  assert.deepEqual(checkpoint.videos.map((video) => video.key), ['first.mp4']);
  await assert.rejects(readFile(catalogPath));
  const uploadsAfterFailure = mock.stats.uploads;

  failSecond = false;
  const resumed = await runIngest(['--incremental']);
  assert.equal(resumed.status, 0, `resume failed\n${resumed.stdout}\n${resumed.stderr}`);
  const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
  assert.equal(new Set(catalog.segments.map((segment) => segment.video)).size, 2);
  const secondSegments = catalog.segments.filter((segment) => segment.title === 'second').length;
  assert.equal(secondSegments > 0, true);
  assert.equal(
    mock.stats.uploads - uploadsAfterFailure,
    secondSegments,
    'the first video must not be uploaded again after resume',
  );
});

test('sync.js processes multiple configured channels in one run', {
  timeout: 180_000,
}, async (t) => {
  if (!ffmpegAvailable()) {
    t.skip('ffmpeg is not available; set FFMPEG_PATH or install ffmpeg');
    return;
  }

  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hls-carousel-multi-sync-'));
  const mediaOne = path.join(workDir, 'media-one');
  const mediaTwo = path.join(workDir, 'media-two');
  const catalogOne = path.join(workDir, 'catalogs', 'one.json');
  const catalogTwo = path.join(workDir, 'catalogs', 'two.json');
  const channelsFile = path.join(workDir, 'channels.json');
  await mkdir(mediaOne, { recursive: true });
  await mkdir(mediaTwo, { recursive: true });
  generateTestVideo(path.join(mediaOne, 'episode-1.mp4'), 330);
  generateTestVideo(path.join(mediaTwo, 'film-1.mp4'), 770);
  await writeFile(channelsFile, JSON.stringify({
    channels: [
      {
        id: 'one',
        name: 'Channel One',
        source: { type: 'local', path: mediaOne },
        dest: '/one',
        catalog: catalogOne,
        hlsTime: 2,
        concurrency: 2,
      },
      {
        id: 'two',
        name: 'Channel Two',
        source: { type: 'local', path: mediaTwo },
        dest: '/two',
        catalog: catalogTwo,
        hlsTime: 2,
        concurrency: 2,
      },
      {
        id: 'manual',
        name: 'Manual Catalog',
        catalog: path.join(workDir, 'manual.json'),
      },
    ],
  }));

  t.after(() => rm(workDir, { recursive: true, force: true }));
  const result = await runCommand(process.execPath, [
    path.join(ROOT, 'src/sync.js'),
    '--once',
  ], {
    cwd: ROOT,
    env: {
      ...process.env,
      CHANNELS_FILE: channelsFile,
      OUTPUT_BACKEND: 'local',
      OUTPUT_DIR: path.join(workDir, 'hls'),
      SEGMENT_PUBLIC_BASE: 'https://cdn.example.com/',
      INGEST_INPUT: '',
      INGEST_OPENLIST_INPUT: '',
      FFMPEG_PATH: FFMPEG,
    },
    timeout: 120_000,
  });
  assert.equal(result.status, 0, `multi-channel sync failed\n${result.stdout}\n${result.stderr}`);

  const one = JSON.parse(await readFile(catalogOne, 'utf8'));
  const two = JSON.parse(await readFile(catalogTwo, 'utf8'));
  assert.equal(one.channelName, 'Channel One');
  assert.equal(two.channelName, 'Channel Two');
  assert.equal(one.segments.some((segment) => segment.path.startsWith('/one/')), true);
  assert.equal(two.segments.some((segment) => segment.path.startsWith('/two/')), true);
  assert.equal(one.segments[0].url.startsWith('https://cdn.example.com/one/'), true);
  assert.equal(two.segments[0].url.startsWith('https://cdn.example.com/two/'), true);
  await assert.rejects(readFile(path.join(workDir, 'manual.json')));
});
