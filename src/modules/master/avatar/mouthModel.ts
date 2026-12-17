export type MouthModel = {
  rgba: Uint8Array<ArrayBuffer>;
  anchors: number[][];
  scale: number[];
  subject: string;
  frames: number;
  photos: number;
  reference: string;
};

export type MouthTuning = {
  blend: number;
  opening: number;
  teeth: number;
  width: number;
  offsetY: number;
};

export type MouthSetup = { model: MouthModel; tuning: MouthTuning };

export const defaultTuning: MouthTuning = { blend: 1, opening: 1, teeth: 1, width: 1, offsetY: 0 };

const pixels = 96 * 64;
const maxBytes = 850_000;
const metadataKeys = ['subject', 'frames', 'photos', 'reference', 'anchors', 'scale'];

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function within(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && value >= min && value <= max;
}

function vector(values: unknown, anchor: boolean): number[] {
  if (!Array.isArray(values) || values.length !== 5) throw Error('Ungültiger Mundvektor.');
  return Array.from(values, (value: unknown, i) => {
    const [min, max] = !anchor ? [0.001, 0.5] : i === 4 ? [0.17, 1.41] : [-0.53, 0.53];
    if (!within(value, min, max)) throw Error('Ungültige Mundkoordinaten oder Skalierung.');
    return value;
  });
}

function metadata({ subject, frames, photos, reference, anchors, scale }: Record<string, unknown>) {
  if (
    typeof subject !== 'string' ||
    !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(subject) ||
    typeof reference !== 'string' ||
    !/^[0-9a-f]{64}$/.test(reference) ||
    !within(frames, 1, 600) ||
    !Number.isInteger(frames) ||
    !within(photos, 0, 8) ||
    !Number.isInteger(photos) ||
    !Array.isArray(anchors) ||
    !within(anchors.length, 1, 32)
  ) {
    throw Error('Ungültige Angaben zum Mundmodell.');
  }
  return {
    subject,
    frames,
    photos,
    reference,
    anchors: Array.from(anchors, (row: unknown) => vector(row, true)),
    scale: vector(scale, false),
  };
}

export function parseMouth(text: string): MouthModel {
  if (text.length > maxBytes || new TextEncoder().encode(text).length > maxBytes) {
    throw Error('Die Datei darf höchstens 850.000 Bytes groß sein.');
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw Error('Das Mundmodell enthält ungültiges JSON.');
  }
  if (
    !fields(data, [...metadataKeys, 'format', 'version', 'width', 'height', 'rgb']) ||
    data.format !== 'betaclaw.creator.mouth' ||
    data.version !== 1 ||
    data.width !== 96 ||
    data.height !== 64
  ) {
    throw Error('Unbekanntes Format des Mundmodells.');
  }
  const model = metadata(data);
  const count = model.anchors.length * pixels;
  // RGB24 always fills whole Base64 groups. No padding or whitespace is valid.
  if (
    typeof data.rgb !== 'string' ||
    data.rgb.length !== count * 4 ||
    /[^A-Za-z0-9+/]/.test(data.rgb)
  ) {
    throw Error('Ungültige RGB-Bilddaten im Mundmodell.');
  }
  const rgb = atob(data.rgb);
  const rgba = new Uint8Array(count * 4);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
    rgba[j] = rgb.charCodeAt(i);
    rgba[j + 1] = rgb.charCodeAt(i + 1);
    rgba[j + 2] = rgb.charCodeAt(i + 2);
    rgba[j + 3] = 255;
  }
  return { ...model, rgba };
}

function checkedSetup(value: unknown): MouthSetup {
  if (
    !fields(value, ['model', 'tuning']) ||
    !fields(value.model, [...metadataKeys, 'rgba']) ||
    !fields(value.tuning, ['blend', 'opening', 'teeth', 'width', 'offsetY'])
  ) {
    throw Error('Ungültiges Mundmodell oder fehlende Einstellungen.');
  }
  const { blend, opening, teeth, width, offsetY } = value.tuning;
  if (
    !within(blend, 0, 1) ||
    !within(opening, 0.6, 1.4) ||
    !within(teeth, 0, 1.6) ||
    !within(width, 0.85, 1.15) ||
    !within(offsetY, -8, 8)
  ) {
    throw Error('Ungültige Einstellungen für das Mundmodell.');
  }
  const model = metadata(value.model);
  const { rgba } = value.model;
  if (!(rgba instanceof Uint8Array) || rgba.length !== model.anchors.length * pixels * 4) {
    throw Error('Ungültige Bildgröße im Mundmodell.');
  }
  // Snapshot only the visible bytes, never the rest of a potentially private buffer.
  const copy = new Uint8Array(rgba);
  for (let i = 3; i < copy.length; i += 4) {
    if (copy[i] !== 255) throw Error('Ungültige Transparenz im Mundmodell.');
  }
  return { model: { ...model, rgba: copy }, tuning: { blend, opening, teeth, width, offsetY } };
}

