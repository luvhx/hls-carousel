import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applySegmentUrlTemplate,
  resolveSegmentUrlTemplate,
} from '../src/util.js';

test('resolves generic and legacy URL templates', () => {
  assert.equal(resolveSegmentUrlTemplate({}), null);
  assert.equal(
    resolveSegmentUrlTemplate({ SEGMENT_PUBLIC_BASE: 'https://cdn.example.com/' }),
    'https://cdn.example.com{path}',
  );
  assert.equal(
    resolveSegmentUrlTemplate({ OPENLIST_PUBLIC_BASE: 'http://openlist:5244/' }),
    'http://openlist:5244/d{path}',
  );
  assert.equal(
    resolveSegmentUrlTemplate({
      SEGMENT_PUBLIC_BASE: 'https://cdn.example.com',
      SEGMENT_URL_TEMPLATE: 'https://origin.example.com{path}',
    }),
    'https://origin.example.com{path}',
  );
});

test('encodes the path when applying a URL template', () => {
  assert.equal(
    applySegmentUrlTemplate('https://cdn.example.com/hls{path}', '/channel/movie 1/seg_00000.ts'),
    'https://cdn.example.com/hls/channel/movie%201/seg_00000.ts',
  );
  assert.throws(
    () => applySegmentUrlTemplate('https://cdn.example.com/no-placeholder', '/a.ts'),
    /{path}/,
  );
});
