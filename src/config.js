import { parseIntEnv, trimTrailingSlashes } from './util.js';

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function parseBoolean(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

export function loadConfig(env = process.env) {
  const mode = String(env.SEGMENT_MODE ?? 'openlist').trim().toLowerCase();
  if (mode !== 'openlist' && mode !== 'redirect') {
    throw new ConfigError('SEGMENT_MODE must be "openlist" or "redirect"');
  }

  const port = parseIntEnv(env.PORT, 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigError('PORT must be an integer between 0 and 65535');
  }

  const window = parseIntEnv(env.HLS_WINDOW, 3);
  if (!Number.isInteger(window) || window < 2 || window > 20) {
    throw new ConfigError('HLS_WINDOW must be an integer between 2 and 20');
  }

  const openlistPublicBase = trimTrailingSlashes(env.OPENLIST_PUBLIC_BASE ?? '');
  const openlistUrl = trimTrailingSlashes(env.OPENLIST_URL ?? '');
  const openlistToken = env.OPENLIST_TOKEN ?? '';
  const openlistUsername = env.OPENLIST_USERNAME ?? '';
  const openlistPassword = env.OPENLIST_PASSWORD ?? '';

  if (mode === 'openlist') {
    if (!openlistPublicBase) {
      throw new ConfigError(
        'OPENLIST_PUBLIC_BASE is required in openlist mode '
        + '(e.g. https://openlist.example.com or /openlist if it shares this domain)',
      );
    }
    if (!/^(https?:\/\/|\/)/i.test(openlistPublicBase)) {
      throw new ConfigError('OPENLIST_PUBLIC_BASE must be an absolute URL or a root-relative path');
    }
  } else {
    if (!openlistUrl) {
      throw new ConfigError('OPENLIST_URL is required in redirect mode (the internal OpenList address)');
    }
    if (!/^https?:\/\//i.test(openlistUrl)) {
      throw new ConfigError('OPENLIST_URL must start with http:// or https://');
    }
  }

  if (openlistUrl && !/^https?:\/\//i.test(openlistUrl)) {
    throw new ConfigError('OPENLIST_URL must start with http:// or https://');
  }

  return {
    mode,
    port,
    catalogPath: env.CATALOG_PATH || '/data/catalog.json',
    window,
    openlistPublicBase,
    openlistUrl,
    openlistToken,
    openlistUsername,
    openlistPassword,
    openlistUserAgent: env.OPENLIST_USER_AGENT || 'openlist-hls-carousel/1.0',
    linkTtlMs: Math.max(5, parseIntEnv(env.SEGMENT_LINK_TTL, 300)) * 1000,
    includeProgramDateTime: parseBoolean(env.INCLUDE_PROGRAM_DATE_TIME, true),
  };
}
