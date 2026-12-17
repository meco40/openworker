import { AVATAR_MODEL_URL } from '../components/master-face-three/constants';
import { inspectAvatarFile, type AvatarInspection } from './validateAvatar';

export interface AvatarCalibration {
  height: number;
  width: number;
  depth: number;
  eyeHeight: number;
  cameraDistance: number;
  neutralPose: Record<string, [number, number, number, number]>;
  channelMap: Record<string, string>;
}

export interface AvatarModel {
  name: string;
  source: string;
  license: string;
  hash: string;
  blob: Blob;
  inspection: AvatarInspection;
  calibration: AvatarCalibration;
}

export interface AvatarSettings {
  intensity: number;
  reducedMotion: boolean;
}

export interface AvatarProfile extends AvatarSettings {
  url: string;
}

export interface AvatarSnapshot extends AvatarProfile {
  model: AvatarModel | null;
  ready: boolean;
  error: string | null;
}

interface StoredProfile extends AvatarSettings {
  model: AvatarModel | null;
}

interface ProfileEntry {
  snapshot: AvatarSnapshot;
  listeners: Set<() => void>;
  generation: number;
  objectUrl: string | null;
}

const DATABASE = 'betaclaw-master-avatar';
const STORE = 'profiles';
const CHANNEL = 'betaclaw-master-avatar-v1';

export const DEFAULT_AVATAR_PROFILE: AvatarSnapshot = {
  url: AVATAR_MODEL_URL,
  intensity: 1,
  reducedMotion: false,
  model: null,
  ready: false,
  error: null,
};

const profiles = new Map<string, ProfileEntry>();
let broadcast: BroadcastChannel | null = null;
let subscriberCount = 0;

function profileKey(personaId: string) {
  if (!personaId.trim() || personaId.length > 256) {
    throw new Error('Keine gültige Master-Persona ausgewählt.');
  }
  return personaId;
}

function settings(value: AvatarSettings): AvatarSettings {
  if (
    !Number.isFinite(value.intensity) ||
    value.intensity < 0 ||
    value.intensity > 1 ||
    typeof value.reducedMotion !== 'boolean'
  ) {
    throw new Error('Ungültige Bewegungseinstellungen.');
  }

  return { intensity: value.intensity, reducedMotion: value.reducedMotion };
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) {
      reject(new Error('Lokaler Browserspeicher ist nicht verfügbar.'));
      return;
    }

    const request = indexedDB.open(DATABASE, 1);
    let blocked = false;

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };

    request.onerror = () => reject(new Error('Der lokale Avatarspeicher ist nicht verfügbar.'));
    request.onblocked = () => {
      blocked = true;
      reject(new Error('Ein anderer Tab blockiert den Avatarspeicher.'));
    };

    request.onsuccess = () => {
      const db = request.result;
      if (blocked) {
        db.close();
        return;
      }
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

async function transaction(
  personaId: string,
  update?: (previous: StoredProfile | undefined) => StoredProfile | null,
): Promise<StoredProfile | undefined> {
  const key = profileKey(personaId);
  const db = await openDatabase();

  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, update ? 'readwrite' : 'readonly');
      const store = tx.objectStore(STORE);
      const request = store.get(key);
      let result: StoredProfile | undefined;
      let failure: unknown;

      request.onsuccess = () => {
        result = request.result as StoredProfile | undefined;
        if (!update) return;

        try {
          const next = update(result);
          if (next === null) {
            store.delete(key);
            result = undefined;
          } else {
            store.put(next, key);
            result = next;
          }
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };

      tx.oncomplete = () => resolve(result);
      tx.onabort = () => {
        reject(
          failure ??
            new Error(
              tx.error?.name === 'QuotaExceededError'
                ? 'Nicht genügend lokaler Speicherplatz für diesen Avatar.'
                : 'Das Avatarprofil konnte nicht gespeichert oder gelesen werden.',
            ),
        );
      };
    });
  } finally {
    db.close();
  }
}

function emit(entry: ProfileEntry) {
  for (const listener of entry.listeners) listener();
}

function replaceSnapshot(entry: ProfileEntry, stored?: StoredProfile, error: string | null = null) {
  const previous = entry.objectUrl;
  const model = stored?.model ?? null;
  const sameModel = Boolean(model && previous && entry.snapshot.model?.hash === model.hash);

  const objectUrl = model ? (sameModel ? previous : URL.createObjectURL(model.blob)) : null;

  entry.objectUrl = objectUrl;
  entry.snapshot = {
    ...DEFAULT_AVATAR_PROFILE,
    ...(stored ? settings(stored) : {}),
    model,
    url: objectUrl ?? AVATAR_MODEL_URL,
    ready: true,
    error,
  };

  emit(entry);
  if (previous && previous !== objectUrl) URL.revokeObjectURL(previous);
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Das lokale Avatarprofil ist nicht verfügbar.';
}

