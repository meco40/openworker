import {
  avatarLane,
  avatarManifest,
  clipFilename,
  datasetClipLimit,
  datasetFormat,
  datasetHeaderLimit,
  datasetMagic,
  datasetPhotoBytes,
  datasetPhotoLimit,
  datasetPhotoVersion,
  photoFilename,
  validPhotoMime,
  type DatasetPhoto,
  datasetTarget,
  datasetVersion,
  validAvatarAnnotations,
  validAvatarEvidence,
  validAvatarExclusions,
  validAvatarRole,
  validDigest,
  validMedia,
  validRelationship,
  type AvatarAnnotation,
  type AvatarDatasetKind,
  type AvatarDatasetRole,
  type AvatarEvidence,
  type AvatarExclusion,
  type AvatarManifest,
  type AvatarRelationship,
  type AvatarSample,
} from './avatarDatasetFormat';
import { inspectPhotoSource } from './avatarReferenceImage';
import { hashBlob } from './hashBlob';
import type { Frame, Scan } from './scan';
import type { Take } from './training';

export type {
  AvatarAnnotation,
  AvatarDatasetKind,
  AvatarDatasetRole,
  AvatarEvidence,
  AvatarExclusion,
  AvatarRelationship,
} from './avatarDatasetFormat';
export {
  avatarCueKinds,
  datasetAnnotationLimit,
  datasetExclusionLimit,
  validAvatarExclusions,
} from './avatarDatasetFormat';
export type AvatarDatasetInput = {
  file: File;
  role: AvatarDatasetRole;
  relationship?: AvatarRelationship;
  avatarEvidence?: AvatarEvidence;
  annotations?: readonly AvatarAnnotation[];
  exclusions?: readonly AvatarExclusion[];
  take?: Pick<Take, 'hash' | 'rows'>;
  audioSha256?: string | null;
};

const quant = (n: number) => Math.round(n * 1e6) / 1e6;
const point = ({ x, y }: { x: number; y: number }): [number, number] => [quant(x), quant(y)];
function sample(frame: Frame, index: number): AvatarSample {
  const { face, time, mediaTime, tracking } = frame;
  const stamp = {
    index,
    seekUs: Math.round(time * 1e6),
    ptsUs: mediaTime === undefined ? null : Math.round(mediaTime * 1e6),
  };
  if (tracking === 'missing' || !face.length) return { ...stamp, state: 'no-face' };
  if (face.length !== 478) return { ...stamp, state: 'invalid-face' };
  let left = 1,
    top = 1,
    right = 0,
    bottom = 0;
  for (const [i, p] of face.entries()) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return { ...stamp, state: 'invalid-face' };
    if (p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) return { ...stamp, state: 'partial-face' };
    if (i < 468) {
      left = Math.min(left, p.x);
      top = Math.min(top, p.y);
      right = Math.max(right, p.x);
      bottom = Math.max(bottom, p.y);
    }
  }
  const box: [number, number, number, number] = [
    quant(left),
    quant(top),
    quant(right),
    quant(bottom),
  ];
  if (box[0] >= box[2] || box[1] >= box[3]) return { ...stamp, state: 'invalid-face' };
  return { ...stamp, state: 'observed', eyes: [point(face[468]), point(face[473])], box };
}

// Keep advisory geometry in a compact sidecar, not the entire decoded preview.
// The indexed seek time is NEVER substituted for a measured presentation time.
export function avatarEvidenceFor({
  width,
  height,
  duration,
  frames,
}: Pick<Scan, 'width' | 'height' | 'duration' | 'frames'>) {
  if (!(duration > 0) || !frames.length) return;
  const samples = frames.map(sample);
  const evidence: AvatarEvidence = {
    width,
    height,
    durationUs: Math.round(duration * 1e6),
    timing: samples.every((frame) => frame.ptsUs !== null) ? 'presented-pts' : 'seek-request',
    samples,
  };
  // An inconsistent timestamp is unavailable metadata, never evidence of sync.
  return validAvatarEvidence(evidence) ? evidence : undefined;
}

