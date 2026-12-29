import test from 'node:test';
import assert from 'node:assert/strict';
import { CatalogError, parseCatalog } from '../src/catalog.js';

const EPOCH = '2026-01-01T00:00:00.000Z';

function makeCatalog(overrides = {}) {
  return {
    version: 1,
    channelName: 'Test Channel',
    epoch: EPOCH,
    segments: [
      { path: '/hls//a/seg 0.ts', duration: 10, video: 'a', title: 'A' },
      { path: '/hls/b/seg_00000.ts', duration: 10.5 },
    ],
    ...overrides,
  };
}

test('normalises paths and precomputes the timeline', () => {
  const catalog = parseCatalog(makeCatalog());
  assert.equal(catalog.channelName, 'Test Channel');
  assert.equal(catalog.segments.length, 2);
  assert.equal(catalog.segments[0].path, '/hls/a/seg 0.ts');
  assert.equal(catalog.segments[0].durationMs, 10_000);
  assert.equal(catalog.segments[1].durationMs, 10_500);
  assert.deepEqual(catalog.startsMs, [0, 10_000]);
  assert.equal(catalog.totalMs, 20_500);
  assert.equal(catalog.targetDuration, 11);
  assert.equal(catalog.segments[0].id.length, 16);
  assert.match(catalog.segmentById.get(catalog.segments[0].id).path, /seg 0\.ts$/);
});

test('fills default video ids and titles', () => {
  const catalog = parseCatalog({
    epoch: EPOCH,
    segments: [{ path: '/some/movie-file.ts', duration: 1 }],
  });
  assert.equal(catalog.channelName, 'HLS Carousel');
  assert.equal(catalog.segments[0].title, 'movie-file');
  assert.match(catalog.segments[0].video, /^video-[0-9a-f]{8}$/);
});

test('accepts ready-to-play url segments without a path', () => {
  const catalog = parseCatalog({
    epoch: EPOCH,
    segments: [{
      url: 'https://cdn.example.com/hls/movie/seg_00000.ts?sig=abc',
      duration: 10,
    }],
  });
  const [segment] = catalog.segments;
  assert.equal(segment.path, null);
  assert.equal(segment.url, 'https://cdn.example.com/hls/movie/seg_00000.ts?sig=abc');
  assert.equal(segment.title, 'seg_00000');
  assert.equal(segment.id.length, 16);
});

test('keeps both path and url and identifies by path', () => {
  const catalog = parseCatalog({
    epoch: EPOCH,
    segments: [{
      path: '/channel/a/seg.ts',
      url: 'https://cdn.example.com/channel/a/seg.ts',
      duration: 1,
    }],
  });
  assert.equal(catalog.segments[0].path, '/channel/a/seg.ts');
  assert.equal(catalog.segments[0].url, 'https://cdn.example.com/channel/a/seg.ts');
});

test('falls back to generatedAt for epoch', () => {
  const catalog = parseCatalog({
    generatedAt: EPOCH,
    segments: [{ path: '/a.ts', duration: 1 }],
  });
  assert.equal(catalog.epochMs, Date.parse(EPOCH));
});

test('rejects malformed catalogs', () => {
  assert.throws(() => parseCatalog(null), CatalogError);
  assert.throws(() => parseCatalog({ epoch: EPOCH, segments: [] }), CatalogError);
  assert.throws(() => parseCatalog({ epoch: EPOCH, segments: [{ path: '/a.ts', duration: 0 }] }), CatalogError);
  assert.throws(() => parseCatalog({ epoch: 'not-a-date', segments: [{ path: '/a.ts', duration: 1 }] }), CatalogError);
  assert.throws(() => parseCatalog({ epoch: EPOCH, segments: [{ path: '/', duration: 1 }] }), CatalogError);
  assert.throws(() => parseCatalog({ epoch: EPOCH, segments: [{ duration: 1 }] }), CatalogError);
});