const database = 'betaclaw-master-mouth';
const store = 'models';

function storageKey(scope?: string, sha256?: string) {
  if (scope === undefined && sha256 === undefined) return 'active';
  if (!scope?.trim() || !sha256 || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  return JSON.stringify([scope, sha256]);
}

function openDatabase(create: boolean): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(database, 1);
    let blocked = false;
    request.onblocked = () => {
      blocked = true;
      reject();
    };
    request.onerror = () => reject();
    request.onupgradeneeded = () => {
      if (!create || blocked) {
        request.transaction?.abort();
        resolve(null);
        return;
      }
      request.result.createObjectStore(store);
    };
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
}

// Undefined reads, null removes. Only an explicit activation may create the store.
async function access(key: string, change?: MouthSetup | null): Promise<unknown> {
  const db = await openDatabase(change != null);
  if (!db) return null;
  try {
    return await new Promise<unknown>((resolve, reject) => {
      const tx = db.transaction(store, change === undefined ? 'readonly' : 'readwrite');
      const models = tx.objectStore(store);
      tx.onabort = () => reject();
      if (change === undefined) {
        const read = models.get(key);
        tx.oncomplete = () => resolve(read.result);
      } else {
        if (change === null) models.delete(key);
        else models.put(change, key);
        tx.oncomplete = () => resolve(null);
      }
    });
  } finally {
    db.close();
  }
}

const listeners = new Set<() => void>();
let channel: BroadcastChannel | null = null;
let writes: Promise<unknown> = Promise.resolve();

function refresh() {
  for (const listener of listeners) listener();
}

function connect() {
  try {
    const connection = new BroadcastChannel(database);
    connection.onmessage = refresh;
    return connection;
  } catch {
    return null;
  }
}

export async function saveMouth(
  setup: MouthSetup | null,
  scope?: string,
  sha256?: string,
): Promise<void> {
  const key = storageKey(scope, sha256);
  if (!key) throw Error('Wähle zuerst eine Persona und ein Porträt aus.');
  const snapshot = setup === null ? null : checkedSetup(setup);
  if (sha256 && snapshot && snapshot.model.reference !== sha256) {
    throw Error('Das Mundmodell passt nicht zum gewählten Porträt.');
  }
  const write = writes.then(() => access(key, snapshot));
  writes = write.catch(() => null);
  try {
    await write;
  } catch {
    throw Error('Der lokale Browserspeicher für das Mundmodell ist nicht verfügbar.');
  }
  refresh();
  // A tab can save without having a mounted Master of its own.
  const sender = channel ?? connect();
  try {
    sender?.postMessage('changed');
  } catch {
    // Cross-tab notifications are optional. The transaction has already committed.
  } finally {
    if (!channel) sender?.close();
  }
}

export function watchMouth(
  callback: (setup: MouthSetup | null) => void,
  scope?: string,
  sha256?: string,
): () => void {
  const key = storageKey(scope, sha256);
  if (!key) {
    callback(null);
    return () => {};
  }
  let generation = 0;
  const read = async () => {
    const current = ++generation;
    let setup: MouthSetup | null = null;
    try {
      const stored = await access(key);
      if (stored != null) setup = checkedSetup(stored);
      if (sha256 && setup?.model.reference !== sha256) setup = null;
    } catch {
      // Unavailable storage or invalid data leaves the default mouth active.
    }
    if (current === generation) callback(setup);
  };

  if (!listeners.size) channel = connect();
  listeners.add(read);
  void read();
  return () => {
    generation++;
    listeners.delete(read);
    if (!listeners.size) {
      channel?.close();
      channel = null;
    }
  };
}
