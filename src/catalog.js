import crypto from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { normalizeOpenListPath, titleFromPath } from './util.js';

export class CatalogError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CatalogError';
  }
}

export class CatalogUnavailableError extends CatalogError {
  constructor(message, cause) {
    super(message);
    this.name = 'CatalogUnavailableError';
    this.cause = cause;
  }
}

function requireFiniteNumber(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new CatalogError(`${name} must be a finite number`);
  }
  return number;
}

function fallbackTitle(source) {
  try {
    return titleFromPath(new URL(source).pathname);
  } catch {
    return titleFromPath(source);
  }
}

/**
 * Validate and normalise a catalog document.
 *
 * Expected shape:
 * {
 *   "version": 1,
 *   "channelName": "HLS Carousel",
 *   "epoch": "2026-01-01T00:00:00.000Z",
 *   "generatedAt": "...",
 *   "segments": [
 *     { "path": "/channel/video-abcd/seg_00000.ts",
 *       "url": "https://cdn.example.com/channel/video-abcd/seg_00000.ts",
 *       "duration": 10.0, "video": "video-abcd", "title": "Movie" }
 *   ]
 * }
 *
 * A segment needs either "path" (mapped to a URL by the running service) or
 * "url" (a ready-to-play URL). "path" is still required in redirect mode.
 */
export function parseCatalog(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CatalogError('catalog must be a JSON object');
  }
  if (!Array.isArray(raw.segments) || raw.segments.length === 0) {
    throw new CatalogError('catalog.segments must be a non-empty array');
  }

  const epochSource = raw.epoch ?? raw.generatedAt;
  const epochMs = Date.parse(epochSource);
  if (!Number.isFinite(epochMs)) {
    throw new CatalogError('catalog.epoch must be an ISO date/time string');
  }

  const segments = raw.segments.map((item, index) => {
    if (!item || typeof item !== 'object') {
      throw new CatalogError(`catalog.segments[${index}] must be an object`);
    }
    const hasPath = typeof item.path === 'string' && item.path.trim() !== '';
    const hasUrl = typeof item.url === 'string' && item.url.trim() !== '';
    if (!hasPath && !hasUrl) {
      throw new CatalogError(`catalog.segments[${index}] needs a path or url`);
    }

    let path = null;
    if (hasPath) {
      path = normalizeOpenListPath(item.path);
      if (path === '/') {
        throw new CatalogError(`catalog.segments[${index}].path must point to a file`);
      }
    }
    const url = hasUrl ? item.url.trim() : null;
    const source = path ?? url;

    const durationSec = requireFiniteNumber(item.duration, `catalog.segments[${index}].duration`);
    if (durationSec <= 0) {
      throw new CatalogError(`catalog.segments[${index}].duration must be > 0`);
    }
    const durationMs = Math.max(1, Math.round(durationSec * 1000));
    const video = typeof item.video === 'string' && item.video.trim()
      ? item.video.trim()
      : `video-${crypto.createHash('sha1').update(source).digest('hex').slice(0, 8)}`;
    const title = typeof item.title === 'string' && item.title.trim()
      ? item.title.trim()
      : fallbackTitle(source);
    const id = crypto.createHash('sha1').update(source).digest('hex').slice(0, 16);

    return {
      index,
      id,
      path,
      url,
      durationSec,
      durationMs,
      video,
      title,
      ...(item.name ? { name: String(item.name) } : {}),
    };
  });

  const startsMs = new Array(segments.length);
  let totalMs = 0;
  let maxDurationSec = 0;
  for (const segment of segments) {
    startsMs[segment.index] = totalMs;
    totalMs += segment.durationMs;
    if (segment.durationSec > maxDurationSec) maxDurationSec = segment.durationSec;
  }
  if (totalMs <= 0) {
    throw new CatalogError('catalog total duration must be > 0');
  }

  const segmentById = new Map();
  for (const segment of segments) {
    segmentById.set(segment.id, segment);
  }

  // Precompute discontinuity boundaries for live playlist window removal.
  // boundary[i] means a discontinuity tag precedes segment i (index 0 is the
  // loop wrap). prefix[i] counts boundary[1..i].
  const boundaryPrefix = new Array(segments.length).fill(0);
  let boundariesPerLoop = 0;
  let runningPrefix = 0;
  for (let index = 0; index < segments.length; index += 1) {
    const boundary = index === 0 || segments[index].video !== segments[index - 1].video;
    if (boundary) {
      boundariesPerLoop += 1;
      if (index > 0) runningPrefix += 1;
    }
    boundaryPrefix[index] = runningPrefix;
  }

  const channelName = typeof raw.channelName === 'string' && raw.channelName.trim()
    ? raw.channelName.trim()
    : 'HLS Carousel';

  return {
    version: raw.version ?? 1,
    channelName,
    epochSource,
    epochMs,
    generatedAt: raw.generatedAt ?? null,
    segments,
    startsMs,
    totalMs,
    targetDuration: Math.max(1, Math.ceil(maxDurationSec - 1e-9)),
    segmentById,
    boundariesPerLoop,
    boundaryPrefix,
  };
}

/**
 * Loads the catalog and refreshes it when the file changes on disk.
 */
export class CatalogStore {
  constructor(filePath, { logger, onReload } = {}) {
    this.filePath = filePath;
    this.logger = logger;
    this.onReload = onReload;
    this.catalog = null;
    this.mtimeMs = null;
    this.size = null;
    this.lastError = null;
    this.failedMtimeMs = null;
    this.failedSize = null;
  }

  async get() {
    let fileStat;
    try {
      fileStat = await stat(this.filePath);
    } catch (error) {
      if (this.catalog) {
        this.logger?.warn(`catalog disappeared, keeping previous copy: ${error.message}`);
        return this.catalog;
      }
      throw new CatalogUnavailableError(
        `catalog not available at ${this.filePath}: ${error.code === 'ENOENT' ? 'file not found' : error.message}`,
        error,
      );
    }

    if (this.catalog && fileStat.mtimeMs === this.mtimeMs && fileStat.size === this.size) {
      return this.catalog;
    }
    if (
      !this.catalog
      && this.failedMtimeMs === fileStat.mtimeMs
      && this.failedSize === fileStat.size
      && this.lastError
    ) {
      throw new CatalogUnavailableError(
        `failed to load catalog: ${this.lastError.message}`,
        this.lastError,
      );
    }

    try {
      const raw = JSON.parse(await readFile(this.filePath, 'utf8'));
      const catalog = parseCatalog(raw);
      this.catalog = catalog;
      this.mtimeMs = fileStat.mtimeMs;
      this.size = fileStat.size;
      this.lastError = null;
      this.failedMtimeMs = null;
      this.failedSize = null;
      this.onReload?.(catalog);
      this.logger?.info(
        `catalog loaded: ${catalog.segments.length} segments, `
        + `${(catalog.totalMs / 1000).toFixed(1)}s total, epoch ${new Date(catalog.epochMs).toISOString()}`,
      );
      return catalog;
    } catch (error) {
      this.lastError = error;
      this.failedMtimeMs = fileStat.mtimeMs;
      this.failedSize = fileStat.size;
      if (!this.catalog) {
        this.logger?.error(`failed to load catalog ${this.filePath}: ${error.message}`);
        throw new CatalogUnavailableError(`failed to load catalog: ${error.message}`, error);
      }
      // Keep the previous catalog if a rewrite was half-finished or invalid.
      this.logger?.error(`catalog reload failed, keeping previous copy: ${error.message}`);
      this.mtimeMs = fileStat.mtimeMs;
      this.size = fileStat.size;
      return this.catalog;
    }
  }
}
