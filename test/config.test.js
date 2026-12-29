import test from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError, loadConfig } from '../src/config.js';

test('openlist mode requires OPENLIST_PUBLIC_BASE', () => {
  assert.throws(() => loadConfig({ SEGMENT_MODE: 'openlist' }), ConfigError);
});

test('openlist mode defaults', () => {
  const config = loadConfig({ OPENLIST_PUBLIC_BASE: 'https://openlist.example.com/' });
  assert.equal(config.mode, 'openlist');
  assert.equal(config.port, 8080);
  assert.equal(config.window, 3);
  assert.equal(config.openlistPublicBase, 'https://openlist.example.com');
  assert.equal(config.catalogPath, '/data/catalog.json');
  assert.equal(config.linkTtlMs, 300_000);
  assert.equal(config.includeProgramDateTime, true);
});

test('root-relative public base is accepted', () => {
  const config = loadConfig({ OPENLIST_PUBLIC_BASE: '/openlist' });
  assert.equal(config.openlistPublicBase, '/openlist');
});

test('redirect mode uses OPENLIST_URL and does not require public base', () => {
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
  assert.throws(() => loadConfig({ OPENLIST_PUBLIC_BASE: 'https://x', SEGMENT_MODE: 'nope' }), ConfigError);
  assert.throws(() => loadConfig({ OPENLIST_PUBLIC_BASE: 'https://x', HLS_WINDOW: '1' }), ConfigError);
  assert.throws(() => loadConfig({ OPENLIST_PUBLIC_BASE: 'https://x', HLS_WINDOW: '21' }), ConfigError);
  assert.throws(() => loadConfig({ OPENLIST_PUBLIC_BASE: 'https://x', PORT: '-1' }), ConfigError);
  assert.throws(() => loadConfig({ OPENLIST_PUBLIC_BASE: 'ftp://x' }), ConfigError);
  assert.throws(() => loadConfig({ SEGMENT_MODE: 'redirect' }), ConfigError);
});

test('program date time can be disabled', () => {
  const config = loadConfig({
    OPENLIST_PUBLIC_BASE: 'https://x',
    INCLUDE_PROGRAM_DATE_TIME: 'false',
  });
  assert.equal(config.includeProgramDateTime, false);
});
