import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { normalizeOpenListPath } from './util.js';

export class ChannelConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ChannelConfigError';
  }
}

const CHANNEL_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const RESERVED_CHANNEL_IDS = new Set([
  'api',
  'channel.m3u8',
  'favicon.ico',
  'healthz',
  'index.m3u8',
  'live.m3u8',
  's',
]);

function parseBooleanStrict(value, name, index) {
  if (typeof value === 'boolean') return value;
  throw new ChannelConfigError(`channels[${index}].${name} must be a boolean`);
}

function parseNumberInRange(value, name, index, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) {
    throw new ChannelConfigError(
      `channels[${index}].${name} must be a number between ${min} and ${max}`,
    );
  }
  return number;
}

function parseIntegerInRange(value, name, index, min, max) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new ChannelConfigError(
      `channels[${index}].${name} must be an integer between ${min} and ${max}`,
    );
  }
  return number;
}

function resolveAssetPath(baseDir, value) {
  return path.isAbsolute(value) ? path.resolve(value) : path.resolve(baseDir, value);
}

function normalizeChannel(raw, index, baseDir) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ChannelConfigError(`channels[${index}] must be an object`);
  }

  const id = String(raw.id ?? '').trim();
  if (!CHANNEL_ID_PATTERN.test(id)) {
    throw new ChannelConfigError(
      `channels[${index}].id must match ${CHANNEL_ID_PATTERN} (URL-safe lowercase id)`,
    );
  }
  if (RESERVED_CHANNEL_IDS.has(id)) {
    throw new ChannelConfigError(`channels[${index}].id "${id}" is reserved`);
  }

  const name = String(raw.name ?? id).trim() || id;

  if (!raw.source || typeof raw.source !== 'object' || Array.isArray(raw.source)) {
    throw new ChannelConfigError(`channels[${index}].source must be an object`);
  }
  const sourceType = String(raw.source.type ?? '').trim().toLowerCase();
  if (sourceType !== 'openlist' && sourceType !== 'local') {
    throw new ChannelConfigError(
      `channels[${index}].source.type must be "openlist" or "local"`,
    );
  }
  const rawSourcePath = String(raw.source.path ?? '').trim();
  if (!rawSourcePath) {
    throw new ChannelConfigError(`channels[${index}].source.path is required`);
  }
  const sourcePath = sourceType === 'openlist'
    ? normalizeOpenListPath(rawSourcePath)
    : resolveAssetPath(baseDir, rawSourcePath);

  const rawDest = String(raw.dest ?? '').trim();
  if (!rawDest) {
    throw new ChannelConfigError(`channels[${index}].dest is required`);
  }
  const dest = normalizeOpenListPath(rawDest);

  const catalogPath = raw.catalog
    ? resolveAssetPath(baseDir, String(raw.catalog))
    : path.join(baseDir, 'channels', id, 'catalog.json');
  const statePath = raw.state
    ? resolveAssetPath(baseDir, String(raw.state))
    : `${catalogPath}.state.json`;

  const segmentUrlTemplate = raw.segmentUrlTemplate === undefined
    ? null
    : String(raw.segmentUrlTemplate);
  if (segmentUrlTemplate !== null && !segmentUrlTemplate.includes('{path}')) {
    throw new ChannelConfigError(
      `channels[${index}].segmentUrlTemplate must contain the {path} placeholder`,
    );
  }

  let epoch = null;
  if (raw.epoch !== undefined) {
    epoch = String(raw.epoch);
    if (!Number.isFinite(Date.parse(epoch))) {
      throw new ChannelConfigError(`channels[${index}].epoch must be an ISO date/time string`);
    }
  }

  return {
    id,
    name,
    source: { type: sourceType, path: sourcePath },
    dest,
    catalogPath,
    statePath,
    hlsTime: raw.hlsTime === undefined
      ? null
      : parseNumberInRange(raw.hlsTime, 'hlsTime', index, 0.5, 120),
    concurrency: raw.concurrency === undefined
      ? null
      : parseIntegerInRange(raw.concurrency, 'concurrency', index, 1, 16),
    epoch,
    transcode: raw.transcode === undefined
      ? null
      : parseBooleanStrict(raw.transcode, 'transcode', index),
    fallbackTranscode: raw.fallbackTranscode === undefined
      ? null
      : parseBooleanStrict(raw.fallbackTranscode, 'fallbackTranscode', index),
    segmentUrlTemplate,
    window: raw.window === undefined
      ? null
      : parseIntegerInRange(raw.window, 'window', index, 2, 20),
    includeProgramDateTime: raw.includeProgramDateTime === undefined
      ? null
      : parseBooleanStrict(raw.includeProgramDateTime, 'includeProgramDateTime', index),
  };
}

/**
 * Read multi-channel config. Returns null when the default file is absent, which
 * keeps the existing single-channel env-driven behavior. An explicitly
 * configured CHANNELS_FILE that is missing is an error.
 */
export async function loadChannelsConfig(env = process.env) {
  const explicit = Boolean(env.CHANNELS_FILE);
  const filePath = path.resolve(env.CHANNELS_FILE || '/data/channels.json');

  let text;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      if (explicit) {
        throw new ChannelConfigError(`CHANNELS_FILE not found: ${filePath}`);
      }
      return null;
    }
    throw new ChannelConfigError(`cannot read channels config ${filePath}: ${error.message}`);
  }

  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ChannelConfigError(`cannot parse channels config ${filePath}: ${error.message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ChannelConfigError('channels config must be a JSON object');
  }
  if (!Array.isArray(raw.channels) || raw.channels.length === 0) {
    throw new ChannelConfigError('channels config needs a non-empty "channels" array');
  }

  const baseDir = path.dirname(filePath);
  const channels = raw.channels.map((item, index) => normalizeChannel(item, index, baseDir));

  const ids = new Set();
  const dests = new Set();
  const catalogs = new Set();
  const states = new Set();
  for (const channel of channels) {
    if (ids.has(channel.id)) {
      throw new ChannelConfigError(`duplicate channel id: ${channel.id}`);
    }
    ids.add(channel.id);
    if (dests.has(channel.dest)) {
      throw new ChannelConfigError(`duplicate channel dest: ${channel.dest}`);
    }
    dests.add(channel.dest);
    if (catalogs.has(channel.catalogPath)) {
      throw new ChannelConfigError(`duplicate channel catalog: ${channel.catalogPath}`);
    }
    catalogs.add(channel.catalogPath);
    if (states.has(channel.statePath)) {
      throw new ChannelConfigError(`duplicate channel state: ${channel.statePath}`);
    }
    states.add(channel.statePath);
  }

  let defaultChannel = null;
  if (raw.defaultChannel !== undefined && raw.defaultChannel !== null && raw.defaultChannel !== '') {
    defaultChannel = String(raw.defaultChannel);
    if (!ids.has(defaultChannel)) {
      throw new ChannelConfigError(`defaultChannel "${defaultChannel}" does not exist`);
    }
  }

  return { filePath, channels, defaultChannel };
}

/**
 * Merge per-channel server overrides onto the global config.
 */
export function channelRuntimeConfig(globalConfig, channel) {
  return {
    ...globalConfig,
    catalogPath: channel.catalogPath,
    segmentUrlTemplate: channel.segmentUrlTemplate ?? globalConfig.segmentUrlTemplate,
    window: channel.window ?? globalConfig.window,
    includeProgramDateTime: channel.includeProgramDateTime ?? globalConfig.includeProgramDateTime,
  };
}
