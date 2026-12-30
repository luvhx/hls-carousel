import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ChannelConfigError,
  loadChannelsConfig,
} from '../src/channels.js';
import { CatalogStore } from '../src/catalog.js';
import { loadConfig } from '../src/config.js';
import { createServer } from '../src/server.js';

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

test('loads channel config with defaults and per-channel overrides', async (t) => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hls-carousel-channels-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const filePath = path.join(workDir, 'channels.json');
  await writeFile(filePath, JSON.stringify({
    defaultChannel: 'anime',
    channels: [
      {
        id: 'anime',
        name: 'Anime',
        source: { type: 'openlist', path: '/115/Anime/' },
        dest: '/hls/anime',
      },
      {
        id: 'local',
        source: { type: 'local', path: 'videos' },
        dest: '/hls/local',
        hlsTime: 5,
        concurrency: 2,
        window: 4,
      },
    ],
  }));

  const config = await loadChannelsConfig({ CHANNELS_FILE: filePath });
  assert.equal(config.defaultChannel, 'anime');
  assert.equal(config.channels.length, 2);
  const [anime, local] = config.channels;
  assert.equal(anime.source.type, 'openlist');
  assert.equal(anime.source.path, '/115/Anime');
  assert.equal(anime.catalogPath, path.join(workDir, 'channels', 'anime', 'catalog.json'));
  assert.equal(anime.statePath, `${anime.catalogPath}.state.json`);
  assert.equal(anime.hlsTime, null);
  assert.equal(anime.concurrency, null);
  assert.equal(local.name, 'local');
  assert.equal(local.source.type, 'local');
  assert.equal(local.source.path, path.join(workDir, 'videos'));
  assert.equal(local.hlsTime, 5);
  assert.equal(local.concurrency, 2);
  assert.equal(local.window, 4);
});

test('rejects invalid channel configs', async (t) => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hls-carousel-channels-bad-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  async function writeConfig(value) {
    const filePath = path.join(workDir, `channels-${Math.random().toString(36).slice(2)}.json`);
    await writeFile(filePath, JSON.stringify(value));
    return filePath;
  }

  async function expectInvalid(value) {
    const filePath = await writeConfig(value);
    await assert.rejects(loadChannelsConfig({ CHANNELS_FILE: filePath }), ChannelConfigError);
  }

  await expectInvalid({
    channels: [
      { id: 'a', source: { type: 'openlist', path: '/a' }, dest: '/hls/a' },
      { id: 'a', source: { type: 'openlist', path: '/b' }, dest: '/hls/b' },
    ],
  });
  await expectInvalid({
    channels: [
      { id: 'a', source: { type: 'ftp', path: '/a' }, dest: '/hls/a' },
    ],
  });
  await expectInvalid({
    channels: [
      { id: 'healthz', source: { type: 'openlist', path: '/a' }, dest: '/hls/a' },
    ],
  });
  await expectInvalid({
    channels: [
      { id: 'a', dest: '/hls/a' },
    ],
  });
  await expectInvalid({
    defaultChannel: 'nope',
    channels: [
      { id: 'a', source: { type: 'openlist', path: '/a' }, dest: '/hls/a' },
    ],
  });
  await expectInvalid({
    channels: [
      { id: 'a', source: { type: 'openlist', path: '/a' }, dest: '/hls/shared' },
      { id: 'b', source: { type: 'openlist', path: '/b' }, dest: '/hls/shared' },
    ],
  });
  await expectInvalid({
    channels: [
      {
        id: 'a',
        source: { type: 'openlist', path: '/a' },
        dest: '/hls/a',
        segmentUrlTemplate: 'https://cdn.example.com/no-placeholder',
      },
    ],
  });

  await assert.rejects(
    loadChannelsConfig({ CHANNELS_FILE: path.join(workDir, 'missing.json') }),
    ChannelConfigError,
  );
});

test('a single channel config automatically becomes the default channel', async (t) => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hls-carousel-single-channel-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const filePath = path.join(workDir, 'channels.json');
  await writeFile(filePath, JSON.stringify({
    channels: [{
      id: 'only',
      source: { type: 'openlist', path: '/115/only' },
      dest: '/hls/only',
    }],
  }));

  const config = await loadChannelsConfig({ CHANNELS_FILE: filePath });
  assert.equal(config.channels.length, 1);
  assert.equal(config.defaultChannel, 'only');
});

test('a channel without source is treated as a manual-catalog channel', async (t) => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hls-carousel-manual-channel-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const filePath = path.join(workDir, 'channels.json');
  await writeFile(filePath, JSON.stringify({
    channels: [{
      id: 'custom',
      name: 'Custom',
      catalog: 'custom-catalog.json',
    }],
  }));

  const config = await loadChannelsConfig({ CHANNELS_FILE: filePath });
  assert.equal(config.channels[0].source, null);
  assert.equal(config.channels[0].dest, null);
  assert.equal(config.channels[0].catalogPath, path.join(workDir, 'custom-catalog.json'));
});