async function refresh(personaId: string) {
  const entry = profiles.get(personaId);
  if (!entry) return;

  const generation = ++entry.generation;
  const current = () => profiles.get(personaId) === entry && entry.generation === generation;

  if (entry.snapshot.error) {
    entry.snapshot = { ...entry.snapshot, error: null, ready: false };
    emit(entry);
  }

  try {
    const stored = await transaction(personaId);
    if (!current()) return;

    if (stored) {
      settings(stored);

      if (stored.model) {
        const model = stored.model;

        if (
          !(model.blob instanceof Blob) ||
          typeof model.name !== 'string' ||
          typeof model.source !== 'string' ||
          typeof model.license !== 'string' ||
          !model.name.trim() ||
          !model.source.trim() ||
          !model.license.trim() ||
          model.name.length > 160 ||
          model.source.length > 500 ||
          model.license.length > 200
        ) {
          throw new Error('Das gespeicherte Avatarprofil ist beschädigt.');
        }

        const verified = await inspectAvatarFile(model.blob);
        if (!current()) return;
        if (verified.hash !== model.hash) {
          throw new Error('Der Versionshash des gespeicherten Avatars stimmt nicht.');
        }

        stored.model = { ...model, ...verified };
      }
    }

    if (current()) replaceSnapshot(entry, stored);
  } catch (error) {
    if (current()) replaceSnapshot(entry, undefined, errorMessage(error));
  }
}

function refreshMounted() {
  for (const personaId of profiles.keys()) void refresh(personaId);
}

function connect() {
  if (++subscriberCount !== 1) return;

  try {
    if (typeof BroadcastChannel !== 'undefined') {
      broadcast = new BroadcastChannel(CHANNEL);
      broadcast.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (typeof data === 'string' && profiles.has(data)) void refresh(data);
      };
    }
  } catch {
    broadcast = null;
  }

  window.addEventListener('focus', refreshMounted);
}

function disconnect() {
  if (--subscriberCount !== 0) return;
  broadcast?.close();
  broadcast = null;
  window.removeEventListener('focus', refreshMounted);
}

function changed(personaId: string) {
  void refresh(personaId);
  try {
    broadcast?.postMessage(personaId);
  } catch {
    // Beim nächsten Fokus wird der gespeicherte Stand erneut gelesen.
  }
}

export function subscribeAvatar(personaId: string | undefined, listener: () => void) {
  if (!personaId?.trim()) return () => {};

  let entry = profiles.get(personaId);
  const initial = !entry;

  if (!entry) {
    entry = {
      snapshot: DEFAULT_AVATAR_PROFILE,
      listeners: new Set(),
      generation: 0,
      objectUrl: null,
    };
    profiles.set(personaId, entry);
  }

  entry.listeners.add(listener);
  connect();

  if (initial) void refresh(personaId);

  return () => {
    if (!entry.listeners.delete(listener)) return;
    disconnect();

    if (entry.listeners.size === 0) {
      entry.generation++;
      if (entry.objectUrl) URL.revokeObjectURL(entry.objectUrl);
      profiles.delete(personaId);
    }
  };
}

export function getAvatarSnapshot(personaId?: string): AvatarSnapshot {
  return personaId
    ? (profiles.get(personaId)?.snapshot ?? DEFAULT_AVATAR_PROFILE)
    : DEFAULT_AVATAR_PROFILE;
}

export async function activateAvatar(
  personaId: string,
  model: AvatarModel,
  preferences: AvatarSettings,
) {
  profileKey(personaId);
  const options = settings(preferences);
  const name = model.name.trim();
  const source = model.source.trim();
  const license = model.license.trim();

  if (
    !name ||
    name.length > 160 ||
    !source ||
    source.length > 500 ||
    !license ||
    license.length > 200
  ) {
    throw new Error('Bitte Name, Quelle und Lizenz vollständig angeben.');
  }

  const verified = await inspectAvatarFile(model.blob);
  if (verified.hash !== model.hash)
    throw new Error('Die Vorschau stimmt nicht mit der Datei überein.');

  await transaction(personaId, () => ({
    ...options,
    model: { ...model, ...verified, name, source, license },
  }));

  changed(personaId);
}

export async function saveAvatarSettings(personaId: string, preferences: AvatarSettings) {
  const options = settings(preferences);

  await transaction(personaId, (previous) => ({
    ...options,
    model: previous?.model ?? null,
  }));

  changed(personaId);
}

export async function resetAvatar(personaId: string) {
  await transaction(personaId, () => null);
  changed(personaId);
}

export function retryAvatarProfile(personaId: string) {
  return refresh(personaId);
}
