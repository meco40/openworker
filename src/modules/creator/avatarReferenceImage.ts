export const referencePhotoLimit = 8;
export const referencePhotoBytes = 20 * 1024 * 1024;
const maxSide = 8192;
const maxPixels = 32_000_000;
const minSide = 128;

type PhotoType = 'image/jpeg' | 'image/png' | 'image/webp';
type ImageBounds = { type: PhotoType; width: number; height: number };
export type PhotoSource = { file: File; sha256: string };
export type ReferencePhoto = PhotoSource & {
  width: number;
  height: number;
  preview: string;
};

const jpegSOF = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);
const png = [137, 80, 78, 71, 13, 10, 26, 10];

function tag(bytes: Uint8Array, offset: number, name: string) {
  return (
    offset + name.length <= bytes.length &&
    [...name].every((letter, i) => bytes[offset + i] === letter.charCodeAt(0))
  );
}
function jpeg(bytes: Uint8Array, data: DataView): ImageBounds | undefined {
  let i = 2;
  while (i + 3 < bytes.length && bytes[i] === 255) {
    while (bytes[i] === 255) i++;
    const marker = bytes[i++];
    if (marker === 0xda || marker === 0xd9 || marker === 0 || i + 2 > bytes.length) break;
    const length = data.getUint16(i);
    if (length < 2 || i + length > bytes.length) break;
    if (jpegSOF.has(marker) && length >= 8)
      return { type: 'image/jpeg', width: data.getUint16(i + 5), height: data.getUint16(i + 3) };
    i += length;
  }
}
function pngBounds(bytes: Uint8Array, data: DataView): ImageBounds | undefined {
  if (bytes.length < 33 || data.getUint32(8) !== 13 || !tag(bytes, 12, 'IHDR')) return;
  for (let i = 33; i + 12 <= bytes.length;) {
    const size = data.getUint32(i);
    if (tag(bytes, i + 4, 'acTL')) throw Error('Animierte Bilder sind keine Einzelreferenzen.');
    if (tag(bytes, i + 4, 'IDAT')) break;
    i += size + 12;
  }
  return { type: 'image/png', width: data.getUint32(16), height: data.getUint32(20) };
}
function webp(bytes: Uint8Array, data: DataView): ImageBounds | undefined {
  if (bytes.length < 30 || !tag(bytes, 8, 'WEBP')) return;
  const end = data.getUint32(4, true) + 8;
  if (end > bytes.length || end < 30) return;
  for (let i = 12; i + 8 <= end;) {
    const len = data.getUint32(i + 4, true);
    const p = i + 8;
    if (p + len > end) return;
    if (tag(bytes, i, 'VP8X') && len >= 10) {
      if (bytes[p] & 0x02) throw Error('Animierte Bilder sind keine Einzelreferenzen.');
      const u24 = (start: number) =>
        bytes[start] + bytes[start + 1] * 256 + bytes[start + 2] * 65536;
      return { type: 'image/webp', width: u24(p + 4) + 1, height: u24(p + 7) + 1 };
    }
    if (
      tag(bytes, i, 'VP8 ') &&
      len >= 10 &&
      bytes[p + 3] === 0x9d &&
      bytes[p + 4] === 1 &&
      bytes[p + 5] === 0x2a
    )
      return {
        type: 'image/webp',
        width: data.getUint16(p + 6, true) & 0x3fff,
        height: data.getUint16(p + 8, true) & 0x3fff,
      };
    if (tag(bytes, i, 'VP8L') && len >= 5 && bytes[p] === 0x2f) {
      const shape = data.getUint32(p + 1, true);
      return {
        type: 'image/webp',
        width: (shape & 0x3fff) + 1,
        height: ((shape >>> 14) & 0x3fff) + 1,
      };
    }
    i = p + len + (len % 2);
  }
}

function dims(width: number, height: number) {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    Math.min(width, height) < minSide ||
    Math.max(width, height) > maxSide ||
    width * height > maxPixels
  )
    throw Error(
      'Bildgröße nicht unterstützt: mindestens 128 px je Seite, höchstens 8192 px pro Seite und 32 Megapixel.',
    );
}

export function referenceImageHeader(input: ArrayBuffer): ImageBounds {
  const b = new Uint8Array(input),
    data = new DataView(input);
  const parsed = png.every((n, i) => b[i] === n)
    ? pngBounds(b, data)
    : b[0] === 255 && b[1] === 216
      ? jpeg(b, data)
      : tag(b, 0, 'RIFF')
        ? webp(b, data)
        : undefined;
  if (!parsed) throw Error('Kein lesbares JPEG-, PNG- oder WebP-Foto.');
  dims(parsed.width, parsed.height);
  return parsed;
}

export async function inspectPhotoSource(file: File, signal: AbortSignal): Promise<PhotoSource> {
  signal.throwIfAborted();
  if (!file.size || file.size > referencePhotoBytes)
    throw Error('Leere Datei oder größer als 20 MiB.');
  if (!globalThis.crypto?.subtle)
    throw Error('Prüfsummen brauchen localhost oder eine sichere HTTPS-Verbindung.');
  const bytes = await file.arrayBuffer();
  signal.throwIfAborted();
  const header = referenceImageHeader(bytes);
  if (file.type && file.type !== 'application/octet-stream' && file.type !== header.type)
    throw Error('Dateityp passt nicht zum tatsächlichen Bildformat.');
  const sha = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  signal.throwIfAborted();
  return {
    file:
      file.type === header.type
        ? file
        : new File([file], file.name, { type: header.type, lastModified: file.lastModified }),
    sha256: Array.from(sha, (v) => v.toString(16).padStart(2, '0')).join(''),
  };
}

export async function previewReferencePhoto(
  source: PhotoSource,
  signal: AbortSignal,
): Promise<ReferencePhoto> {
  signal.throwIfAborted();
  let image: ImageBitmap | HTMLImageElement;
  let width: number, height: number;
  let release: () => void;
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(source.file, { imageOrientation: 'from-image' });
    image = bitmap;
    ({ width, height } = bitmap);
    release = () => bitmap.close();
  } else {
    const img = document.createElement('img');
    const href = URL.createObjectURL(source.file);
    try {
      img.src = href;
      await img.decode();
      image = img;
      width = img.naturalWidth;
      height = img.naturalHeight;
      release = () => URL.revokeObjectURL(href);
    } catch (reason) {
      URL.revokeObjectURL(href);
      throw reason;
    }
  }
  try {
    signal.throwIfAborted();
    dims(width, height);
    const scale = Math.min(1, 360 / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw Error('Der Browser kann keine lokale Vorschau erstellen.');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const thumb = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/webp', 0.85),
    );
    signal.throwIfAborted();
    if (!thumb) throw Error('Das Bild konnte nicht als Vorschau dekodiert werden.');
    return { ...source, width, height, preview: URL.createObjectURL(thumb) };
  } finally {
    release();
  }
}
