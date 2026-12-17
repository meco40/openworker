// The same strictly bounded wire contract is used in the browser and the
// offline extractor. A project, a dataset and a trained model are distinct.
export const datasetFormat = 'betaclaw.creator.avatar-dataset';
export const datasetMagic = 0x42434431; // BCD1
export const datasetVersion = 2;
export const datasetPhotoVersion = 3;
export const datasetPhotoLimit = 8;
export const datasetPhotoBytes = 20 * 1024 * 1024;
const photoExtensions = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' } as const;
type PhotoMime = keyof typeof photoExtensions;
export const validPhotoMime = (mime: unknown): mime is PhotoMime =>
  typeof mime === 'string' && Object.hasOwn(photoExtensions, mime);
export const photoFilename = (index: number, mime: PhotoMime) =>
  'photo-' + String(index + 1).padStart(2, '0') + '.' + photoExtensions[mime];
export type DatasetPhoto = {
  file: string;
  mime: PhotoMime;
  role: 'train' | 'review';
  bytes: number;
  sha256: string;
};
export const datasetTarget = 'project-target';
export const datasetHeaderLimit = 1024 * 1024;
export const datasetClipLimit = 150_000_000;
export const datasetSampleLimit = 720;
export const datasetAnnotationLimit = 128;
export const datasetExclusionLimit = 128;
export const avatarCueKinds = {
  mouth: ['speech', 'closed-lips'],
  eyes: ['blink', 'gaze'],
  expression: ['smile', 'laugh', 'sad-look', 'neutral'],
  head: ['turn-left', 'turn-right', 'nod', 'hold'],
} as const;
type CueMap = typeof avatarCueKinds;
export type AvatarAnnotation = {
  [Category in keyof CueMap]: {
    category: Category;
    cue: CueMap[Category][number];
    startUs: number;
    endUs: number;
  };
}[keyof CueMap];

// Source playback clock; the native preparer must verify its PTS origin.
export type AvatarExclusion = { startUs: number; endUs: number };

export type AvatarDatasetKind = 'appearance' | 'motion';
export type AvatarDatasetRole = 'target' | 'target-eval' | 'motion-train' | 'motion-eval' | 'off';
export type AvatarRelationship = 'target' | 'other' | 'unassigned';
type AvatarMedia = 'video/mp4' | 'video/webm' | 'video/quicktime';
export type AvatarSample = {
  index: number;
  seekUs: number;
  ptsUs: number | null;
} & (
  | {
      state: 'observed';
      eyes: [[number, number], [number, number]];
      box: [number, number, number, number];
    }
  | { state: 'no-face' | 'partial-face' | 'invalid-face' }
);
export type AvatarEvidence = {
  width: number;
  height: number;
  durationUs: number;
  timing: 'seek-request' | 'presented-pts';
  samples: AvatarSample[];
};
export type AvatarManifest = {
  format: typeof datasetFormat;
  version: typeof datasetVersion | typeof datasetPhotoVersion;
  photos?: DatasetPhoto[];
  targetId: typeof datasetTarget;
  kind: AvatarDatasetKind;
  clips: {
    file: string;
    mime: AvatarMedia;
    role: Exclude<AvatarDatasetRole, 'off'>;
    relationship: AvatarRelationship;
    bytes: number;
    sha256: string;
    audioSha256: string | null;
    evidence: AvatarEvidence | null;
    annotations?: { version: 1; cues: AvatarAnnotation[] };
    exclusions?: { version: 1; ranges: AvatarExclusion[] };
  }[];
};

const mimeExtensions = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
} as const;
export const validMedia = (value: unknown): value is AvatarMedia =>
  typeof value === 'string' && Object.hasOwn(mimeExtensions, value);
export const clipFilename = (index: number, mime: AvatarMedia) =>
  'clip-' + String(index + 1).padStart(2, '0') + '.' + mimeExtensions[mime];
export const validDigest = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const validRelationship = (value: unknown): value is AvatarRelationship =>
  value === 'target' || value === 'other' || value === 'unassigned';
export const validAvatarRole = (value: unknown): value is AvatarDatasetRole =>
  value === 'target' ||
  value === 'target-eval' ||
  value === 'motion-train' ||
  value === 'motion-eval' ||
  value === 'off';

export function avatarLane(kind: AvatarDatasetKind) {
  switch (kind) {
    case 'appearance':
      return { train: 'target', test: 'target-eval', max: 6 } as const;
    case 'motion':
      return { train: 'motion-train', test: 'motion-eval', max: 5 } as const;
    default:
      throw Error('Ungültiger Datensatztyp.');
  }
}

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}
function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}
function vector(value: unknown, length: number): value is number[] {
  return (
    Array.isArray(value) &&
    value.length === length &&
    value.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1)
  );
}

