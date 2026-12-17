import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import {
  avatarManifest,
  datasetHeaderLimit,
  validAvatarExclusions,
} from '../../src/modules/creator/avatarDatasetFormat.ts';

export const landmarkIds = [
  33, 133, 362, 263, 159, 145, 386, 374, 1, 6, 10, 152, 234, 454, 61, 291, 13, 14, 0, 17, 468, 473,
];
export const channels = ['jaw', 'round', 'mouthWidth', 'blinkL', 'blinkR', 'yaw', 'pitch', 'roll'];
export const minRows = 16;
export const maxDurationUs = 120_000_000;
export function validateDataset(value, kind) {
  const validated = avatarManifest(value);
  if (validated.kind !== kind)
    throw Error('Dataset roles do not match the requested preparation lane.');
  return validated.clips;
}

function safeBelow(base, path) {
  const sub = relative(base, path);
  return !!sub && !isAbsolute(sub) && !sub.startsWith('..');
}

export async function assertClip(path, clip) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== clip.bytes)
    throw Error('Clip size or type mismatch.');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (hash.digest('hex') !== clip.sha256) throw Error('Clip SHA-256 mismatch.');
}

export async function readDataset(manifest, kind) {
  const file = resolve(manifest);
  const base = await realpath(dirname(file));
  const canonical = await realpath(file);
  const meta = await lstat(file);
  if (
    !safeBelow(base, canonical) ||
    !meta.isFile() ||
    meta.isSymbolicLink() ||
    meta.size > datasetHeaderLimit
  )
    throw Error('Unsafe or oversized dataset manifest.');
  const manifestData = JSON.parse(await readFile(file, 'utf8'));
  const clips = validateDataset(manifestData, kind);
  const result = [],
    photos = [];
  for (const clip of [...clips, ...(manifestData.photos ?? [])]) {
    const path = resolve(base, clip.file);
    if (!safeBelow(base, await realpath(path))) throw Error('Clip outside extracted dataset.');
    await assertClip(path, clip);
    if (clip.role === 'train') photos.push({ ...clip, path });
    else if (clip.role !== 'review') result.push({ ...clip, path });
  }
  return { subject: manifestData.targetId, clips: result, photos };
}

function microseconds(value) {
  if (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value)) return null;
  const us = Math.round(Number(value) * 1e6);
  return Number.isSafeInteger(us) ? us : null;
}

export function presentationTimes(frames) {
  if (!Array.isArray(frames) || frames.length < minRows || frames.length > 28_800)
    throw Error('Invalid or unsupported frame count.');
  const pts = frames.map(({ best_effort_timestamp_time: value }) => microseconds(value));
  if (!pts.every((time, i) => Number.isSafeInteger(time) && (!i || time >= pts[i - 1])))
    throw Error('Missing or unordered decoded presentation timestamps.');
  const first = pts[0];
  const unique = pts.flatMap((time, frameIndex) =>
    frameIndex && time === pts[frameIndex - 1] ? [] : [{ frameIndex, ptsUs: time - first }],
  );
  if (unique.length < minRows || unique.at(-1).ptsUs <= 0 || unique.at(-1).ptsUs > maxDurationUs)
    throw Error('Not enough distinct decoded timing or more than 120 seconds.');
  return unique;
}

export function videoClock(frames, stream, container) {
  const rows = presentationTimes(frames);
  const last = rows.at(-1).ptsUs;
  const frame = frames.at(-1);
  const tail = microseconds(frame.duration_time) ?? microseconds(frame.pkt_duration_time);
  // Container duration can include extra audio after the last picture. Don't
  // use it as the end of a reviewer-authorized video range.
  const extent = tail > 0 ? last + tail : microseconds(stream?.duration);
  return {
    rows,
    decodedFrames: frames.length,
    firstPtsUs: microseconds(frames[0].best_effort_timestamp_time),
    containerStartUs: microseconds(container?.start_time),
    endUs: Number.isSafeInteger(extent) && extent > last ? extent : last + 1,
  };
}

