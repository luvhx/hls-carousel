import http from 'node:http';
import path from 'node:path';
import { URL } from 'node:url';
import {
  baseName,
  encodePathForUrl,
  joinOpenListPath,
  normalizeOpenListPath,
} from '../../src/util.js';

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function parseRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match) return undefined;
  let start;
  let end;
  if (!match[1] && !match[2]) return undefined;
  if (!match[1]) {
    start = Math.max(0, size - Number(match[2]));
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size) return undefined;
  end = Math.min(end, size - 1);
  if (end < start) return undefined;
  return { start, end };
}

/**
 * A tiny in-memory OpenList/AList stand-in used by the end-to-end test.
 * It implements the subset of the API used by the ingest tool and channel:
 * login, list/get/mkdir/put, /d/ 302 redirects and a Range-capable blob store.
 */
export async function startMockOpenList({ token = 'test-token', onUpload } = {}) {
  const files = new Map();
  const dirs = new Set(['/']);
  const stats = { uploads: 0, gets: 0, dRequests: 0, listRequests: 0 };
  let baseUrl = '';

  const sendJson = (res, status, value) => {
    const body = Buffer.from(`${JSON.stringify(value)}\n`);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
    });
    res.end(body);
  };

  const ensureDirChain = (dirPath) => {
    const normalized = normalizeOpenListPath(dirPath);
    const parts = normalized.split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
      current += `/${part}`;
      dirs.add(current);
    }
  };

  const listChildren = (directory) => {
    const prefix = directory === '/' ? '/' : `${directory}/`;
    const entries = new Map();
    const add = (entryPath, isDir) => {
      if (entryPath === directory || !entryPath.startsWith(prefix)) return;
      const rest = entryPath.slice(prefix.length);
      if (!rest || rest.includes('/')) return;
      entries.set(rest, isDir);
    };
    for (const dir of dirs) add(dir, true);
    for (const file of files.keys()) add(file, false);
    return [...entries.entries()].map(([name, isDir]) => ({
      name,
      is_dir: isDir,
      size: isDir ? 0 : files.get(joinOpenListPath(directory, name))?.length ?? 0,
    }));
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://mock.local');
      const pathname = url.pathname;

      if (pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('mock openlist\n');
        return;
      }

      if (pathname === '/api/auth/login') {
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        if (!body.username) {
          sendJson(res, 200, { code: 401, message: 'missing username', data: null });
          return;
        }
        sendJson(res, 200, { code: 200, message: 'success', data: { token } });
        return;
      }

      if (pathname.startsWith('/api/')) {
        if (req.headers.authorization !== token) {
          sendJson(res, 401, { code: 401, message: 'unauthorized', data: null });
          return;
        }

        if (pathname === '/api/fs/list') {
          stats.listRequests += 1;
          const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
          const directory = normalizeOpenListPath(body.path ?? '/');
          if (!dirs.has(directory)) {
            sendJson(res, 200, { code: 500, message: 'not found', data: null });
            return;
          }
          const content = listChildren(directory);
          sendJson(res, 200, {
            code: 200,
            message: 'success',
            data: { content, total: content.length, write: true },
          });
          return;
        }

        if (pathname === '/api/fs/get') {
          stats.gets += 1;
          const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
          const filePath = normalizeOpenListPath(body.path ?? '/');
          if (dirs.has(filePath)) {
            sendJson(res, 200, {
              code: 200,
              message: 'success',
              data: { name: baseName(filePath), is_dir: true, raw_url: null },
            });
            return;
          }
          if (!files.has(filePath)) {
            sendJson(res, 200, { code: 500, message: 'not found', data: null });
            return;
          }
          sendJson(res, 200, {
            code: 200,
            message: 'success',
            data: {
              name: baseName(filePath),
              is_dir: false,
              raw_url: `${baseUrl}/blob${encodePathForUrl(filePath)}`,
            },
          });
          return;
        }

        if (pathname === '/api/fs/mkdir') {
          const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
          ensureDirChain(body.path);
          sendJson(res, 200, { code: 200, message: 'success', data: null });
          return;
        }

        if (pathname === '/api/fs/put') {
          const headerPath = req.headers['file-path'];
          if (!headerPath) {
            sendJson(res, 400, { code: 400, message: 'missing File-Path', data: null });
            return;
          }
          const filePath = normalizeOpenListPath(decodeURIComponent(String(headerPath)));
          const body = await readBody(req);
          if (onUpload) {
            const failure = await onUpload({ filePath, body, stats });
            if (failure) {
              sendJson(res, 200, {
                code: failure.code ?? 500,
                message: failure.message ?? 'simulated upload failure',
                data: null,
              });
              return;
            }
          }
          files.set(filePath, body);
          ensureDirChain(path.posix.dirname(filePath));
          stats.uploads += 1;
          sendJson(res, 200, { code: 200, message: 'success', data: null });
          return;
        }

        sendJson(res, 404, { code: 404, message: 'not found', data: null });
        return;
      }

      if (pathname.startsWith('/d/') || pathname.startsWith('/direct/')) {
        const prefix = pathname.startsWith('/d/') ? '/d/' : '/direct/';
        const filePath = normalizeOpenListPath(
          `/${decodeURIComponent(pathname.slice(prefix.length))}`,
        );
        if (pathname.startsWith('/d/')) stats.dRequests += 1;
        if (!files.has(filePath)) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('not found\n');
          return;
        }
        res.writeHead(302, {
          Location: `${baseUrl}/blob${encodePathForUrl(filePath)}`,
          'Referrer-Policy': 'no-referrer',
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }

      if (pathname.startsWith('/blob/')) {
        const filePath = normalizeOpenListPath(
          `/${decodeURIComponent(pathname.slice('/blob/'.length))}`,
        );
        const data = files.get(filePath);
        if (!data) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('not found\n');
          return;
        }
        const range = parseRange(req.headers.range, data.length);
        if (req.headers.range && !range) {
          res.writeHead(416, { 'Content-Range': `bytes */${data.length}` });
          res.end();
          return;
        }
        if (range) {
          const chunk = data.subarray(range.start, range.end + 1);
          res.writeHead(206, {
            'Content-Type': 'video/mp2t',
            'Accept-Ranges': 'bytes',
            'Content-Range': `bytes ${range.start}-${range.end}/${data.length}`,
            'Content-Length': chunk.length,
          });
          if (req.method === 'HEAD') res.end();
          else res.end(chunk);
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'video/mp2t',
          'Accept-Ranges': 'bytes',
          'Content-Length': data.length,
        });
        if (req.method === 'HEAD') res.end();
        else res.end(data);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found\n');
    } catch (error) {
      sendJson(res, 500, { code: 500, message: error.message, data: null });
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    url: baseUrl,
    token,
    files,
    dirs,
    stats,
    server,
    async close() {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
    },
  };
}
