import { createWriteStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  isVideoFile,
  joinOpenListPath,
  normalizeOpenListPath,
  sleep,
  trimTrailingSlashes,
} from './util.js';

export class OpenListError extends Error {
  constructor(message, { status, body, cause } = {}) {
    super(message);
    this.name = 'OpenListError';
    this.status = status;
    this.body = body;
    this.cause = cause;
  }
}

function parseJsonText(text, context) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    const preview = text.slice(0, 200).replace(/\s+/g, ' ');
    throw new OpenListError(`${context} returned invalid JSON (${preview || 'empty body'})`, { cause: error });
  }
}

function successData(parsed, context, status) {
  if (!parsed || typeof parsed !== 'object') {
    throw new OpenListError(`${context} returned an empty response`, { status, body: parsed });
  }
  if (parsed.code !== undefined && Number(parsed.code) !== 200) {
    throw new OpenListError(
      `${context} failed with code ${parsed.code}: ${parsed.message ?? 'unknown error'}`,
      { status, body: parsed },
    );
  }
  return parsed.data;
}

function isRetryableOpenListError(error) {
  if (!(error instanceof OpenListError)) return true;
  const status = Number(error.status);
  if (!Number.isFinite(status) || status >= 500 || status === 429 || status === 401) {
    return true;
  }
  const code = Number(error.body?.code);
  return Number.isFinite(code) && (code >= 500 || code === 429 || code === 401);
}

function is115ShortResponsePanic(error) {
  const message = String(error?.message ?? '');
  return message.includes('slice bounds out of range') && message.includes('capacity 144');
}

function isRetryableReadError(error) {
  if (is115ShortResponsePanic(error)) return true;
  if (!(error instanceof OpenListError)) return true;
  const status = Number(error.status);
  if (!Number.isFinite(status) || status >= 500 || status === 429) return true;
  const code = Number(error.body?.code);
  return Number.isFinite(code) && code === 429;
}

function addUploadHint(error) {
  if (!is115ShortResponsePanic(error)) return error;
  return new OpenListError(
    `${error.message} | 115 Cloud/OpenList known bug: short 144-byte response from 115 upload init; `
    + 'retry, lower INGEST_CONCURRENCY, or update OpenList/115driver',
    { status: error.status, body: error.body, cause: error },
  );
}

/**
 * Minimal OpenList/AList API client.
 *
 * Uses the API token directly in the Authorization header (AList/OpenList do not
 * prefix it with "Bearer"). When only a username/password is configured it logs
 * in lazily and logs in again after a 401.
 */
export class OpenListClient {
  constructor({
    baseUrl,
    token = '',
    username = '',
    password = '',
    userAgent = 'hls-carousel/1.0',
    logger,
    fetchImpl = globalThis.fetch,
  }) {
    if (!baseUrl) throw new OpenListError('OpenList base URL is required');
    this.baseUrl = trimTrailingSlashes(baseUrl);
    this.token = token || '';
    this.username = username || '';
    this.password = password || '';
    this.userAgent = userAgent;
    this.logger = logger;
    this.fetchImpl = fetchImpl;
    this.loginPromise = null;
  }

  apiUrl(apiPath) {
    return `${this.baseUrl}${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`;
  }

