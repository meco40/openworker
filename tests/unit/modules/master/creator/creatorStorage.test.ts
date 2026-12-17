import { afterEach, expect, it, vi } from 'vitest';
import { readCreatorData, writeCreatorData } from '@/modules/creator/creatorStorage';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('öffnet ohne Persona keine Datenbank', async () => {
  const open = vi.fn<() => void>();
  vi.stubGlobal('indexedDB', { open });
  expect(await readCreatorData('', 'name')).toBeUndefined();
  await expect(writeCreatorData(' ', 'name', 1)).rejects.toThrow('Persona');
  expect(open).not.toHaveBeenCalled();
});

it('trennt Dateien und Metadaten atomar nach Persona und Entwurf', async () => {
  // Node has no IndexedDB. Stage writes until the transaction completes.
  let rows = new Map<string, unknown>();
  const putFile = vi.fn<(key: string[]) => void>();
  vi.stubGlobal('IDBKeyRange', { bound: (lower: string[]) => ({ lower }) });
  function transaction() {
    const staged = new Map(rows);
    const keys = ({ lower }: { lower: string[] }) =>
      [...staged.keys()]
        .filter((key) => key.startsWith(JSON.stringify(lower).slice(0, -1)))
        .sort((a, b) => a.length - b.length);
    let aborted = false;
    const tx = {
      abort: () => {
        aborted = true;
      },
      onabort: () => {},
      oncomplete: () => {},
      objectStore: () => ({
        getAllKeys: (range: { lower: string[] }) =>
          request(keys(range).map((key) => JSON.parse(key))),
        getAll: (range: { lower: string[] }) => request(keys(range).map((key) => staged.get(key))),
        put(data: unknown, key: string[]) {
          if (key.length === 3) putFile(key);
          // Node's structuredClone converts File into Blob. Preserve file records as-is.
          staged.set(JSON.stringify(key), key.length === 3 ? data : structuredClone(data));
        },
        delete(key: string[] | { lower: string[] }) {
          if (Array.isArray(key)) staged.delete(JSON.stringify(key));
          else for (const row of keys(key)) staged.delete(row);
          return request();
        },
      }),
    };
    function request(result?: unknown) {
      const req = { result, onsuccess: () => {} };
      queueMicrotask(() => {
        req.onsuccess();
        if (aborted) tx.onabort();
        else {
          rows = staged;
          tx.oncomplete();
        }
      });
      return req;
    }
    return tx;
  }
  vi.stubGlobal('indexedDB', {
    open() {
      const req = { result: { transaction, close: () => {} }, onsuccess: () => {} };
      queueMicrotask(() => req.onsuccess());
      return req;
    },
  });

  const file = new File(['video'], 'clip.mp4');
  const data = {
    file,
    frames: Array.from({ length: 720 }, (_, id) => ({ time: id / 24 })),
    clips: [{ file }],
    samples: new Float32Array([1.25]),
    selected: new Set([file, 3]),
  };
  await writeCreatorData('a', 'b:c', data);
  await writeCreatorData('a:b', 'c', 42);
  const read = () => readCreatorData<typeof data>('a', 'b:c');
  const restored = await read();
  expect(restored?.file.name).toBe('clip.mp4');
  expect(restored?.clips[0].file).toBe(restored?.file);
  expect(restored?.selected.has(file)).toBe(true);
  expect(restored?.samples).toEqual(data.samples);
  await writeCreatorData('a', 'b:c', { ...restored, role: 'train' });
  expect(putFile).toHaveBeenCalledTimes(2);
  expect((await read())?.frames).toEqual(data.frames);
  const rescanned = data.frames.map((row) => ({ time: row.time + 0.1 }));
  await writeCreatorData('a', 'b:c', { ...restored, role: 'train', frames: rescanned });
  expect(putFile).toHaveBeenCalledTimes(3);
  expect((await read())?.frames).toEqual(rescanned);
  expect(rows.size).toBe(4);
  await expect(writeCreatorData('a', 'b:c', { bad: () => {} })).rejects.toMatchObject({
    name: 'DataCloneError',
  });
  expect(await read()).toMatchObject({ role: 'train', file });
  const removed = undefined;
  await writeCreatorData('a', 'b:c', removed);
  expect(rows.size).toBe(1);
  expect(await read()).toBeUndefined();
  expect(await readCreatorData('a:b', 'c')).toBe(42);
});
