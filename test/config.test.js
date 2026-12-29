import test from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError, loadConfig } from '../src/config.js';

test('direct mode is the default and needs no URL configuration', () => {
  const config = loadConfig({});
  assert.equal(config.mode, 'direct');
  assert.equal(config.segmentUrlTemplate, null);
  assert.equal(config.port, 7811);
  assert.equal(config.window, 3);
  assert.equal(config.catalogPath, '/data/catalog.json');
  assert.equal(config.linkTtlMs, 300_000);
  assert.equal(config.includeProgramDateTime, true);
});

test('SEGMENT_PUBLIC_BASE becomes a URL template', () => {
  const config = loadConfig({ SEGMENT_PUBLIC_BASE: 'https://cdn.example.com/' });
  assert.equal(config.segmentUrlTemplate, 'https://cdn.example.com{path}');
});

test('SEGMENT_URL_TEMPLATE takes precedence over a public base', () => {
  const config = loadConfig({
    SEGMENT_PUBLIC_BASE: 'https://cdn.example.com',
    SEGMENT_URL_TEMPLATE: 'https://origin.example.com/hls{path}?v=2',
  });
  assert.equal(config.segmentUrlTemplate, 'https://origin.example.com/hls{path}?v=2');
});

test('legacy OpenList names still work', () => {
  const config = loadConfig({
    SEGMENT_MODE: 'openlist',
    OPENLIST_PUBLIC_BASE: 'http://openlist:5244/',
  });
  assert.equal(config.mode, 'direct');
  assert.equal(config.segmentUrlTemplate, 'http://openlist:5244/d{path}');
});

test('redirect mode uses OPENLIST_URL and does not require a direct URL template', () => {
  const config = loadConfig({
    SEGMENT_MODE: 'redirect',
    OPENLIST_URL: 'http://openlist:5244/',
    OPENLIST_TOKEN: 'token',
    SEGMENT_LINK_TTL: '1',
  });
  assert.equal(config.mode, 'redirect');
  assert.equal(config.openlistUrl, 'http://openlist:5244');
  assert.equal(config.linkTtlMs, 5_000);
});

test('invalid values are rejected', () => {
  assert.throws(() => loadConfig({ SEGMENT_MODE: 'nope' }), ConfigError);
  assert.throws(() => loadConfig({ HLS_WINDOW: '1' }), ConfigError);
  assert.throws(() => loadConfig({ HLS_WINDOW: '21' }), ConfigError);
  assert.throws(() => loadConfig({ PORT: '-1' }), ConfigError);
  assert.throws(() => loadConfig({ SEGMENT_MODE: 'redirect' }), ConfigError);
  assert.throws(() => loadConfig({ SEGMENT_URL_TEMPLATE: 'https://cdn.example.com/no-placeholder' }), ConfigError);
  assert.throws(() => loadConfig({ SEGMENT_MODE: 'redirect', OPENLIST_URL: 'ftp://x' }), ConfigError);
});

test('program date time can be disabled', () => {
  const config = loadConfig({
    INCLUDE_PROGRAM_DATE_TIME: 'false',
  });
  assert.equal(config.includeProgramDateTime, false);
});
