/**
 * Parse the (VOD) HLS media playlist written by ffmpeg so we can extract
 * segment file names and their real EXTINF durations.
 */
export function parseHlsMediaPlaylist(text) {
  const entries = [];
  let pendingDuration = null;

  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const value = line.slice('#EXTINF:'.length).split(',')[0].trim();
      const duration = Number(value);
      pendingDuration = Number.isFinite(duration) && duration > 0 ? duration : null;
      continue;
    }
    if (line.startsWith('#')) continue;
    if (pendingDuration !== null) {
      entries.push({ file: line, duration: pendingDuration });
      pendingDuration = null;
    }
  }

  return entries;
}