function group(inputs: readonly AvatarDatasetInput[], kind: AvatarDatasetKind) {
  const lane = avatarLane(kind);
  return { lane, active: inputs.filter(({ role }) => role === lane.train || role === lane.test) };
}

export function inspectAvatarDataset(
  inputs: readonly AvatarDatasetInput[],
  kind: AvatarDatasetKind,
) {
  const { lane, active } = group(inputs, kind);
  const test = active.filter(({ role }) => role === lane.test).length;
  const excludedTest = active.some(
    ({ role, exclusions }) => role === lane.test && Array.isArray(exclusions) && exclusions.length,
  );
  const invalidExclusions = active.some(
    ({ exclusions, avatarEvidence }) =>
      exclusions !== undefined &&
      (!Array.isArray(exclusions) ||
        (exclusions.length > 0 &&
          (!validAvatarEvidence(avatarEvidence) ||
            !validAvatarExclusions(exclusions, avatarEvidence.durationUs)))),
  );
  const train = active.length - test;
  const issue = inputs.some(
    ({ role, relationship }) =>
      !validAvatarRole(role) || (relationship !== undefined && !validRelationship(relationship)),
  )
    ? 'Ungültige Rolle oder Zuordnung im Material.'
    : active.length > lane.max
      ? 'Dieser Export unterstützt hier bis zu ' + lane.max + ' Clips.'
      : !train
        ? 'Wähle mindestens einen vollständigen Lernclip.'
        : test !== 1
          ? 'Wähle genau einen getrennt aufgenommenen Prüfclip.'
          : kind === 'appearance' && active.some(({ relationship }) => relationship !== 'target')
            ? 'Nur ausdrücklich der Zielperson zugeordnete Aufnahmen dürfen das Aussehen trainieren.'
            : active.some(
                  ({ file }) =>
                    !validMedia(file.type) || !file.size || file.size > datasetClipLimit,
                )
              ? 'Verwende MP4, MOV oder WebM mit höchstens 150 MB pro Clip.'
              : active.some(
                    ({ annotations, avatarEvidence }) =>
                      annotations?.length &&
                      (!validAvatarEvidence(avatarEvidence) ||
                        !validAvatarAnnotations(annotations, avatarEvidence.durationUs)),
                  )
                ? 'Markierungen benötigen gültige Zeitbereiche innerhalb des analysierten Clips.'
                : excludedTest
                  ? 'Entferne die Lernausschlüsse am Prüfclip. Er muss vollständig bleiben.'
                  : invalidExclusions
                    ? 'Lernausschlüsse müssen im analysierten Clip liegen, dürfen sich nicht überschneiden und müssen Lernzeit übrig lassen.'
                    : undefined;
  return { train, test, excluded: inputs.length - active.length, issue };
}

function audioDigest(take?: AvatarDatasetInput['take']) {
  if (!take?.rows.some(({ feature }) => feature?.gate > 0.1)) return null;
  if (!validDigest(take.hash))
    throw Error('Die Tonspur hat keinen gültigen Prüfwert. Analysiere den Clip erneut.');
  return take.hash;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, data]) => [key, canonical(data)]),
    );
  return value;
}

type ExportOptions = {
  kind: AvatarDatasetKind;
  photos?: readonly { file: File; role: DatasetPhoto['role'] }[];
  rights: boolean;
  separateRecordings: boolean;
  sameTarget?: boolean;
  signal?: AbortSignal;
  onProgress?: (complete: number, total: number) => void;
};

type DatasetPicker = (options: {
  suggestedName: string;
  types: { description: string; accept: Record<string, string[]> }[];
}) => Promise<FileSystemFileHandle>;

const datasetMime = 'application/octet-stream';

