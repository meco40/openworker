const storeName = 'drafts';
// Immutable scans and uploaded files are shared across draft snapshots.
// Changing a slider must not clone up to 720 frames again on every input.
type Payload = Blob | unknown[];
const payloadIds = new WeakMap<Payload, string>();

function openDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    if (!globalThis.indexedDB) throw Error('Lokaler Browserspeicher ist nicht verfügbar.');
    const request = indexedDB.open('betaclaw-creator', 1);
    let blocked = false;
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      blocked = true;
      reject(Error('Ein anderer Tab blockiert den Creator-Speicher.'));
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      if (blocked) db.close();
      else resolve(db);
    };
  });
}

// The same marker occurs in the value and as a Map key. Structured clone
// preserves that identity, so user data cannot collide with a reserved field.
type Snapshot = { value: unknown; references: Map<object, string> };
type Media = { id: string; file: Payload };

function mapFiles(value: unknown, replace: (entry: object) => object | undefined) {
  const seen = new Map<object, object>();
  function visit(entry: unknown): unknown {
    if (!entry || typeof entry !== 'object') return entry;
    if (seen.has(entry)) return seen.get(entry);
    const replacement = replace(entry);
    if (replacement) {
      seen.set(entry, replacement);
      return replacement;
    }
    if (entry instanceof Set) {
      const copy = new Set();
      seen.set(entry, copy);
      for (const item of entry) copy.add(visit(item));
      return copy;
    }
    if (entry instanceof Map) {
      const copy = new Map();
      seen.set(entry, copy);
      for (const [key, item] of entry) copy.set(visit(key), visit(item));
      return copy;
    }
    // Long arrays are leaves (landmarks or frames, never file lists).
    if (
      Array.isArray(entry)
        ? entry.length > 256
        : Object.prototype.toString.call(entry) !== '[object Object]'
    )
      return entry;
    const copy = Array.isArray(entry)
      ? Object.assign([], { length: entry.length })
      : Object.create(null);
    seen.set(entry, copy);
    for (const [key, item] of Object.entries(entry)) copy[key] = visit(item);
    return copy;
  }
  return visit(value);
}

async function transaction<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
  update?: (store: IDBObjectStore, result: T) => void,
): Promise<T> {
  const db = await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const request = run(store);
      let failure: unknown;
      request.onsuccess = () => {
        try {
          update?.(store, request.result);
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(failure ?? tx.error ?? Error('Speichervorgang abgebrochen.'));
    });
  } finally {
    db.close();
  }
}

export async function readCreatorData<T>(scope: string, name: string): Promise<T | undefined> {
  if (!scope.trim()) return undefined;
  const range = IDBKeyRange.bound([scope, name], [scope, name, []]);
  const [snapshot, ...media] = (await transaction('readonly', (store) => store.getAll(range))) as [
    Snapshot?,
    ...Media[],
  ];
  if (!snapshot) return undefined;
  if (!snapshot.references.size) return snapshot.value as T;
  const files = new Map(media.map(({ id, file }) => [id, file]));
  return mapFiles(snapshot.value, (entry) => {
    const id = snapshot.references.get(entry);
    if (!id) return;
    const file = files.get(id);
    if (!file) throw Error('Eine Datei des Entwurfs fehlt.');
    payloadIds.set(file, id);
    return file;
  }) as T;
}

export async function writeCreatorData<T>(scope: string, name: string, value?: T): Promise<void> {
  if (!scope.trim()) throw Error('Keine Persona ausgewählt.');
  const key = [scope, name];
  const range = IDBKeyRange.bound(key, [...key, []]);
  if (value === undefined) {
    await transaction('readwrite', (store) => store.delete(range));
    return;
  }
  const files = new Map<string, Payload>();
  const references = new Map<object, string>();
  const data = mapFiles(value, (entry) => {
    if (!(entry instanceof Blob) && !(Array.isArray(entry) && entry.length > 256)) return;
    const id = payloadIds.get(entry) ?? crypto.randomUUID();
    payloadIds.set(entry, id);
    files.set(id, entry);
    const marker = {};
    references.set(marker, id);
    return marker;
  });
  // Compare keys inside the write transaction, including after edits in another tab.
  await transaction(
    'readwrite',
    (store) => store.getAllKeys(range),
    (store, keys) => {
      for (const previous of keys as string[][]) {
        const id = previous[2];
        if (id && !files.delete(id)) store.delete(previous);
      }
      for (const [id, file] of files) store.put({ id, file }, [...key, id]);
      store.put({ value: data, references }, key);
    },
  );
}