test('serves multiple channels from one HTTP server', async (t) => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hls-carousel-multi-server-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const catalogDir = path.join(workDir, 'catalogs');
  await mkdir(catalogDir, { recursive: true });
  const now = new Date().toISOString();
  const catalogs = {
    anime: {
      version: 1,
      channelName: 'Anime Channel',
      epoch: now,
      segments: [{
        path: '/anime/seg.ts',
        url: 'https://cdn.example.com/anime.ts',
        duration: 10,
        video: 'anime-video',
        title: 'Anime Episode',
      }],
    },
    movie: {
      version: 1,
      channelName: 'Movie Channel',
      epoch: now,
      segments: [{
        path: '/movie/seg.ts',
        url: 'https://cdn.example.com/movie.ts',
        duration: 10,
        video: 'movie-video',
        title: 'Movie',
      }],
    },
  };
  const paths = {};
  for (const [id, catalog] of Object.entries(catalogs)) {
    paths[id] = path.join(catalogDir, `${id}.json`);
    await writeFile(paths[id], JSON.stringify(catalog));
  }

  const config = loadConfig({ SEGMENT_MODE: 'direct' });
  const channelConfig = (id) => ({
    ...config,
    catalogPath: paths[id],
  });
  const channels = [
    {
      id: 'anime',
      name: 'Anime',
      config: channelConfig('anime'),
      catalogStore: new CatalogStore(paths.anime),
      resolver: null,
    },
    {
      id: 'movie',
      name: 'Movie',
      config: {
        ...channelConfig('movie'),
        segmentUrlTemplate: 'https://tpl.example.com{path}',
      },
      catalogStore: new CatalogStore(paths.movie),
      resolver: null,
    },
  ];
  const server = createServer({
    config,
    channels,
    defaultChannel: 'anime',
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = await listen(server);

  const animePlaylist = await fetch(`${baseUrl}/anime/live.m3u8`);
  assert.equal(animePlaylist.status, 200);
  const animeText = await animePlaylist.text();
  assert.match(animeText, /#EXTM3U/);
  assert.match(animeText, /https:\/\/cdn\.example\.com\/anime\.ts/);

  const moviePlaylist = await fetch(`${baseUrl}/movie/live.m3u8`);
  assert.equal(moviePlaylist.status, 200);
  assert.match(await moviePlaylist.text(), /https:\/\/tpl\.example\.com\/movie\/seg\.ts/);

  const defaultPlaylist = await fetch(`${baseUrl}/live.m3u8`);
  assert.equal(defaultPlaylist.status, 200);
  assert.match(await defaultPlaylist.text(), /anime\.ts/);

  const channelPage = await fetch(`${baseUrl}/movie/`);
  assert.equal(channelPage.status, 200);
  assert.match(await channelPage.text(), /\/movie\/live\.m3u8/);

  const rootPage = await fetch(`${baseUrl}/`);
  assert.equal(rootPage.status, 200);
  const rootHtml = await rootPage.text();
  assert.match(rootHtml, /Anime Channel/);
  assert.match(rootHtml, /Movie Channel/);
  assert.match(rootHtml, /\/anime\/live\.m3u8/);

  const channelHealth = await fetch(`${baseUrl}/anime/healthz`);
  assert.equal(channelHealth.status, 200);
  assert.equal((await channelHealth.json()).channelId, 'anime');

  const rootHealth = await fetch(`${baseUrl}/healthz`);
  assert.equal(rootHealth.status, 200);
  const rootHealthJson = await rootHealth.json();
  assert.equal(rootHealthJson.channelCount, 2);
  assert.equal(rootHealthJson.availableChannels, 2);

  const missing = await fetch(`${baseUrl}/nope/live.m3u8`);
  assert.equal(missing.status, 404);
});

test('redirect-mode channel segments use the channel-relative s/ path', async (t) => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hls-carousel-multi-redirect-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const catalogPath = path.join(workDir, 'anime.json');
  await writeFile(catalogPath, JSON.stringify({
    version: 1,
    channelName: 'Anime Redirect',
    epoch: new Date().toISOString(),
    segments: [{
      path: '/anime/seg.ts',
      duration: 10,
      video: 'anime-video',
      title: 'Anime Episode',
    }],
  }));

  const config = loadConfig({
    SEGMENT_MODE: 'redirect',
    OPENLIST_URL: 'http://openlist.local:5244',
  });
  const resolver = {
    async resolve(segmentPath, userAgent) {
      return `https://upstream.example.com${segmentPath}?ua=${encodeURIComponent(userAgent)}`;
    },
    stats() {
      return { cached: 0, inflight: 0 };
    },
  };
  const server = createServer({
    config,
    channels: [{
      id: 'anime',
      name: 'Anime',
      config: { ...config, catalogPath },
      catalogStore: new CatalogStore(catalogPath),
      resolver,
    }],
    defaultChannel: 'anime',
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = await listen(server);

  const playlistResponse = await fetch(`${baseUrl}/anime/live.m3u8`);
  assert.equal(playlistResponse.status, 200);
  const playlist = await playlistResponse.text();
  const relativeSegment = playlist.split('\n').find((line) => line && !line.startsWith('#'));
  assert.match(relativeSegment, /^s\/[0-9a-f]{16}\.ts$/);

  const segmentUrl = new URL(relativeSegment, `${baseUrl}/anime/live.m3u8`);
  assert.equal(segmentUrl.pathname.startsWith('/anime/s/'), true);
  const segmentResponse = await fetch(segmentUrl, {
    redirect: 'manual',
    headers: { 'User-Agent': 'test-player' },
  });
  assert.equal(segmentResponse.status, 302);
  assert.match(
    segmentResponse.headers.get('location'),
    /^https:\/\/upstream\.example\.com\/anime\/seg\.ts\?ua=test-player$/,
  );

  const rootPlaylistResponse = await fetch(`${baseUrl}/live.m3u8`);
  assert.equal(rootPlaylistResponse.status, 200);
  const rootPlaylist = await rootPlaylistResponse.text();
  const rootRelative = rootPlaylist.split('\n').find((line) => line && !line.startsWith('#'));
  const rootSegmentUrl = new URL(rootRelative, `${baseUrl}/live.m3u8`);
  assert.equal(rootSegmentUrl.pathname.startsWith('/s/'), true);
});