function alignedClock(clock, evidence) {
  if (clock.containerStartUs === clock.firstPtsUs) return true;
  // A noncoincident audio/container clock can't be presumed to be the
  // reviewer's clock. Match a source-relative, decoded evidence prefix and the
  // original PTS grid rather than silently shifting the exclusion interval.
  if (
    evidence?.timing !== 'presented-pts' ||
    evidence.samples.length < 3 ||
    evidence.samples[0].ptsUs !== 0
  )
    return false;
  const times = new Set(clock.rows.map(({ ptsUs }) => ptsUs));
  const measured = new Set(evidence.samples.map(({ ptsUs }) => ptsUs));
  return measured.size >= 3 && [...measured].every((ptsUs) => ptsUs !== null && times.has(ptsUs));
}

export function excludeReviewedFrames(clock, clip) {
  const correction = clip.exclusions;
  if (correction === undefined) return { rows: clock.rows, excludedPts: 0 };
  if (clip.role !== 'target' && clip.role !== 'motion-train')
    throw Error('Review exclusions cannot modify an evaluation clip.');
  const ranges = correction?.ranges;
  if (
    correction?.version !== 1 ||
    !validAvatarExclusions(ranges, clock.endUs) ||
    !ranges.length ||
    ranges.some((range, i) => i > 0 && ranges[i - 1].endUs > range.startUs)
  )
    throw Error(
      'Review exclusions must be sorted, disjoint and inside the decoded video duration.',
    );
  if (!alignedClock(clock, clip.evidence))
    throw Error('Review exclusions require an unambiguous original video timestamp origin.');
  let i = 0;
  const rows = clock.rows.filter(({ ptsUs }) => {
    while (i < ranges.length && ptsUs >= ranges[i].endUs) i++;
    return i >= ranges.length || ptsUs < ranges[i].startUs;
  });
  return { rows, excludedPts: clock.rows.length - rows.length };
}

export function timeSample(rows, limit) {
  if (rows.length <= limit) return rows;
  const start = rows[0].ptsUs;
  const last = rows.at(-1).ptsUs;
  const result = [rows[0]];
  let left = 0;
  for (let i = 1; i < limit - 1; i++) {
    // At most time limit points, roughly evenly spaced across the full
    // presentation timeline. Preserve original decoder indices after skips.
    const expected = start + (i * (last - start)) / (limit - 1);
    let lo = left + 1;
    let hi = rows.length - limit + i;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rows[mid].ptsUs < expected) lo = mid + 1;
      else hi = mid;
    }
    const before = lo - 1;
    if (
      before > left &&
      Math.abs(rows[before].ptsUs - expected) <= Math.abs(rows[lo].ptsUs - expected)
    )
      lo = before;
    result.push(rows[lo]);
    left = lo;
  }
  result.push(rows.at(-1));
  return result;
}

export function frameSelection(candidates) {
  // FFmpeg's expression parser rejects a long left-associative sum even
  // when the individual terms are valid. Keep recursion logarithmic.
  const balanced = (begin, end) => {
    if (end === begin + 1) return 'eq(n\\,' + candidates[begin].frameIndex + ')';
    const middle = (begin + end) >> 1;
    return '(' + balanced(begin, middle) + '+' + balanced(middle, end) + ')';
  };
  if (!candidates.length) throw Error('No candidate frames.');
  return balanced(0, candidates.length);
}

export function normalizeMotion(rows) {
  const medians = [5, 6, 7].map((k) => {
    const values = rows.map((row) => row.values[k]).sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    return (values[mid] + values[Math.floor((values.length - 1) / 2)]) / 2;
  });
  return rows.map(({ ptsUs, values }) => ({
    ptsUs,
    values: values.map((value, i) =>
      i < 5 ? value : Math.max(-1, Math.min(1, (value - medians[i - 5]) / (Math.PI / 2))),
    ),
  }));
}