  async login() {
    if (!this.username) {
      throw new OpenListError('OPENLIST_USERNAME is required to log in, or set OPENLIST_TOKEN');
    }
    const response = await this.fetchImpl(this.apiUrl('/api/auth/login'), {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': this.userAgent,
      },
      body: JSON.stringify({ username: this.username, password: this.password }),
      signal: AbortSignal.timeout(30_000),
    });
    const parsed = parseJsonText(await response.text(), 'OpenList login');
    if (!response.ok) {
      throw new OpenListError(
        `OpenList login failed (HTTP ${response.status}): ${parsed?.message ?? 'unknown error'}`,
        { status: response.status, body: parsed },
      );
    }
    const data = successData(parsed, 'OpenList login', response.status);
    if (!data?.token) {
      throw new OpenListError('OpenList login response did not contain a token', { status: response.status });
    }
    this.token = data.token;
    return this.token;
  }

  async ensureToken() {
    if (this.token) return this.token;
    if (!this.username) return '';
    if (!this.loginPromise) {
      this.loginPromise = this.login().finally(() => {
        this.loginPromise = null;
      });
    }
    return this.loginPromise;
  }

  async request(apiPath, {
    method = 'GET',
    headers = {},
    body,
    auth = true,
    timeoutMs = 60_000,
    retryAuth = true,
  } = {}) {
    await this.ensureToken();

    const requestHeaders = {
      Accept: 'application/json',
      'User-Agent': this.userAgent,
      ...headers,
    };
    if (auth && this.token) requestHeaders.Authorization = this.token;

    let payload;
    if (body !== undefined && body !== null) {
      if (typeof body === 'string' || Buffer.isBuffer(body)) {
        payload = body;
      } else {
        payload = JSON.stringify(body);
        if (!requestHeaders['Content-Type']) requestHeaders['Content-Type'] = 'application/json';
      }
    }

    let response;
    try {
      response = await this.fetchImpl(this.apiUrl(apiPath), {
        method,
        headers: requestHeaders,
        ...(payload !== undefined ? { body: payload } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new OpenListError(`${method} ${apiPath} request failed: ${error.message}`, { cause: error });
    }

    if (response.status === 401 && auth && retryAuth && this.username) {
      await response.arrayBuffer().catch(() => {});
      this.token = '';
      await this.ensureToken();
      return this.request(apiPath, {
        method,
        headers,
        body,
        auth,
        timeoutMs,
        retryAuth: false,
      });
    }

    return response;
  }

  async requestJson(apiPath, options = {}) {
    const context = `${options.method ?? 'GET'} ${apiPath}`;
    const maxAttempts = 3;
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const response = await this.request(apiPath, options);
        const parsed = parseJsonText(await response.text(), context);
        if (!response.ok) {
          throw new OpenListError(
            `${context} failed (HTTP ${response.status}): ${parsed?.message ?? 'unknown error'}`,
            { status: response.status, body: parsed },
          );
        }
        return successData(parsed, context, response.status);
      } catch (error) {
        lastError = error;
        if (attempt < maxAttempts && isRetryableReadError(error)) {
          await sleep(300 * 2 ** (attempt - 1));
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  }

  async list(path) {
    return this.requestJson('/api/fs/list', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        path: normalizeOpenListPath(path),
        password: '',
        page: 1,
        per_page: 0,
        refresh: false,
      },
    });
  }

  async get(path, { userAgent } = {}) {
    return this.requestJson('/api/fs/get', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(userAgent ? { 'User-Agent': userAgent } : {}),
      },
      body: {
        path: normalizeOpenListPath(path),
        password: '',
      },
    });
  }

  async rawUrl(path, { userAgent } = {}) {
    const data = await this.get(path, { userAgent });
    if (!data?.raw_url) {
      throw new OpenListError(`OpenList returned no raw_url for ${path}`);
    }
    try {
      return new URL(data.raw_url, `${this.baseUrl}/`).toString();
    } catch (error) {
      throw new OpenListError(`OpenList returned an invalid raw_url for ${path}: ${data.raw_url}`, {
        cause: error,
      });
    }
  }

  async mkdir(path) {
    return this.requestJson('/api/fs/mkdir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { path: normalizeOpenListPath(path) },
    });
  }

  /**
   * Create a directory and all missing parents. Existing directories are tolerated.
   */
  async ensureDir(path, {
    maxAttempts = 5,
    retryBaseDelayMs = 1000,
  } = {}) {
    const normalized = normalizeOpenListPath(path);
    if (normalized === '/') return;
    const parts = normalized.split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
      current += `/${part}`;

      const existing = await this.get(current).catch(() => null);
      if (existing?.is_dir) continue;

      let lastError = null;
      let created = false;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          await this.mkdir(current);
          created = true;
          break;
        } catch (error) {
          lastError = error;
          const info = await this.get(current).catch(() => null);
          if (info?.is_dir) {
            created = true;
            break;
          }
          if (attempt < maxAttempts && isRetryableOpenListError(error)) {
            await sleep(retryBaseDelayMs * 2 ** (attempt - 1));
            continue;
          }
          break;
        }
      }
      if (!created) {
        throw new OpenListError(
          `cannot create directory ${current}: ${lastError?.message ?? 'unknown error'}`,
          { status: lastError?.status, body: lastError?.body, cause: lastError },
        );
      }
    }
  }

  /**
   * Upload one local file through OpenList's /api/fs/put endpoint.
   * The file ends up on the storage mounted behind OpenList.
   */
  async uploadFile(localPath, openListPath, {
    maxAttempts = 5,
    retryBaseDelayMs = 1000,
  } = {}) {
    const filePath = normalizeOpenListPath(openListPath);
    const body = await readFile(localPath);
    let lastError;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await this.ensureToken();
        const headers = {
          Accept: 'application/json',
          'User-Agent': this.userAgent,
          'Content-Type': filePath.toLowerCase().endsWith('.ts') ? 'video/mp2t' : 'application/octet-stream',
          // OpenList decodes this with url.PathUnescape, so percent-encoding
          // also keeps non-ASCII file names safe in an HTTP header.
          'File-Path': encodeURIComponent(filePath),
          Overwrite: 'true',
        };
        if (this.token) headers.Authorization = this.token;

        const response = await this.fetchImpl(this.apiUrl('/api/fs/put'), {
          method: 'PUT',
          headers,
          body,
          signal: AbortSignal.timeout(10 * 60 * 1000),
        });
        const parsed = parseJsonText(await response.text(), 'OpenList upload');

        if (response.status === 401 && this.username) {
          this.token = '';
          await this.ensureToken();
          throw new OpenListError('OpenList token expired during upload', { status: 401, body: parsed });
        }
        if (!response.ok) {
          throw new OpenListError(
            `OpenList upload failed (HTTP ${response.status}): ${parsed?.message ?? 'unknown error'}`,
            { status: response.status, body: parsed },
          );
        }
        successData(parsed, 'OpenList upload', response.status);
        return;
      } catch (error) {
        lastError = error;
        if (attempt < maxAttempts && isRetryableOpenListError(error)) {
          const delay = Math.min(30_000, retryBaseDelayMs * 2 ** (attempt - 1));
          if (delay > 0) await sleep(delay);
          continue;
        }
        throw addUploadHint(error);
      }
    }

    throw addUploadHint(lastError);
  }

  /**
   * Download a file from an OpenList raw URL (usually a storage/CDN URL) to disk.
   */
  async downloadToFile(url, destinationPath, { userAgent } = {}) {
    const headers = { 'User-Agent': userAgent || this.userAgent };
    try {
      const target = new URL(url);
      const base = new URL(this.baseUrl);
      if (target.origin === base.origin && this.token) {
        headers.Authorization = this.token;
      }
    } catch {
      // Let fetch report the invalid URL.
    }

    const response = await this.fetchImpl(url, { headers, redirect: 'follow' });
    if (!response.ok || !response.body) {
      throw new OpenListError(
        `Download failed (HTTP ${response.status}) for ${url}`,
        { status: response.status },
      );
    }
    await pipeline(Readable.fromWeb(response.body), createWriteStream(destinationPath));
  }

  async listRecursive(path, { exclude = [] } = {}) {
    const videoFiles = [];
    const excludedPaths = exclude.map((entry) => normalizeOpenListPath(entry));
    const isExcluded = (candidate) => excludedPaths.some((excluded) => (
      excluded !== '/' && (candidate === excluded || candidate.startsWith(`${excluded}/`))
    ));

    const walk = async (directory) => {
      const data = await this.list(directory);
      const content = Array.isArray(data?.content) ? data.content : [];
      for (const item of content) {
        if (!item?.name || item.name === '.' || item.name === '..') continue;
        const child = joinOpenListPath(directory, item.name);
        if (isExcluded(child)) continue;
        if (item.is_dir) {
          await walk(child);
        } else if (isVideoFile(item.name)) {
          videoFiles.push({
            path: child,
            title: item.name,
            size: item.size ?? null,
            modified: item.modified ?? null,
          });
        }
      }
    };

    await walk(normalizeOpenListPath(path));
    return videoFiles.sort((a, b) => a.path.localeCompare(b.path));
  }
}
