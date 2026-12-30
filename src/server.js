import http from 'node:http';
import { CatalogUnavailableError } from './catalog.js';
import { buildLivePlaylist, describeNow } from './schedule.js';
import {
  VERSION,
  applySegmentUrlTemplate,
  escapeHtml,
} from './util.js';

const PLAYLIST_PATHS = new Set(['/live.m3u8', '/index.m3u8', '/channel.m3u8']);

function sendText(res, status, text, headers = {}, method = 'GET') {
  const body = Buffer.from(text);
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    ...headers,
  });
  if (method === 'HEAD') res.end();
  else res.end(body);
}

function sendJson(res, status, value, method = 'GET', headers = {}) {
  sendText(res, status, `${JSON.stringify(value)}\n`, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  }, method);
}

function linkExpiryMs(urlString) {
  try {
    const url = new URL(urlString);
    // 115 uses ?t=<unix seconds> on its CDN URL; other providers use exp/expires.
    for (const key of ['t', 'exp', 'expires', 'expire', 'expired_at', 'deadline']) {
      const value = url.searchParams.get(key);
      if (!value) continue;
      const numeric = Number(value);
      if (Number.isFinite(numeric)) {
        if (numeric <= 0) continue; // e.g. 115's t=0 means "does not expire"
        return numeric > 1e12 ? numeric : numeric * 1000;
      }
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  } catch {
    // Fall through: an unparseable URL will be reported by the fetch/user agent.
  }
  return null;
}

/**
 * Resolves an OpenList/AList path to a short-lived upstream/CDN URL.
 *
 * Redirect mode uses this so OpenList's signing/password protection can stay on
 * and so links can be cached per (path, User-Agent). Some upstream links (e.g.
 * 115) are bound to the UA that requested them, hence the cache key includes
 * the player's UA.
 */
export class LinkResolver {
  constructor({ client, ttlMs = 300_000, maxEntries = 5_000, logger }) {
    this.client = client;
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.logger = logger;
    this.cache = new Map();
    this.inflight = new Map();
  }

  clear() {
    this.cache.clear();
  }

  stats() {
    return { cached: this.cache.size, inflight: this.inflight.size };
  }

  absoluteUrl(rawUrl) {
    try {
      return new URL(rawUrl, `${this.client.baseUrl}/`).toString();
    } catch {
      return rawUrl;
    }
  }

  cacheUntil(url) {
    const now = Date.now();
    let expiresAt = now + this.ttlMs;
    const upstreamExpiry = linkExpiryMs(url);
    if (upstreamExpiry) {
      // Leave a safety margin so a cached link never expires while a player is
      // about to use it. Links already about to expire are not cached at all.
      expiresAt = Math.min(expiresAt, upstreamExpiry - 60_000);
    }
    return expiresAt > now + 2_000 ? expiresAt : now;
  }

  store(key, url, expiresAt) {
    if (expiresAt <= Date.now()) return;
    if (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      this.cache.delete(oldestKey);
    }
    this.cache.set(key, { url, expiresAt });
  }

  async resolve(segmentPath, userAgent = '') {
    const key = `${segmentPath}\n${userAgent}`;
    const now = Date.now();
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > now) {
      // Refresh insertion order for a cheap LRU.
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached.url;
    }
    if (cached) this.cache.delete(key);

    const existing = this.inflight.get(key);
    if (existing) return existing;

    const promise = (async () => {
      const raw = await this.client.rawUrl(segmentPath, { userAgent });
      const url = this.absoluteUrl(raw);
      const expiresAt = this.cacheUntil(url);
      this.store(key, url, expiresAt);
      return url;
    })();

    this.inflight.set(key, promise);
    try {
      return await promise;
    } finally {
      this.inflight.delete(key);
    }
  }
}

function publicOrigin(req) {
  const forwardedProto = req.headers['x-forwarded-proto'];
  const proto = (Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto)?.split(',')[0]?.trim()
    || (req.socket.encrypted ? 'https' : 'http');
  const forwardedHost = req.headers['x-forwarded-host'];
  const host = (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost)?.split(',')[0]?.trim()
    || req.headers.host
    || 'localhost';
  return `${proto}://${host}`;
}

