import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHlsMediaPlaylist } from '../src/hls.js';

test('parses EXTINF durations and segment file names', () => {
  const playlist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:11',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXTINF:9.976,',
    'seg_00000.ts',
    '',
    '#EXTINF:10.500,',
    'seg_00001.ts',
    '#EXT-X-ENDLIST',
  ].join('\r\n');

  assert.deepEqual(parseHlsMediaPlaylist(playlist), [
    { file: 'seg_00000.ts', duration: 9.976 },
    { file: 'seg_00001.ts', duration: 10.5 },
  ]);
});

test('ignores comments and malformed EXTINF lines', () => {
  const playlist = [
    '#EXTM3U',
    '# a comment',
    '#EXTINF:not-a-number,',
    'ignored.ts',
    '#EXTINF:4.0,',
    'good.ts',
  ].join('\n');
  assert.deepEqual(parseHlsMediaPlaylist(playlist), [{ file: 'good.ts', duration: 4 }]);
});