async function datasetParts(
  inputs: readonly AvatarDatasetInput[],
  options: ExportOptions,
  name?: string,
) {
  const { kind, signal, onProgress } = options;
  if (
    options.rights !== true ||
    options.separateRecordings !== true ||
    (kind === 'appearance' && options.sameTarget !== true)
  )
    throw Error(
      'Bestätige die Rechte, getrennte Originalaufnahmen und bei Aussehen dieselbe Zielperson.',
    );
  const { issue } = inspectAvatarDataset(inputs, kind);
  if (issue) throw Error(issue);
  if (!globalThis.crypto?.subtle) throw Error('Sichere lokale Browser-Verbindung erforderlich.');
  const { active, lane } = group(inputs, kind);
  const stills = (options.photos ?? []).map(({ file, role }) => ({ file, role }));
  if (stills.length > datasetPhotoLimit || (stills.length && kind !== 'appearance'))
    throw Error('Nur Zielaufnahmen dürfen bis zu acht Fotos enthalten.');
  const total = active.length + stills.length;
  // Snapshot role and provenance before yielding; the user may edit the workbench.
  const snapshot = active.map(
    ({
      file,
      role,
      take,
      audioSha256,
      avatarEvidence,
      annotations,
      exclusions,
      relationship = 'unassigned',
    }) => {
      if (
        !validMedia(file.type) ||
        !validRelationship(relationship) ||
        (role !== lane.train && role !== lane.test)
      )
        throw Error('Ungültiger Clip.');
      if (avatarEvidence !== undefined && !validAvatarEvidence(avatarEvidence))
        throw Error('Ungültige Messdaten.');
      const cues = (annotations ?? [])
        .map((entry) => ({ ...entry }))
        .sort(
          (a, b) =>
            a.startUs - b.startUs ||
            a.endUs - b.endUs ||
            (a.category < b.category
              ? -1
              : a.category > b.category
                ? 1
                : a.cue < b.cue
                  ? -1
                  : a.cue > b.cue
                    ? 1
                    : 0),
        );
      return {
        file,
        role,
        relationship,
        mime: file.type,
        audioSha256: audioDigest(take) ?? audioSha256 ?? null,
        evidence: avatarEvidence ? structuredClone(avatarEvidence) : null,
        cues,
        ranges: (exclusions ?? [])
          .map(({ startUs, endUs }) => ({ startUs, endUs }))
          .sort((a, b) => a.startUs - b.startUs),
      };
    },
  );
  const clips: AvatarManifest['clips'] = [];
  const audio = snapshot.flatMap(({ audioSha256 }) => (audioSha256 ? [audioSha256] : []));
  if (new Set(audio).size !== audio.length)
    throw Error('Identische Tonspur. Verwende getrennte Originalaufnahmen.');
  const hashes = new Set<string>();
  signal?.throwIfAborted();
  // Keep the button's user activation. Only open the writer after verifying all sources.
  let handle: FileSystemFileHandle | undefined;
  if (name !== undefined && typeof window !== 'undefined' && window.top === window) {
    const picker = (window as Window & { showSaveFilePicker?: DatasetPicker }).showSaveFilePicker;
    if (picker) {
      handle = await picker.call(window, {
        suggestedName: name,
        types: [{ description: 'Avatar-Datensatz', accept: { [datasetMime]: ['.bcdataset'] } }],
      });
      signal?.throwIfAborted();
    }
  }
  onProgress?.(0, total);
  for (const [
    i,
    { file, mime, role, relationship, audioSha256, evidence, cues, ranges },
  ] of snapshot.entries()) {
    const sha256 = await hashBlob(file, signal);
    if (hashes.has(sha256))
      throw Error('Doppelte Quelldatei. Verwende getrennte Originalaufnahmen.');
    hashes.add(sha256);
    clips.push({
      file: clipFilename(i, mime),
      role,
      relationship,
      mime,
      bytes: file.size,
      sha256,
      audioSha256,
      evidence,
      ...(cues.length && { annotations: { version: 1, cues } }),
      ...(ranges.length && { exclusions: { version: 1, ranges } }),
    });
    onProgress?.(i + 1, total);
  }
  const photos: DatasetPhoto[] = [];
  for (const [i, { file, role }] of stills.entries()) {
    const source = await inspectPhotoSource(file, signal ?? new AbortController().signal);
    const mime = source.file.type;
    if (!validPhotoMime(mime)) throw Error('Unbekannter Fototyp.');
    photos.push({
      file: photoFilename(i, mime),
      mime,
      role,
      bytes: file.size,
      sha256: source.sha256,
    });
    onProgress?.(snapshot.length + i + 1, total);
  }
  signal?.throwIfAborted();
  const manifest = avatarManifest({
    format: datasetFormat,
    version: photos.length ? datasetPhotoVersion : datasetVersion,
    ...(photos.length && { photos }),
    targetId: datasetTarget,
    kind,
    clips,
  });
  const bytes = new TextEncoder().encode(JSON.stringify(canonical(manifest)));
  if (bytes.length > datasetHeaderLimit) throw Error('Datensatzbeschreibung ist zu groß.');
  const header = new DataView(new ArrayBuffer(8));
  header.setUint32(0, datasetMagic);
  header.setUint32(4, bytes.length);
  const parts = [
    new Blob([header, bytes]),
    ...snapshot.map(({ file }) => file),
    ...stills.map(({ file }) => file),
  ];
  return { handle, parts };
}

