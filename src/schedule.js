export class ScheduleError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ScheduleError';
  }
}

/**
 * Map wall-clock time to a position in the looping timeline.
 */
export function locate(catalog, nowMs) {
  const effectiveElapsedMs = Math.max(0, nowMs - catalog.epochMs);
  const segmentCount = catalog.segments.length;
  const loops = Math.floor(effectiveElapsedMs / catalog.totalMs);
  const remainderMs = effectiveElapsedMs - loops * catalog.totalMs;

  const starts = catalog.startsMs;
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle] <= remainderMs) low = middle;
    else high = middle - 1;
  }
  const index = low;

  return {
    elapsedMs: effectiveElapsedMs,
    loops,
    index,
    offsetMs: remainderMs - starts[index],
    absSeq: loops * segmentCount + index,
  };
}

/**
 * Absolute wall-clock start time of a global segment sequence number.
 */
export function absoluteSequenceTime(catalog, absSeq) {
  const segmentCount = catalog.segments.length;
  const loop = Math.floor(absSeq / segmentCount);
  const index = absSeq - loop * segmentCount;
  return catalog.epochMs + loop * catalog.totalMs + catalog.startsMs[index];
}

function needsDiscontinuity(catalog, absSeq) {
  const segmentCount = catalog.segments.length;
  const index = absSeq % segmentCount;
  if (index === 0) return true;
  const previousIndex = index - 1;
  return catalog.segments[previousIndex].video !== catalog.segments[index].video;
}

/**
 * Build a live (never-ending) HLS media playlist for the current wall-clock time.
 *
 * The playlist contains the most recent `window` complete segments. Every segment
 * URI is resolved by the caller (normally to a storage/CDN URL, or an OpenList
 * /d/ URL that answers with a 302 to the storage).
 */
export function buildLivePlaylist(catalog, nowMs, { window = 3, segmentUrl, includeProgramDateTime = true } = {}) {
  if (typeof segmentUrl !== 'function') {
    throw new ScheduleError('segmentUrl callback is required');
  }
  if (!Number.isInteger(window) || window < 1) {
    throw new ScheduleError('window must be a positive integer');
  }

  const position = locate(catalog, nowMs);
  const segmentCount = catalog.segments.length;
  const startAbsSeq = Math.max(0, position.absSeq - window + 1);
  const startLoop = Math.floor(startAbsSeq / segmentCount);
  const startIndex = startAbsSeq % segmentCount;
  const discontinuitySequence = startLoop * catalog.boundariesPerLoop
    + catalog.boundaryPrefix[startIndex];

  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${catalog.targetDuration}`,
    `#EXT-X-MEDIA-SEQUENCE:${startAbsSeq}`,
    `#EXT-X-DISCONTINUITY-SEQUENCE:${discontinuitySequence}`,
    '#EXT-X-INDEPENDENT-SEGMENTS',
  ];

  for (let absSeq = startAbsSeq; absSeq <= position.absSeq; absSeq += 1) {
    const index = absSeq % segmentCount;
    const segment = catalog.segments[index];
    const isFirst = absSeq === startAbsSeq;

    if (!isFirst && needsDiscontinuity(catalog, absSeq)) {
      lines.push('#EXT-X-DISCONTINUITY');
    }

    if (includeProgramDateTime) {
      const startedAtMs = absoluteSequenceTime(catalog, absSeq);
      // A future epoch is occasionally used to schedule a channel start. Do not
      // announce program date times in the future; some players wait for them.
      if (startedAtMs <= nowMs + 1000) {
        lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(startedAtMs).toISOString()}`);
      }
    }

    lines.push(`#EXTINF:${segment.durationSec.toFixed(3)},`);
    lines.push(segmentUrl(segment, { absSeq, index, loop: Math.floor(absSeq / segmentCount) }));
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Small JSON view used by /api/now and /healthz.
 */
export function describeNow(catalog, nowMs) {
  const position = locate(catalog, nowMs);
  const segment = catalog.segments[position.index];
  const nextSegment = catalog.segments[(position.index + 1) % catalog.segments.length];
  const startedAtMs = absoluteSequenceTime(catalog, position.absSeq);

  return {
    now: new Date(nowMs).toISOString(),
    channelName: catalog.channelName,
    loop: position.loops,
    sequence: position.absSeq,
    segment: {
      id: segment.id,
      index: segment.index,
      title: segment.title,
      path: segment.path,
      video: segment.video,
      durationSeconds: segment.durationSec,
      offsetSeconds: Number((position.offsetMs / 1000).toFixed(3)),
      startedAt: new Date(startedAtMs).toISOString(),
    },
    next: {
      title: nextSegment.title,
      path: nextSegment.path,
    },
  };
}