export function validAvatarAnnotations(
  value: unknown,
  durationUs: number,
): value is AvatarAnnotation[] {
  if (!Array.isArray(value) || value.length > datasetAnnotationLimit || !integer(durationUs, 1))
    return false;
  const seen = new Set<string>();
  for (const entry of value) {
    if (
      !fields(entry, ['category', 'cue', 'startUs', 'endUs']) ||
      typeof entry.category !== 'string' ||
      !Object.hasOwn(avatarCueKinds, entry.category) ||
      typeof entry.cue !== 'string' ||
      !(avatarCueKinds[entry.category as keyof CueMap] as readonly string[]).includes(entry.cue) ||
      !integer(entry.startUs, 0, durationUs - 1) ||
      !integer(entry.endUs, entry.startUs + 1, durationUs)
    )
      return false;
    const key = [entry.category, entry.cue, entry.startUs, entry.endUs].join(':');
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

function orderedDisjoint(ranges: readonly AvatarExclusion[]) {
  return ranges.every((range, i) => i === 0 || ranges[i - 1].endUs <= range.startUs);
}

export function validAvatarExclusions(
  value: unknown,
  durationUs: number,
): value is AvatarExclusion[] {
  if (!Array.isArray(value) || value.length > datasetExclusionLimit || !integer(durationUs, 1))
    return false;
  const ranges: AvatarExclusion[] = [];
  let excludedUs = 0;
  for (const range of value) {
    if (
      !fields(range, ['startUs', 'endUs']) ||
      !integer(range.startUs, 0, durationUs - 1) ||
      !integer(range.endUs, range.startUs + 1, durationUs)
    )
      return false;
    excludedUs += range.endUs - range.startUs;
    ranges.push({ startUs: range.startUs, endUs: range.endUs });
  }
  // Excluding an entire learning clip must be the separate action of disabling it.
  return excludedUs < durationUs && orderedDisjoint(ranges.sort((a, b) => a.startUs - b.startUs));
}

export function validAvatarEvidence(value: unknown): value is AvatarEvidence {
  if (
    !fields(value, ['width', 'height', 'durationUs', 'timing', 'samples']) ||
    !integer(value.width, 1, 16384) ||
    !integer(value.height, 1, 16384) ||
    !integer(value.durationUs, 1) ||
    (value.timing !== 'seek-request' && value.timing !== 'presented-pts') ||
    !Array.isArray(value.samples) ||
    !value.samples.length ||
    value.samples.length > datasetSampleLimit
  )
    return false;
  const durationUs = value.durationUs;
  let lastSeek = -1,
    lastPts = -1,
    allPresented = true;
  for (const [i, sample] of value.samples.entries()) {
    const observed = sample?.state === 'observed';
    const keys = ['index', 'seekUs', 'ptsUs', 'state'];
    if (observed) keys.push('eyes', 'box');
    if (
      !fields(sample, keys) ||
      sample.index !== i ||
      !integer(sample.seekUs, lastSeek + 1, durationUs)
    )
      return false;
    lastSeek = sample.seekUs;
    if (sample.ptsUs === null) allPresented = false;
    else {
      if (!integer(sample.ptsUs, Math.max(0, lastPts), durationUs)) return false;
      lastPts = sample.ptsUs;
    }
    if (observed) {
      if (
        !Array.isArray(sample.eyes) ||
        sample.eyes.length !== 2 ||
        !sample.eyes.every((eye) => vector(eye, 2)) ||
        !vector(sample.box, 4) ||
        sample.box[0] >= sample.box[2] ||
        sample.box[1] >= sample.box[3]
      )
        return false;
    } else if (
      sample.state !== 'no-face' &&
      sample.state !== 'partial-face' &&
      sample.state !== 'invalid-face'
    ) {
      return false;
    }
  }
  return allPresented === (value.timing === 'presented-pts');
}

export function avatarManifest(value: unknown): AvatarManifest {
  const keys = ['format', 'version', 'targetId', 'kind', 'clips'];
  const withPhotos = fields(value, [...keys, 'photos']) && value.version === datasetPhotoVersion;
  if (
    !(withPhotos || (fields(value, keys) && value.version === datasetVersion)) ||
    value.format !== datasetFormat ||
    value.targetId !== datasetTarget ||
    (value.kind !== 'appearance' && value.kind !== 'motion') ||
    !Array.isArray(value.clips)
  )
    throw Error('Ungültiges Avatar-Datensatzformat.');
  const { max, train, test } = avatarLane(value.kind);
  if (value.clips.length < 2 || value.clips.length > max) throw Error('Ungültige Anzahl Clips.');
  const seen = new Set<string>(),
    audio = new Set<string>();
  let checks = 0;
  for (const [i, clip] of value.clips.entries()) {
    const keys = [
      'file',
      'role',
      'relationship',
      'mime',
      'bytes',
      'sha256',
      'audioSha256',
      'evidence',
    ];
    const tagged = !!clip && typeof clip === 'object' && Object.hasOwn(clip, 'annotations');
    const masked = !!clip && typeof clip === 'object' && Object.hasOwn(clip, 'exclusions');
    if (tagged) keys.push('annotations');
    if (masked) keys.push('exclusions');
    if (
      !fields(clip, keys) ||
      !validMedia(clip.mime) ||
      clip.file !== clipFilename(i, clip.mime) ||
      !integer(clip.bytes, 1, datasetClipLimit) ||
      (clip.role !== train && clip.role !== test) ||
      !validRelationship(clip.relationship) ||
      (value.kind === 'appearance' && clip.relationship !== 'target') ||
      !validDigest(clip.sha256) ||
      (clip.audioSha256 !== null && !validDigest(clip.audioSha256)) ||
      (clip.evidence !== null && !validAvatarEvidence(clip.evidence))
    )
      throw Error('Ungültiger Clip im Datensatz.');
    if (
      tagged &&
      (!validAvatarEvidence(clip.evidence) ||
        !fields(clip.annotations, ['version', 'cues']) ||
        clip.annotations.version !== 1 ||
        !validAvatarAnnotations(clip.annotations.cues, clip.evidence.durationUs) ||
        !clip.annotations.cues.length)
    )
      throw Error('Ungültige Clip-Markierungen.');
    if (
      masked &&
      (clip.role !== train ||
        !validAvatarEvidence(clip.evidence) ||
        !fields(clip.exclusions, ['version', 'ranges']) ||
        clip.exclusions.version !== 1 ||
        !validAvatarExclusions(clip.exclusions.ranges, clip.evidence.durationUs) ||
        !clip.exclusions.ranges.length ||
        !orderedDisjoint(clip.exclusions.ranges))
    )
      throw Error('Ungültige Lernausschlüsse. Prüfclips müssen vollständig bleiben.');
    if (seen.has(clip.sha256) || (clip.audioSha256 && audio.has(clip.audioSha256)))
      throw Error(
        'Doppelte Quelldatei oder identische Tonspur. Verwende getrennte Originalaufnahmen.',
      );
    seen.add(clip.sha256);
    if (clip.audioSha256) audio.add(clip.audioSha256);
    if (clip.role === test) checks++;
  }
  if (checks !== 1) throw Error('Ein Datensatz braucht genau einen getrennten Prüfclip.');
  if (withPhotos) {
    if (
      value.kind !== 'appearance' ||
      !Array.isArray(value.photos) ||
      !integer(value.photos.length, 1, datasetPhotoLimit)
    )
      throw Error('Fotos gehören ausschließlich zum Zielaussehen.');
    for (const [i, photo] of value.photos.entries()) {
      if (
        !fields(photo, ['file', 'role', 'mime', 'bytes', 'sha256']) ||
        !validPhotoMime(photo.mime) ||
        photo.file !== photoFilename(i, photo.mime) ||
        (photo.role !== 'train' && photo.role !== 'review') ||
        !integer(photo.bytes, 1, datasetPhotoBytes) ||
        !validDigest(photo.sha256) ||
        seen.has(photo.sha256)
      )
        throw Error('Ungültiges oder doppeltes Foto im Datensatz.');
      seen.add(photo.sha256);
    }
  }
  return value as AvatarManifest;
}

// Combining an appearance model with a motion model cannot treat a recording
// as independent evaluation evidence if it trained either component.
export function assertCompatibleAvatarSplits(appearance: AvatarManifest, motion: AvatarManifest) {
  if (
    appearance.kind !== 'appearance' ||
    motion.kind !== 'motion' ||
    appearance.targetId !== motion.targetId
  )
    throw Error('Aussehen und Bewegung müssen für denselben Ziel-Datensatz geprüft werden.');
  const media = new Map(appearance.clips.map((clip) => [clip.sha256, clip.role === 'target-eval']));
  const audio = new Map(
    appearance.clips.flatMap((clip) =>
      clip.audioSha256 ? [[clip.audioSha256, clip.role === 'target-eval'] as const] : [],
    ),
  );
  for (const clip of motion.clips) {
    const evaluation = clip.role === 'motion-eval';
    const matches = [
      media.get(clip.sha256),
      clip.audioSha256 ? audio.get(clip.audioSha256) : undefined,
    ];
    if (matches.some((seen) => seen !== undefined && seen !== evaluation))
      throw Error('Eine Prüfaufnahme steckt zugleich im Lernmaterial der anderen Spur.');
  }
}
