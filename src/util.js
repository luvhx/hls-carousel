import crypto from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const VERSION = '3.1.0';

const VIDEO_EXTENSIONS = new Set([
  '.3gp',
  '.avi',
  '.flv',
  '.iso',
  '.m2ts',
  '.m4v',
  '.mkv',
  '.mov',
  '.mp4',
  '.mpeg',
  '.mpg',
  '.mts',
  '.rmvb',
  '.ts',
  '.vob',
  '.webm',
  '.wmv',
]);

export function trimTrailingSlashes(value) {
  return String(value ?? '').replace(/\/+$/, '');
}

export function normalizeOpenListPath(value) {
  let s = String(value ?? '/').replace(/\\/g, '/').trim();
  if (!s.startsWith('/')) s = `/${s}`;
  s = s.replace(/\/{2,}/g, '/');
  if (s.length > 1) s = s.replace(/\/+$/, '');
  return s || '/';
}

export function joinOpenListPath(...parts) {
  const meaningful = parts.filter((part) => part !== undefined && part !== null && part !== '');
  return normalizeOpenListPath(meaningful.join('/'));
}

/**
 * Percent-encode a decoded OpenList path, segment by segment, preserving "/".
 */
export function encodePathForUrl(value) {
  return normalizeOpenListPath(value)
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

export function isHiddenName(name) {
  return String(name).startsWith('.');
}

export function extName(name) {
  return path.posix.extname(String(name ?? '')).toLowerCase();
}

export function isVideoFile(name) {
  return VIDEO_EXTENSIONS.has(extName(name));
}

export function baseName(value) {
  return path.posix.basename(String(value ?? '').replace(/\\/g, '/'));
}

export function titleFromPath(value) {
  const base = baseName(value);
  const ext = path.posix.extname(base);
  return ext ? base.slice(0, -ext.length) : base;
}

export function slugify(value, fallback = 'video', maxLength = 40) {
  const slug = String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .replace(/-+/g, '-')
    .slice(0, maxLength)
    .replace(/[-._]+$/g, '');
  return slug || fallback;
}

export function shortHash(value, length = 8) {
  return crypto.createHash('sha1').update(String(value)).digest('hex').slice(0, length);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseIntEnv(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function parseFloatEnv(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseFloat(String(value));
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Resolve the generic "path -> playback URL" template from the environment.
 *
 * SEGMENT_URL_TEMPLATE wins. Otherwise SEGMENT_PUBLIC_BASE is the prefix that is
 * prepended to the encoded segment path. OPENLIST_PUBLIC_BASE is kept as a
 * legacy alias: the old OpenList direct mode appended "/d" automatically.
 */
export function resolveSegmentUrlTemplate(env = process.env) {
  const template = String(env.SEGMENT_URL_TEMPLATE ?? '').trim();
  if (template) return template;

  const publicBase = trimTrailingSlashes(env.SEGMENT_PUBLIC_BASE ?? '');
  if (publicBase) return `${publicBase}{path}`;

  const legacyOpenListBase = trimTrailingSlashes(env.OPENLIST_PUBLIC_BASE ?? '');
  if (legacyOpenListBase) return `${legacyOpenListBase}/d{path}`;

  return null;
}

export function applySegmentUrlTemplate(template, segmentPath) {
  if (!template.includes('{path}')) {
    throw new Error('segment URL template must contain {path}');
  }
  return template.replaceAll('{path}', encodePathForUrl(segmentPath));
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export async function readJson(filePath) {
  const text = await readFile(filePath, 'utf8');
  return JSON.parse(text);
}

export async function writeJsonAtomic(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(tmp, filePath);
}

export function createLogger(scope = '') {
  const prefix = scope ? `[${scope}]` : '';
  const stamp = () => new Date().toISOString();
  return {
    info: (...args) => console.log(stamp(), prefix, ...args),
    warn: (...args) => console.warn(stamp(), prefix, ...args),
    error: (...args) => console.error(stamp(), prefix, ...args),
  };
}