export async function createAvatarDataset(
  inputs: readonly AvatarDatasetInput[],
  options: ExportOptions,
) {
  const { parts } = await datasetParts(inputs, options);
  return new Blob(parts, { type: datasetMime });
}

export async function saveAvatarDataset(
  name: string,
  clips: Parameters<typeof createAvatarDataset>[0],
  options: Parameters<typeof createAvatarDataset>[1],
): Promise<Blob | undefined> {
  const { signal } = options;
  const { handle, parts } = await datasetParts(clips, options, name);
  signal?.throwIfAborted();
  if (!handle) return new Blob(parts, { type: datasetMime });
  const writable = await handle.createWritable();
  try {
    const chunk = 1024 * 1024;
    for (const part of parts) {
      for (let offset = 0; offset < part.size; offset += chunk) {
        signal?.throwIfAborted();
        await writable.write(part.slice(offset, offset + chunk));
      }
    }
    signal?.throwIfAborted();
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
}

// Verify the entire package before replacing any editable source. Reconstruct only
// generated filenames and the measured metadata. Consent is never deserialized.
export async function readAvatarDataset(file: Blob, signal: AbortSignal) {
  signal.throwIfAborted();
  if (
    file.size < 9 ||
    file.size >
      8 +
        datasetHeaderLimit +
        avatarLane('appearance').max * datasetClipLimit +
        datasetPhotoLimit * datasetPhotoBytes
  )
    throw Error('Ungültige Paketgröße.');
  const header = new DataView(await file.slice(0, 8).arrayBuffer());
  const length = header.getUint32(4);
  if (
    header.getUint32(0) !== datasetMagic ||
    !length ||
    length > datasetHeaderLimit ||
    8 + length >= file.size
  )
    throw Error('Bitte eine .bcdataset-Datei auswählen.');
  let offset = 8 + length;
  const manifest = avatarManifest(JSON.parse(await file.slice(8, offset).text()));
  const clips: AvatarDatasetInput[] = [];
  const photos: { file: File; role: DatasetPhoto['role'] }[] = [];
  async function original(entry: AvatarManifest['clips'][number] | DatasetPhoto) {
    signal.throwIfAborted();
    const part = file.slice(offset, offset + entry.bytes);
    offset += entry.bytes;
    if (part.size !== entry.bytes || (await hashBlob(part, signal)) !== entry.sha256)
      throw Error('Beschädigte Datei im Paket – ' + entry.file);
    return new File([part], entry.file, { type: entry.mime });
  }
  for (const entry of manifest.clips) {
    clips.push({
      file: await original(entry),
      role: entry.role,
      relationship: entry.relationship,
      avatarEvidence: entry.evidence ?? undefined,
      audioSha256: entry.audioSha256,
      annotations: entry.annotations?.cues,
      exclusions: entry.exclusions?.ranges,
    });
  }
  for (const entry of manifest.photos ?? [])
    photos.push({ file: await original(entry), role: entry.role });
  if (offset !== file.size) throw Error('Unerwartete Daten am Ende des Pakets.');
  return { clips, photos, manifest };
}
