import { afterEach, expect, it, vi } from 'vitest';
import {
  defaultTuning,
  saveMouth,
  watchMouth,
  type MouthSetup,
} from '@/modules/master/avatar/mouthModel';

const first = 'a'.repeat(64);
const second = 'b'.repeat(64);

function setup(reference: string, blend = 1): MouthSetup {
  return {
    model: {
      reference,
      subject: 'test',
      frames: 1,
      photos: 1,
      anchors: [[0, 0, 0, 0, 1]],
      scale: Array<number>(5).fill(0.1),
      rgba: new Uint8Array(96 * 64 * 4).fill(255),
    },
    tuning: { ...defaultTuning, blend },
  };
}

function database() {
  const rows = new Map<string, MouthSetup>();
  const db = {
    close() {},
    transaction() {
      const tx = {
        oncomplete: () => {},
        objectStore: () => ({
          get: (key: string) => ({ result: rows.get(key) }),
          put: (value: MouthSetup, key: string) => rows.set(key, value),
          delete: (key: string) => rows.delete(key),
        }),
      };
      queueMicrotask(() => tx.oncomplete());
      return tx;
    },
  };
  vi.stubGlobal('BroadcastChannel', null);
  vi.stubGlobal('indexedDB', {
    open() {
      const request = { result: db, onsuccess: () => {} };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  });
  return rows;
}

function read(scope?: string, hash?: string) {
  return new Promise<number | null>((resolve) => {
    const stop = watchMouth(
      (value) => {
        resolve(value?.tuning.blend ?? null);
        queueMicrotask(() => stop());
      },
      scope,
      hash,
    );
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it('trennt Aktivierung und Löschen nach Persona, Porträt und altem globalen Eintrag', async () => {
  database();
  await saveMouth(setup(first));
  expect(await read('anna', first)).toBeNull();
  await saveMouth(setup(first, 0.1), 'anna', first);
  await saveMouth(setup(second, 0.2), 'anna', second);
  await saveMouth(setup(first, 0.3), 'ben', first);
  expect(await read('anna', first)).toBe(0.1);
  await saveMouth(null, 'anna', first);
  expect(await read('anna', first)).toBeNull();
  expect(await read('anna', second)).toBe(0.2);
  expect(await read('ben', first)).toBe(0.3);
  expect(await read()).toBe(1);
});

it('verwirft fremde Referenzen beim Speichern und beim Lesen manipulierter Einträge', async () => {
  const rows = database();
  await expect(saveMouth(setup(first), '', first)).rejects.toThrow('Persona');
  expect(await read('anna')).toBeNull();
  await expect(saveMouth(setup(first), 'anna')).rejects.toThrow('Porträt');
  await expect(saveMouth(setup(second), 'anna', first)).rejects.toThrow('Porträt');
  expect(rows.size).toBe(0);
  await saveMouth(setup(first), 'anna', first);
  for (const value of rows.values()) value.model.reference = second;
  expect(await read('anna', first)).toBeNull();
});
