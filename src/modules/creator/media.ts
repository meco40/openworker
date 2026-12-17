import { accepted } from './project';
import { avatarEvidenceFor, type AvatarEvidence } from './avatarDataset';
import { datasetClipLimit, datasetPhotoBytes } from './avatarDatasetFormat';
import type { Scan } from './scan';
import type { Source } from './training';
import { trackingCoverage, type TrackingCoverage } from './trackingCoverage';

export type Item = Source & {
  file: File;
  url: string;
  result?: Scan;
  base?: boolean;
  photoHash?: string;
  thumbnail?: string;
  tracking?: TrackingCoverage;
  avatarEvidence?: AvatarEvidence;
  frame: number;
};

const extensions = new Map([
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['png', 'image/png'],
  ['webp', 'image/webp'],
  ['mp4', 'video/mp4'],
  ['mov', 'video/quicktime'],
  ['webm', 'video/webm'],
]);

const number = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 1 });
export function fileSize(bytes: number) {
  if (bytes < 1000) return bytes + ' B';
  if (bytes < 1e6) return number.format(bytes / 1000) + ' kB';
  if (bytes < 1e9) return number.format(bytes / 1e6) + ' MB';
  return number.format(bytes / 1e9) + ' GB';
}

// Windows can supply an empty MIME type for a supported container. Only infer
// missing types on direct import, never override an explicitly different type.
export function mediaFiles(files: File[], videosOnly = false) {
  const valid: File[] = [];
  for (const file of files) {
    if (!file.size || file.size > datasetClipLimit) continue;
    const type =
      !file.type || file.type === 'application/octet-stream'
        ? extensions.get(file.name.match(/\.([^.]+)$/)?.[1]?.toLowerCase() ?? '')
        : file.type;
    if (!type || !accepted.includes(type) || (videosOnly && !type.startsWith('video/'))) continue;
    if (type.startsWith('image/') && file.size > datasetPhotoBytes) continue;
    valid.push(
      type === file.type
        ? file
        : new File([file], file.name, { type, lastModified: file.lastModified }),
    );
  }
  return valid;
}

export function material(files: File[]) {
  const entries: Item[] = [];
  try {
    for (const file of files) entries.push({ file, url: URL.createObjectURL(file), frame: 0 });
    return entries;
  } catch (error) {
    entries.forEach(({ url }) => URL.revokeObjectURL(url));
    throw error;
  }
}

export function nextScan(items: Item[], selected?: Item) {
  if (selected && !selected.result && !selected.error) return selected;
  // Excluded videos are still available for an explicit preview.
  return items.find((item) => item.role !== 'off' && !item.thumbnail && !item.error);
}

// Keep two complete video previews. Prioritize the displayed clip, then the
// last selected clip so switching repeatedly between train/test stays instant.
export function retainScan(
  items: Item[],
  url: string,
  result: Scan,
  coverage: number[],
  displayed?: string,
  previous?: string,
) {
  if (!items.some((item) => item.url === url && !item.error)) return items;
  const videos = items.filter((item) => item.url !== url && item.result?.duration);
  const keep =
    videos.find((item) => item.url === displayed) ??
    videos.find((item) => item.url === previous) ??
    videos[0];
  return items.map((item) => {
    if (item.url === url)
      return {
        ...item,
        result,
        take: result.take,
        coverage: item.take && item.take === result.take ? (item.coverage ?? coverage) : coverage,
        thumbnail: result.thumbnail,
        tracking: trackingCoverage(result),
        avatarEvidence: avatarEvidenceFor(result),
      };
    return result.duration && item.result?.duration && item !== keep
      ? { ...item, result: undefined }
      : item;
  });
}
