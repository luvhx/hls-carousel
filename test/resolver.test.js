import test from 'node:test';
import assert from 'node:assert/strict';
import { LinkResolver } from '../src/server.js';

function makeClient() {
  const calls = [];
  return {
    baseUrl: 'http://openlist.internal:5244',
    calls,
    async rawUrl(path, { userAgent } = {}) {
      calls.push({ path, userAgent });
      return `http://cdn.example.com${path}?ua=${encodeURIComponent(userAgent ?? '')}`;
    },
  };
}

test('caches links per path and User-Agent', async () => {
  const client = makeClient();
  const resolver = new LinkResolver({ client, ttlMs: 60_000 });

  const first = await resolver.resolve('/a.ts', 'VLC/3.0');
  const second = await resolver.resolve('/a.ts', 'VLC/3.0');
  assert.equal(first, second);
  assert.equal(client.calls.length, 1);

  await resolver.resolve('/a.ts', 'OtherPlayer/1.0');
  assert.equal(client.calls.length, 2);
  assert.equal(client.calls[0].userAgent, 'VLC/3.0');
  assert.equal(client.calls[1].userAgent, 'OtherPlayer/1.0');
});

test('deduplicates concurrent resolutions', async () => {
  const client = makeClient();
  let calls = 0;
  const original = client.rawUrl.bind(client);
  client.rawUrl = async (...args) => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return original(...args);
  };
  const resolver = new LinkResolver({ client, ttlMs: 60_000 });

  const [a, b] = await Promise.all([
    resolver.resolve('/b.ts', 'VLC/3.0'),
    resolver.resolve('/b.ts', 'VLC/3.0'),
  ]);
  assert.equal(a, b);
  assert.equal(calls, 1);
});

test('links that are about to expire are not cached', async () => {
  const client = makeClient();
  const resolver = new LinkResolver({ client, ttlMs: 60_000 });
  const expiry = Math.floor((Date.now() + 30_000) / 1000);
  let calls = 0;
  client.rawUrl = async () => {
    calls += 1;
    return `http://cdn.example.com/a.ts?exp=${expiry}`;
  };

  await resolver.resolve('/a.ts', 'VLC/3.0');
  await resolver.resolve('/a.ts', 'VLC/3.0');
  assert.equal(calls, 2);
  assert.equal(resolver.stats().cached, 0);
});
