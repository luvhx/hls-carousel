import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OpenListClient } from '../src/openlist.js';

function jsonResponse(payload, status = 200) {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(payload),
  };
}

async function withTempFile(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hls-carousel-openlist-'));
  const file = path.join(dir, 'segment.ts');
  await writeFile(file, Buffer.from([0x47, 0x01, 0x02]));
  try {
    return await fn(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('retries OpenList HTTP-200 code-500 responses from 115 upload init', async () => {
  let calls = 0;
  const client = new OpenListClient({
    baseUrl: 'http://openlist.local:5244',
    token: 'test-token',
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({
          code: 500,
          message: 'runtime error: slice bounds out of range [:11786] with capacity 144',
          data: null,
        });
      }
      return jsonResponse({ code: 200, message: 'success', data: null });
    },
  });

  await withTempFile(async (file) => {
    await client.uploadFile(file, '/channel/a.ts', { retryBaseDelayMs: 0 });
  });
  assert.equal(calls, 2);
});

test('reports a useful hint after exhausting upload retries', async () => {
  let calls = 0;
  const client = new OpenListClient({
    baseUrl: 'http://openlist.local:5244',
    token: 'test-token',
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({
        code: 500,
        message: 'runtime error: slice bounds out of range [:11786] with capacity 144',
        data: null,
      });
    },
  });

  await withTempFile(async (file) => {
    await assert.rejects(
      () => client.uploadFile(file, '/channel/a.ts', {
        maxAttempts: 3,
        retryBaseDelayMs: 0,
      }),
      /115 Cloud\/OpenList known bug/,
    );
  });
  assert.equal(calls, 3);
});

test('does not retry a permanent OpenList validation error', async () => {
  let calls = 0;
  const client = new OpenListClient({
    baseUrl: 'http://openlist.local:5244',
    token: 'test-token',
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ code: 403, message: 'permission denied', data: null });
    },
  });

  await withTempFile(async (file) => {
    await assert.rejects(() => client.uploadFile(file, '/channel/a.ts', { retryBaseDelayMs: 0 }));
  });
  assert.equal(calls, 1);
});

test('retries a transient 115 decode panic during fs/get', async () => {
  let calls = 0;
  const client = new OpenListClient({
    baseUrl: 'http://openlist.local:5244',
    token: 'test-token',
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({
          code: 500,
          message: 'runtime error: slice bounds out of range [:11786] with capacity 144',
          data: null,
        });
      }
      return jsonResponse({
        code: 200,
        message: 'success',
        data: { raw_url: 'https://cdn.example.com/a.ts' },
      });
    },
  });

  const data = await client.get('/115/a.mp4');
  assert.equal(calls, 2);
  assert.equal(data.raw_url, 'https://cdn.example.com/a.ts');
});

test('ensureDir skips existing directories', async () => {
  let calls = 0;
  const client = new OpenListClient({
    baseUrl: 'http://openlist.local:5244',
    token: 'test-token',
    fetchImpl: async (url) => {
      calls += 1;
      assert.equal(new URL(url).pathname, '/api/fs/get');
      return jsonResponse({ code: 200, message: 'success', data: { is_dir: true } });
    },
  });

  await client.ensureDir('/115/hls');
  assert.equal(calls, 2);
});

test('ensureDir retries a transient 115 mkdir failure', async () => {
  let mkdirCalls = 0;
  let getTestCalls = 0;
  const client = new OpenListClient({
    baseUrl: 'http://openlist.local:5244',
    token: 'test-token',
    fetchImpl: async (url, options) => {
      const pathname = new URL(url).pathname;
      if (pathname === '/api/fs/get') {
        const body = JSON.parse(options.body);
        if (body.path === '/115') {
          return jsonResponse({ code: 200, message: 'success', data: { is_dir: true } });
        }
        if (body.path === '/115/hls') {
          getTestCalls += 1;
          return jsonResponse({
            code: 500,
            message: '{"state":false,"error":"文件不存在或已删除。","errno":20018,"errtype":""}: unexpected error',
            data: null,
          });
        }
      }
      if (pathname === '/api/fs/mkdir') {
        mkdirCalls += 1;
        if (mkdirCalls === 1) {
          return jsonResponse({ code: 500, message: 'unexpected error', data: null });
        }
        return jsonResponse({ code: 200, message: 'success', data: null });
      }
      throw new Error(`unexpected request ${pathname}`);
    },
  });

  await client.ensureDir('/115/hls', { maxAttempts: 2, retryBaseDelayMs: 0 });
  assert.equal(mkdirCalls, 2);
  assert.equal(getTestCalls, 2);
});
