import { normalize, type Corrections } from '../master/avatar/corrections';
import { readReference, saveReference, type ReferenceRecipe } from './referenceRun';
import {
  defaultTrainingSettings,
  isTrainingSettings,
  type TrainingSettings,
} from './speechCalibration';
import type { Role, Segment } from './training';
import { datasetClipLimit, datasetPhotoBytes } from './avatarDatasetFormat';

export const accepted = [
  'image/jpeg',
  'image/webp',
  'image/png',
  'video/mp4',
  'video/webm',
  'video/quicktime',
];
export const sampleLimit = 720;
export function sampleTimes(duration: number) {
  if (!Number.isFinite(duration) || duration <= 0) throw Error('Keine gültige Videolänge.');
  const count = Math.min(sampleLimit, Math.max(1, Math.ceil(duration * 24 - 0.001)));
  const step = Math.max(1 / 24, duration / count);
  return Array.from({ length: count }, (_, i) =>
    Math.min(duration * 0.9999, i * step + Math.min(0.004, step * 0.1)),
  );
}
export function frameAt(times: readonly { time: number }[], time: number) {
  let low = 0,
    high = times.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (times[mid].time <= time + 0.005) low = mid + 1;
    else high = mid;
  }
  return Math.max(0, low - 1);
}

export function project(
  files: File[],
  profile: Corrections,
  selected: number,
  frame: number,
  base = -1,
  roles?: (Role | undefined)[],
  segments?: (Segment | undefined)[],
  settings?: TrainingSettings,
  reference?: ReferenceRecipe,
) {
  if (settings !== undefined && !isTrainingSettings(settings))
    throw Error('Ungültige Trainingseinstellungen.');
  const payload = new TextEncoder().encode(
    JSON.stringify({
      files: files.map(({ name, type, size }) => ({ name, type, size })),
      profile,
      selected,
      base,
      roles,
      segments,
      frame,
      settings,
      reference: reference === undefined ? undefined : saveReference(reference),
    }),
  );
  const header = new DataView(new ArrayBuffer(8));
  header.setUint32(0, 0x42434131);
  header.setUint32(4, payload.byteLength);
  return new Blob([header, payload, ...files], { type: 'application/octet-stream' });
}

export async function restore(file: Blob) {
  const header = new DataView(await file.slice(0, 8).arrayBuffer());
  if (header.byteLength !== 8 || header.getUint32(0) !== 0x42434131)
    throw Error('Kein Creator-Projekt.');
  let offset = 8 + header.getUint32(4);
  if (offset > file.size || offset > 1024 * 1024) throw Error('Ungültiger Projektkopf.');
  const data = JSON.parse(await file.slice(8, offset).text());
  if (
    !Array.isArray(data?.files) ||
    !data.files.length ||
    data.files.length > 100 ||
    !Number.isInteger(data.selected) ||
    data.selected < 0 ||
    data.selected >= data.files.length ||
    !Number.isInteger(data.frame) ||
    data.frame < 0 ||
    data.frame >= sampleLimit
  )
    throw Error('Ungültiges Projekt.');
  // Early BCA1 projects have no training fields. If present, the arrays must
  // align with *all* sources, otherwise an excluded video could become training data.
  const aligned = (slots: unknown) =>
    slots === undefined || (Array.isArray(slots) && slots.length === data.files.length);
  if (!aligned(data.roles)) throw Error('Ungültige Rollenverteilung.');
  if (!aligned(data.segments)) throw Error('Ungültiger Ausschnitt.');
  // Only an absent field is legacy. Never apply silently substituted options
  // when a newer file contains corrupt or unsupported settings.
  const settings: unknown = data.settings === undefined ? defaultTrainingSettings : data.settings;
  if (!isTrainingSettings(settings)) throw Error('Ungültige Trainingseinstellungen.');
  const reference = data.reference === undefined ? undefined : readReference(data.reference);
  const files: File[] = data.files.map((entry: File | null) => {
    if (!entry || typeof entry !== 'object') throw Error('Material beschädigt.');
    const { name, type, size } = entry;
    if (
      !accepted.includes(type) ||
      typeof name !== 'string' ||
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      size > (type.startsWith('image/') ? datasetPhotoBytes : datasetClipLimit) ||
      offset + size > file.size
    )
      throw Error('Material beschädigt.');
    const source = new File([file.slice(offset, offset + size)], name, { type });
    offset += size;
    return source;
  });
  if (offset !== file.size) throw Error('Ungültige Projektgröße.');
  const roles: (Role | undefined)[] = files.map((file, i) => {
    const role = data.roles?.[i];
    // A null slot is an image, not permission to turn a video into training data.
    if (data.roles === undefined || (role == null && !file.type.startsWith('video/'))) return;
    if (!file.type.startsWith('video/') || !['train', 'test', 'off'].includes(role))
      throw Error('Ungültige Rolle.');
    return role;
  });
  return {
    files,
    roles,
    settings: { ...settings },
    reference,
    segments: files.map((file, i): Segment | undefined => {
      const segment = data.segments?.[i];
      if (segment == null) return;
      if (
        !file.type.startsWith('video/') ||
        !Array.isArray(segment) ||
        segment.length !== 2 ||
        !segment.every(Number.isInteger) ||
        segment[0] < 0 ||
        segment[1] >= sampleLimit ||
        segment[0] > segment[1]
      )
        throw Error('Ungültiger Ausschnitt.');
      return [segment[0], segment[1]];
    }),
    profile: normalize(data.profile),
    base:
      Number.isInteger(data.base) && files[data.base]?.type.startsWith('image/')
        ? Number(data.base)
        : -1,
    selected: data.selected as number,
    frame: data.frame as number,
  };
}
export type DownloadLink = {
  href: string;
  name: string;
  requested: boolean;
  release: () => void;
};

export function download(blob: Blob, name: string, retain = false): DownloadLink {
  const url = URL.createObjectURL(blob);
  const release = () => URL.revokeObjectURL(url);
  let a: HTMLAnchorElement | undefined;
  try {
    a = document.createElement('a');
    a.hidden = true;
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    if (!retain) window.setTimeout(release, 30000);
    return { href: url, name, release, requested: true };
  } catch (error) {
    if (retain) return { href: url, name, release, requested: false };
    release();
    throw error;
  } finally {
    a?.remove();
  }
}

type SavePicker = (options: {
  suggestedName: string;
  types: { description: string; accept: Record<string, string[]> }[];
}) => Promise<{
  createWritable: () => Promise<{
    write: (blob: Blob) => Promise<void>;
    close: () => Promise<void>;
    abort: () => Promise<void>;
  }>;
}>;

function projectPicker() {
  if (typeof window !== 'undefined' && window.top === window)
    return (window as Window & { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
}

export const supportsProjectPicker = () => typeof projectPicker() === 'function';

export async function writeProject(file: Blob, suggestedName: string) {
  const picker = projectPicker();
  if (!picker) throw Error('Speicherort nicht verfügbar.');
  // Call the picker during the explicit button gesture, before awaiting anything.
  let handle: Awaited<ReturnType<SavePicker>>;
  try {
    handle = await picker.call(window, {
      suggestedName,
      types: [
        {
          description: 'Avatar-Creator-Projekt',
          accept: { 'application/octet-stream': ['.bcavatar'] },
        },
      ],
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return false;
    throw error;
  }
  const writable = await handle.createWritable();
  try {
    await writable.write(file);
    await writable.close();
    return true;
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
}
