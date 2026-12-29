import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCatalog } from '../src/catalog.js';
import {
  absoluteSequenceTime,
  buildLivePlaylist,
  describeNow,
  locate,
} from '../src/schedule.js';

const EPOCH = '2026-01-01T00:00:00.000Z';
const EPOCH_MS = Date.parse(EPOCH);

const catalog = parseCatalog({
  epoch: EPOCH,
  channelName: 'Carousel',
  segments: [
    { path: '/ch/a/000.ts', duration: 10, video: 'a', title: 'Alpha' },
    { path: '/ch/a/001.ts', duration: 10, video: 'a', title: 'Alpha' },
    { path: '/ch/b/000.ts', duration: 5, video: 'b', title: 'Beta' },
  ],
});

function playlist(nowMs, options = {}) {
  return buildLivePlaylist(catalog, nowMs, {
    window: 3,
    segmentUrl: (segment) => `u:${segment.path}`,
    ...options,
  });
}

test('locate maps wall-clock time to loop, segment and offset', () => {
  const start = locate(catalog, EPOCH_MS);
  assert.equal(start.elapsedMs, 0);
  assert.equal(start.loops, 0);
  assert.equal(start.index, 0);
  assert.equal(start.offsetMs, 0);
  assert.equal(start.absSeq, 0);
  const second = locate(catalog, EPOCH_MS + 12_000);
  assert.equal(second.loops, 0);
  assert.equal(second.index, 1);
  assert.equal(second.offsetMs, 2_000);
  assert.equal(second.absSeq, 1);

  const wrapped = locate(catalog, EPOCH_MS + 25_000);
  assert.equal(wrapped.loops, 1);
  assert.equal(wrapped.index, 0);
  assert.equal(wrapped.offsetMs, 0);
  assert.equal(wrapped.absSeq, 3);
});

test('times before the epoch clamp to the beginning and never go negative', () => {
  const position = locate(catalog, EPOCH_MS - 60_000);
  assert.equal(position.elapsedMs, 0);
  assert.equal(position.absSeq, 0);
  assert.equal(position.index, 0);
});

test('playlist contains only recent segments and is never ENDLIST', () => {
  const text = playlist(EPOCH_MS + 12_000);
  assert.match(text, /^#EXTM3U/);
  assert.match(text, /#EXT-X-TARGETDURATION:10/);
  assert.match(text, /#EXT-X-MEDIA-SEQUENCE:0/);
  assert.equal((text.match(/#EXTINF:/g) || []).length, 2);
  assert.equal((text.match(/^#EXT-X-DISCONTINUITY$/gm) || []).length, 0);
  assert.doesNotMatch(text, /#EXT-X-ENDLIST/);
  assert.match(text, /u:\/ch\/a\/000\.ts/);
  assert.match(text, /u:\/ch\/a\/001\.ts/);
});

test('discontinuity is emitted on video boundaries and loop wrap', () => {
  const boundary = playlist(EPOCH_MS + 21_000);
  assert.equal((boundary.match(/^#EXT-X-DISCONTINUITY$/gm) || []).length, 1);
  assert.match(boundary, /#EXT-X-DISCONTINUITY\n#EXT-X-PROGRAM-DATE-TIME:/);

  const wrapped = playlist(EPOCH_MS + 25_000);
  assert.match(wrapped, /#EXT-X-MEDIA-SEQUENCE:1/);
  // Two boundaries exist in the loop (a→b and b→a); one is already behind the
  // window start, so the first segment's discontinuity sequence is 0 and the
  // two visible tags take it to 2.
  assert.match(wrapped, /#EXT-X-DISCONTINUITY-SEQUENCE:0/);
  // One boundary from the last segment of video A to video B, and one at the
  // loop wrap back to the first segment of video A.
  assert.equal((wrapped.match(/^#EXT-X-DISCONTINUITY$/gm) || []).length, 2);
  assert.match(wrapped, /#EXTINF:5\.000,\nu:\/ch\/b\/000\.ts/);
  assert.match(wrapped, /#EXTINF:10\.000,\nu:\/ch\/a\/000\.ts/);
});

test('a single-video loop still has a discontinuity at the loop boundary', () => {
  const single = parseCatalog({
    epoch: EPOCH,
    segments: [
      { path: '/ch/a/000.ts', duration: 10, video: 'a' },
      { path: '/ch/a/001.ts', duration: 10, video: 'a' },
    ],
  });
  const build = (nowMs) => buildLivePlaylist(single, nowMs, {
    window: 3,
    segmentUrl: (segment) => segment.path,
  });
  assert.equal((build(EPOCH_MS + 19_000).match(/^#EXT-X-DISCONTINUITY$/gm) || []).length, 0);
  assert.equal((build(EPOCH_MS + 20_000).match(/^#EXT-X-DISCONTINUITY$/gm) || []).length, 1);
});

test('window never extends before sequence 0', () => {
  const text = playlist(EPOCH_MS + 1_000, { window: 10 });
  assert.match(text, /#EXT-X-MEDIA-SEQUENCE:0/);
  assert.equal((text.match(/#EXTINF:/g) || []).length, 1);
});

test('absoluteSequenceTime is the real loop time of a segment', () => {
  assert.equal(absoluteSequenceTime(catalog, 0), EPOCH_MS);
  assert.equal(absoluteSequenceTime(catalog, 2), EPOCH_MS + 20_000);
  assert.equal(absoluteSequenceTime(catalog, 3), EPOCH_MS + 25_000);
});

test('program date time is omitted for a future epoch', () => {
  const future = parseCatalog({
    epoch: new Date(Date.now() + 3_600_000).toISOString(),
    segments: [{ path: '/a.ts', duration: 10 }],
  });
  const text = buildLivePlaylist(future, Date.now(), {
    window: 3,
    segmentUrl: () => 'u',
  });
  assert.doesNotMatch(text, /#EXT-X-PROGRAM-DATE-TIME/);
  assert.match(text, /#EXT-X-MEDIA-SEQUENCE:0/);
});

test('segmentUrl receives the absolute sequence number', () => {
  const seen = [];
  buildLivePlaylist(catalog, EPOCH_MS + 35_000, {
    window: 3,
    segmentUrl: (segment, info) => {
      seen.push({ path: segment.path, absSeq: info.absSeq, index: info.index });
      return 'u';
    },
  });
  assert.deepEqual(seen, [
    { path: '/ch/b/000.ts', absSeq: 2, index: 2 },
    { path: '/ch/a/000.ts', absSeq: 3, index: 0 },
    { path: '/ch/a/001.ts', absSeq: 4, index: 1 },
  ]);
});

test('describeNow exposes the current program', () => {
  const info = describeNow(catalog, EPOCH_MS + 12_000);
  assert.equal(info.channelName, 'Carousel');
  assert.equal(info.loop, 0);
  assert.equal(info.sequence, 1);
  assert.equal(info.segment.title, 'Alpha');
  assert.equal(info.segment.offsetSeconds, 2);
  assert.equal(info.segment.durationSeconds, 10);
  assert.equal(info.next.title, 'Beta');
});