function htmlPage(catalog, context, config, nowMs, basePath = '', fallbackName = 'HLS Carousel') {
  const title = escapeHtml(catalog?.channelName ?? fallbackName);
  let body = '';
  if (catalog) {
    const now = describeNow(catalog, nowMs);
    const current = now.segment;
    const progress = current.durationSeconds > 0
      ? Math.min(100, (current.offsetSeconds / current.durationSeconds) * 100)
      : 0;
    body = `
      <p>当前节目：<strong>${escapeHtml(current.title)}</strong></p>
      <p>进度：${formatClock(current.offsetSeconds)} / ${formatClock(current.durationSeconds)}</p>
      <div class="progress"><span style="width:${progress.toFixed(2)}%"></span></div>
      <p>下一段：${escapeHtml(now.next.title)}</p>
      <p>频道已循环 <strong>${now.loop + 1}</strong> 轮，当前分片序号 <code>${now.sequence}</code>。</p>
    `;
  } else {
    body = '<p>目录尚未生成。请先运行一次 ingest。</p>';
  }

  const playlistUrl = `${publicOrigin(context.req)}${basePath}/live.m3u8`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; padding: 32px; background: #0f1115; color: #e8eaf0; font: 16px/1.6 system-ui, sans-serif; }
    main { max-width: 760px; margin: 0 auto; }
    h1 { font-size: 28px; margin: 0 0 8px; }
    .muted { color: #8b93a7; }
    code, pre { background: #171a21; border: 1px solid #252a35; border-radius: 8px; }
    code { padding: 2px 6px; }
    pre { padding: 14px; overflow: auto; }
    .progress { height: 6px; background: #252a35; border-radius: 99px; overflow: hidden; margin: 8px 0 16px; }
    .progress span { display: block; height: 100%; background: #5b8cff; }
    a { color: #8ab4ff; }
  </style>
</head>
<body>
  <main>
    <h1>${title}</h1>
    <p class="muted">HLS Carousel · v${VERSION} · ${escapeHtml(config.mode)} 模式</p>
    ${body}
    <p>用 VLC / Kodi / IPTV 播放器打开：</p>
    <pre>${escapeHtml(playlistUrl)}</pre>
    <p class="muted">例如：<code>vlc ${escapeHtml(playlistUrl)}</code></p>
    <p class="muted">视频分片由存储/直链提供，媒体字节不经过本服务。</p>
  </main>
</body>
</html>`;
}

function channelListPage(results, config, nowMs, req) {
  const origin = publicOrigin(req);
  const items = results.map(({ context, catalog, error }) => {
    const label = escapeHtml(catalog?.channelName ?? context.name ?? context.id);
    const playlist = `${origin}/${context.id}/live.m3u8`;
    let current = '尚未生成 catalog';
    if (catalog) {
      const info = describeNow(catalog, nowMs);
      current = `当前：${escapeHtml(info.segment.title)} · ${catalog.segments.length} 个分片`;
    } else if (error) {
      current = `尚未生成 catalog：${escapeHtml(error)}`;
    }
    return `
      <li>
        <h2><a href="/${context.id}/">${label}</a></h2>
        <pre>${escapeHtml(playlist)}</pre>
        <p class="muted">${current}</p>
      </li>`;
  }).join('');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>HLS Carousel 频道列表</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; padding: 32px; background: #0f1115; color: #e8eaf0; font: 16px/1.6 system-ui, sans-serif; }
    main { max-width: 760px; margin: 0 auto; }
    h1 { font-size: 28px; margin: 0 0 8px; }
    h2 { font-size: 20px; margin: 24px 0 6px; }
    ul { list-style: none; padding: 0; }
    .muted { color: #8b93a7; }
    code, pre { background: #171a21; border: 1px solid #252a35; border-radius: 8px; }
    pre { padding: 14px; overflow: auto; }
    a { color: #8ab4ff; }
  </style>
</head>
<body>
  <main>
    <h1>HLS Carousel</h1>
    <p class="muted">v${VERSION} · ${escapeHtml(config.mode)} 模式 · 点击频道名进入频道页</p>
    <ul>${items}</ul>
  </main>
</body>
</html>`;
}

function formatClock(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

export function createServer({
  config,
  catalogStore,
  resolver,
  channels = null,
  defaultChannel = null,
  logger,
  now = () => Date.now(),
}) {
  const multi = Array.isArray(channels) && channels.length > 0;
  const multiContexts = multi ? channels : [];
  const multiById = new Map(multiContexts.map((context) => [context.id, context]));
  const multiDefault = multi && defaultChannel
    ? (multiById.get(defaultChannel) ?? null)
    : null;

  async function multiLoadStatus(context) {
    try {
      const catalog = await context.catalogStore.get();
      return { context, catalog, error: null };
    } catch (error) {
      if (error instanceof CatalogUnavailableError) {
        return { context, catalog: null, error: error.message };
      }
      throw error;
    }
  }

  async function sendMultiPlaylist(context, method, res) {
    const channelConfig = context.config;
    let catalog;
    try {
      catalog = await context.catalogStore.get();
    } catch (error) {
      if (error instanceof CatalogUnavailableError) {
        sendText(res, 503, `${error.message}\n`, { 'Retry-After': '5' }, method);
        return;
      }
      throw error;
    }

    if (channelConfig.mode === 'redirect' && catalog.segments.some((segment) => !segment.path)) {
      sendText(res, 500, 'redirect mode requires every segment to have a path\n', {
        'Cache-Control': 'no-store',
      }, method);
      return;
    }

    const segmentUrl = (segment) => {
      if (channelConfig.mode === 'redirect') return `s/${segment.id}.ts`;
      if (channelConfig.segmentUrlTemplate && segment.path) {
        return applySegmentUrlTemplate(channelConfig.segmentUrlTemplate, segment.path);
      }
      if (segment.url) return segment.url;
      throw new Error(
        'cannot build segment URL: set SEGMENT_PUBLIC_BASE/SEGMENT_URL_TEMPLATE '
        + 'or add "url" fields to catalog segments',
      );
    };

    let playlist;
    try {
      playlist = buildLivePlaylist(catalog, now(), {
        window: channelConfig.window,
        segmentUrl,
        includeProgramDateTime: channelConfig.includeProgramDateTime,
      });
    } catch (error) {
      logger?.error(`cannot build playlist for ${context.id}: ${error.message}`);
      sendText(res, 500, `cannot build playlist: ${error.message}\n`, {
        'Cache-Control': 'no-store',
      }, method);
      return;
    }

    sendText(res, 200, playlist, {
      'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Pragma: 'no-cache',
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff',
    }, method);
  }

  async function sendMultiChannelPage(context, req, method, res) {
    let catalog = null;
    try {
      catalog = await context.catalogStore.get();
    } catch (error) {
      if (!(error instanceof CatalogUnavailableError)) throw error;
    }
    const basePath = `/${context.id}`;
    const html = htmlPage(
      catalog,
      { req },
      context.config,
      now(),
      basePath,
      context.name ?? 'HLS Carousel',
    );
    sendText(res, 200, html, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    }, method);
  }

  async function sendMultiChannelHealth(context, method, res) {
    const channelConfig = context.config;
    let catalog;
    try {
      catalog = await context.catalogStore.get();
    } catch (error) {
      if (error instanceof CatalogUnavailableError) {
        sendJson(res, 503, {
          ok: false,
          version: VERSION,
          mode: channelConfig.mode,
          channelId: context.id,
          error: error.message,
          uptimeSeconds: Math.round(process.uptime()),
        }, method);
        return;
      }
      throw error;
    }
    const info = describeNow(catalog, now());
    sendJson(res, 200, {
      ok: true,
      version: VERSION,
      mode: channelConfig.mode,
      channelId: context.id,
      segmentUrlSource: channelConfig.mode === 'redirect'
        ? 'openlist-redirect'
        : (channelConfig.segmentUrlTemplate ? 'url-template' : 'catalog-url'),
      channelName: catalog.channelName,
      segments: catalog.segments.length,
      totalSeconds: Number((catalog.totalMs / 1000).toFixed(3)),
      targetDuration: catalog.targetDuration,
      window: channelConfig.window,
      epoch: new Date(catalog.epochMs).toISOString(),
      serverTime: new Date(now()).toISOString(),
      current: {
        sequence: info.sequence,
        title: info.segment.title,
        offsetSeconds: info.segment.offsetSeconds,
      },
      linkCache: context.resolver?.stats() ?? null,
      uptimeSeconds: Math.round(process.uptime()),
    }, method);
  }

  async function sendMultiChannelNow(context, method, res) {
    let catalog;
    try {
      catalog = await context.catalogStore.get();
    } catch (error) {
      if (error instanceof CatalogUnavailableError) {
        sendJson(res, 503, { ok: false, channelId: context.id, error: error.message }, method);
        return;
      }
      throw error;
    }
    sendJson(res, 200, { ok: true, channelId: context.id, ...describeNow(catalog, now()) }, method);
  }

  async function sendMultiRedirect(context, req, rawId, method, res) {
    const channelConfig = context.config;
    if (channelConfig.mode !== 'redirect' || !context.resolver) {
      sendText(res, 404, 'redirect mode is not enabled\n', { 'Cache-Control': 'no-store' }, method);
      return;
    }
    const id = rawId.endsWith('.ts') ? rawId.slice(0, -3) : rawId;
    let catalog;
    try {
      catalog = await context.catalogStore.get();
    } catch (error) {
      if (error instanceof CatalogUnavailableError) {
        sendText(res, 503, `${error.message}\n`, { 'Retry-After': '5' }, method);
        return;
      }
      throw error;
    }
    const segment = catalog.segmentById.get(id);
    if (!segment) {
      sendText(res, 404, 'segment not found\n', { 'Cache-Control': 'no-store' }, method);
      return;
    }
    try {
      const userAgent = req.headers['user-agent'] ?? '';
      const target = await context.resolver.resolve(segment.path, userAgent);
      res.writeHead(302, {
        Location: target,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      });
      res.end();
    } catch (error) {
      logger?.error(`resolve failed for ${segment.path}: ${error.message}`);
      sendText(res, 502, `failed to resolve direct link: ${error.message}\n`, {
        'Cache-Control': 'no-store',
      }, method);
    }
  }

  async function sendMultiRootIndex(req, method, res) {
    const statuses = await Promise.all(multiContexts.map(multiLoadStatus));
    const html = channelListPage(statuses, config, now(), req);
    sendText(res, 200, html, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    }, method);
  }

  async function sendMultiRootHealth(method, res) {
    const statuses = await Promise.all(multiContexts.map(multiLoadStatus));
    const available = statuses.filter((status) => status.catalog);
    const payload = {
      ok: available.length > 0,
      version: VERSION,
      mode: config.mode,
      channelCount: multiContexts.length,
      availableChannels: available.length,
      channels: statuses.map(({ context, catalog, error }) => ({
        id: context.id,
        name: catalog?.channelName ?? context.name ?? context.id,
        ok: Boolean(catalog),
        ...(catalog ? {
          channelName: catalog.channelName,
          segments: catalog.segments.length,
          totalSeconds: Number((catalog.totalMs / 1000).toFixed(3)),
        } : {}),
        ...(error ? { error } : {}),
      })),
      uptimeSeconds: Math.round(process.uptime()),
    };
    sendJson(res, available.length > 0 ? 200 : 503, payload, method);
  }

  async function sendMultiRootNow(method, res) {
    const statuses = await Promise.all(multiContexts.map(multiLoadStatus));
    sendJson(res, 200, {
      ok: true,
      channels: statuses.map(({ context, catalog, error }) => (
        catalog
          ? {
            ok: true,
            channelId: context.id,
            channelName: catalog.channelName,
            ...describeNow(catalog, now()),
          }
          : {
            ok: false,
            channelId: context.id,
            channelName: context.name ?? context.id,
            error,
          }
      )),
    }, method);
  }

  async function handleMultiRequest(req, res, method, pathname) {
    try {
      if (pathname === '/') {
        await sendMultiRootIndex(req, method, res);
        return;
      }
      if (pathname === '/healthz') {
        await sendMultiRootHealth(method, res);
        return;
      }
      if (pathname === '/api/now') {
        await sendMultiRootNow(method, res);
        return;
      }
      if (pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }

      let context = null;
      let subPath = pathname;
      const match = pathname.match(/^\/([^/]+)(\/.*)?$/);
      if (match && multiById.has(match[1])) {
        context = multiById.get(match[1]);
        subPath = match[2] || '/';
      } else if (multiDefault && (PLAYLIST_PATHS.has(pathname) || pathname.startsWith('/s/'))) {
        context = multiDefault;
        subPath = pathname;
      }

      if (!context) {
        sendText(res, 404, 'not found; use /<channel>/live.m3u8\n', {
          'Cache-Control': 'no-store',
        }, method);
        return;
      }
      if (PLAYLIST_PATHS.has(subPath)) {
        await sendMultiPlaylist(context, method, res);
        return;
      }
      if (subPath === '/') {
        await sendMultiChannelPage(context, req, method, res);
        return;
      }
      if (subPath === '/healthz') {
        await sendMultiChannelHealth(context, method, res);
        return;
      }
      if (subPath === '/api/now') {
        await sendMultiChannelNow(context, method, res);
        return;
      }
      if (subPath.startsWith('/s/')) {
        await sendMultiRedirect(context, req, subPath.slice(3), method, res);
        return;
      }
      if (subPath === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      sendText(res, 404, 'not found\n', { 'Cache-Control': 'no-store' }, method);
    } catch (error) {
      logger?.error(`request ${method} ${pathname} failed: ${error.stack || error.message}`);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: 'internal server error' }, method);
      } else {
        res.destroy();
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' }, method);
      return;
    }

    let requestUrl;
    try {
      requestUrl = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      sendText(res, 400, 'invalid request URL\n', {}, method);
      return;
    }
    const pathname = requestUrl.pathname;

    if (multi) {
      await handleMultiRequest(req, res, method, pathname);
      return;
    }

    try {
      if (PLAYLIST_PATHS.has(pathname)) {
        let catalog;
        try {
          catalog = await catalogStore.get();
        } catch (error) {
          if (error instanceof CatalogUnavailableError) {
            sendText(res, 503, `${error.message}\n`, { 'Retry-After': '5' }, method);
            return;
          }
          throw error;
        }

        if (config.mode === 'redirect' && catalog.segments.some((segment) => !segment.path)) {
          sendText(res, 500, 'redirect mode requires every segment to have a path\n', {
            'Cache-Control': 'no-store',
          }, method);
          return;
        }

        const segmentUrl = (segment) => {
          if (config.mode === 'redirect') return `s/${segment.id}.ts`;
          if (config.segmentUrlTemplate && segment.path) {
            return applySegmentUrlTemplate(config.segmentUrlTemplate, segment.path);
          }
          if (segment.url) return segment.url;
          throw new Error(
            'cannot build segment URL: set SEGMENT_PUBLIC_BASE/SEGMENT_URL_TEMPLATE '
            + 'or add "url" fields to catalog segments',
          );
        };

        let playlist;
        try {
          playlist = buildLivePlaylist(catalog, now(), {
            window: config.window,
            segmentUrl,
            includeProgramDateTime: config.includeProgramDateTime,
          });
        } catch (error) {
          logger?.error(`cannot build playlist: ${error.message}`);
          sendText(res, 500, `cannot build playlist: ${error.message}\n`, {
            'Cache-Control': 'no-store',
          }, method);
          return;
        }
        sendText(res, 200, playlist, {
          'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          Pragma: 'no-cache',
          'Access-Control-Allow-Origin': '*',
          'X-Content-Type-Options': 'nosniff',
        }, method);
        return;
      }

      if (pathname === '/') {
        let catalog = null;
        try {
          catalog = await catalogStore.get();
        } catch (error) {
          if (!(error instanceof CatalogUnavailableError)) throw error;
        }
        const html = htmlPage(catalog, { req }, config, now());
        sendText(res, 200, html, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        }, method);
        return;
      }

      if (pathname === '/healthz') {
        let catalog;
        try {
          catalog = await catalogStore.get();
        } catch (error) {
          if (error instanceof CatalogUnavailableError) {
            sendJson(res, 503, {
              ok: false,
              version: VERSION,
              mode: config.mode,
              error: error.message,
              uptimeSeconds: Math.round(process.uptime()),
            }, method);
            return;
          }
          throw error;
        }
        const info = describeNow(catalog, now());
        sendJson(res, 200, {
          ok: true,
          version: VERSION,
          mode: config.mode,
          segmentUrlSource: config.mode === 'redirect'
            ? 'openlist-redirect'
            : (config.segmentUrlTemplate ? 'url-template' : 'catalog-url'),
          channelName: catalog.channelName,
          segments: catalog.segments.length,
          totalSeconds: Number((catalog.totalMs / 1000).toFixed(3)),
          targetDuration: catalog.targetDuration,
          window: config.window,
          epoch: new Date(catalog.epochMs).toISOString(),
          serverTime: new Date(now()).toISOString(),
          current: {
            sequence: info.sequence,
            title: info.segment.title,
            offsetSeconds: info.segment.offsetSeconds,
          },
          linkCache: resolver?.stats() ?? null,
          uptimeSeconds: Math.round(process.uptime()),
        }, method);
        return;
      }

      if (pathname === '/api/now') {
        let catalog;
        try {
          catalog = await catalogStore.get();
        } catch (error) {
          if (error instanceof CatalogUnavailableError) {
            sendJson(res, 503, { ok: false, error: error.message }, method);
            return;
          }
          throw error;
        }
        sendJson(res, 200, { ok: true, ...describeNow(catalog, now()) }, method);
        return;
      }

      if (pathname.startsWith('/s/')) {
        if (config.mode !== 'redirect' || !resolver) {
          sendText(res, 404, 'redirect mode is not enabled\n', { 'Cache-Control': 'no-store' }, method);
          return;
        }
        const rawId = pathname.slice(3);
        const id = rawId.endsWith('.ts') ? rawId.slice(0, -3) : rawId;
        let catalog;
        try {
          catalog = await catalogStore.get();
        } catch (error) {
          if (error instanceof CatalogUnavailableError) {
            sendText(res, 503, `${error.message}\n`, { 'Retry-After': '5' }, method);
            return;
          }
          throw error;
        }
        const segment = catalog.segmentById.get(id);
        if (!segment) {
          sendText(res, 404, 'segment not found\n', { 'Cache-Control': 'no-store' }, method);
          return;
        }

        try {
          const userAgent = req.headers['user-agent'] ?? '';
          const target = await resolver.resolve(segment.path, userAgent);
          res.writeHead(302, {
            Location: target,
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
          });
          res.end();
        } catch (error) {
          logger?.error(`resolve failed for ${segment.path}: ${error.message}`);
          sendText(res, 502, `failed to resolve direct link: ${error.message}\n`, { 'Cache-Control': 'no-store' }, method);
        }
        return;
      }

      if (pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }

      sendText(res, 404, 'not found\n', { 'Cache-Control': 'no-store' }, method);
    } catch (error) {
      logger?.error(`request ${method} ${pathname} failed: ${error.stack || error.message}`);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: 'internal server error' }, method);
      } else {
        res.destroy();
      }
    }
  });

  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;
  return server;
}
