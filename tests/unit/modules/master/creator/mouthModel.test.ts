import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  defaultTuning,
  parseMouth,
  saveMouth,
  watchMouth,
  type MouthSetup,
} from '@/modules/master/avatar/mouthModel';

import { mouthSelection, mouthUniforms } from '@/modules/master/avatar/mouthRender';

const anchor = [-0.53, 0.53, 0, 0.1, 0.17];
const rgb = btoa('\x00\x80\xff'.repeat(96 * 64));

function file(overrides: object = {}) {
  return JSON.stringify({
    format: 'betaclaw.creator.mouth',
    version: 1,
    width: 96,
    height: 64,
    subject: '7_test-a',
    reference: 'ab01'.repeat(16),
    frames: 1,
    photos: 0,
    anchors: [anchor],
    scale: [0.001, 0.5, 0.2, 0.2, 0.2],
    rgb,
    ...overrides,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Mundmodell im Hybrid-Renderer', () => {
  it('retains the original portrait for sealed lips and disposes the atlas on reset', () => {
    const setup = { model: parseMouth(file()), tuning: defaultTuning };
    const layer = mouthUniforms();
    layer.update(setup, [0.32, 0, 0.7, 0], []);
    const atlas = layer.uniforms.learnedAtlas.value!;
    const dispose = vi.spyOn(atlas, 'dispose');
    expect(layer.uniforms.lipMix.value).toEqual([0, 1, 1]);
    layer.update(setup, [0, 0, 1, 0.6], [1, 1]);
    expect(layer.uniforms.lipMix.value[2]).toBe(0);
    expect(layer.uniforms.learnedAtlas.value).toBe(atlas);
    layer.update(null, [0.6, 0, 0, 0], []);
    expect(layer.uniforms.learnedAtlas.value).toBeNull();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
  it('scales gap and width independently and keeps the blend bounded', () => {
    const model = parseMouth(file());
    const select = (tuning = defaultTuning) =>
      mouthSelection({ model, tuning }, [0.48, 0, 0.6, 0.4], [0, 0.1]);
    const normal = select();
    const tuned = select({ ...defaultTuning, blend: 0.52, width: 1.13, opening: 0.8, offsetY: -3 });
    expect(tuned.shape[0]).toBeCloseTo(normal.shape[0] * 1.13);
    expect(tuned.shape[1]).toBeCloseTo(normal.shape[1] - 3);
    expect(tuned.shape[3]).toBeCloseTo(normal.shape[3] * 0.8);
    expect(tuned.mix[2]).toBe(0.52);
  });
});
describe('Import des Mundmodells', () => {
  it('wandelt alle Texturen verlustfrei in RGBA um, ohne Speicherzugriff', () => {
    const open = vi.fn<() => void>();
    vi.stubGlobal('indexedDB', { open });
    const model = parseMouth(
      file({
        anchors: Array.from({ length: 32 }, () => [0, 0, 0, 0, 1.41]),
        rgb: rgb.repeat(31) + '////'.repeat(96 * 64),
        frames: 600,
        photos: 8,
        subject: 'a'.repeat(48),
      }),
    );
    expect(model.rgba.length).toBe(32 * 96 * 64 * 4);
    expect(Array.from(model.rgba.subarray(0, 4))).toEqual([0, 128, 255, 255]);
    expect(Array.from(model.rgba.subarray(-4))).toEqual([255, 255, 255, 255]);
    expect(open).not.toHaveBeenCalled();
  });

  it.each([
    { format: 'anderes' },
    { version: '1' },
    { width: 95 },
    { height: 65 },
    { extra: 1 },
    { subject: '_test' },
    { subject: 'Test' },
    { subject: 'a'.repeat(49) },
    { reference: 'F'.repeat(64) },
    { reference: '0'.repeat(63) },
    { frames: 0 },
    { frames: 601 },
    { frames: 1.1 },
    { photos: -1 },
    { photos: 9 },
    { photos: 1.1 },
    { anchors: [] },
    { anchors: Array(33).fill(anchor) },
    { anchors: [[0, 0, 0, 0]] },
    { anchors: [[0, 0, 0, -0.54, 1]] },
    { anchors: [[0, 0, 0, 0, 0.16]] },
    { scale: [0, 0.2, 0.2, 0.2, 0.2] },
    { scale: [0.1, 0.1, 0.1, '0.1', 0.1] },
    { rgb: rgb.slice(4) },
    { rgb: ' ' + rgb.slice(1) },
    { anchors: [anchor, anchor] },
  ])('verwirft ungültige Daten im Fall %#', (invalid) => {
    expect(() => parseMouth(file(invalid))).toThrow(/Ungültig|Unbekannt/);
  });

  it('begrenzt UTF-8-Bytes und gibt keine Inhalte bei JSON-Fehlern aus', () => {
    expect(() => parseMouth('privater Text')).toThrow('Das Mundmodell enthält ungültiges JSON.');
    expect(() => parseMouth(file().padEnd(850_000))).not.toThrow();
    expect(() => parseMouth('ä'.repeat(425_001))).toThrow('Bytes');
  });
});

describe('Lokales Mundmodell für Master', () => {
  it('validiert Einstellungen und Modell vor dem Öffnen der Datenbank', async () => {
    const open = vi.fn<() => void>();
    vi.stubGlobal('indexedDB', { open });
    const model = parseMouth(file());
    for (const invalid of [
      { blend: 1.1 },
      { opening: 0.59 },
      { teeth: NaN },
      { width: 1.16 },
      { offsetY: -9 },
    ]) {
      await expect(saveMouth({ model, tuning: { ...defaultTuning, ...invalid } })).rejects.toThrow(
        'Einstellungen',
      );
    }
    model.rgba[3] = 0;
    await expect(saveMouth({ model, tuning: defaultTuning })).rejects.toThrow('Transparenz');
    expect(open).not.toHaveBeenCalled();
  });

  it('liefert ohne IndexedDB null und meldet fehlgeschlagene Speicherung', async () => {
    vi.stubGlobal('indexedDB', null);
    vi.stubGlobal('BroadcastChannel', null);
    const callback = vi.fn<() => void>();
    const stop = watchMouth(callback);
    try {
      await expect(saveMouth({ model: parseMouth(file()), tuning: defaultTuning })).rejects.toThrow(
        'Browserspeicher',
      );
      expect(callback).toHaveBeenCalledExactlyOnceWith(null);
    } finally {
      stop();
    }
  });

  it('legt beim Abonnieren und bei einer Nachricht aus einem anderen Tab keinen Store an', async () => {
    const abort = vi.fn<() => void>();
    const close = vi.fn<() => void>();
    let notify!: () => void;
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        set onmessage(listener: () => void) {
          notify = listener;
        }
        close = close;
      },
    );
    vi.stubGlobal('indexedDB', {
      open() {
        const request = { transaction: { abort }, onupgradeneeded: () => {} };
        queueMicrotask(() => request.onupgradeneeded());
        return request;
      },
    });
    const callback = vi.fn<(setup: MouthSetup | null) => void>();
    const stop = watchMouth(callback);
    try {
      await vi.waitFor(() => expect(callback).toHaveBeenCalledExactlyOnceWith(null));
      notify();
      await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(2));
      expect(abort).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
    expect(close).toHaveBeenCalledOnce();
  });

  it('meldet nur bestätigte Änderungen und ignoriert überholte oder abbestellte Lesevorgänge', async () => {
    const postMessage = vi.fn<(message: unknown) => void>();
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        postMessage = postMessage;
        close() {}
      },
    );
    const reads: (() => void)[] = [];
    let stored: MouthSetup | undefined;
    let abort = false;
    const db = {
      close: vi.fn<() => void>(),
      transaction() {
        let pending = stored;
        const tx = {
          oncomplete: () => {},
          onabort: () => {},
          objectStore: () => ({
            get: () => {
              reads.push(() => tx.oncomplete());
              return { result: stored };
            },
            put: (setup: MouthSetup) => {
              pending = setup;
            },
            delete: () => {
              pending = undefined;
            },
          }),
        };
        queueMicrotask(() => {
          if (pending === stored) return;
          if (abort) return tx.onabort();
          stored = pending;
          tx.oncomplete();
        });
        return tx;
      },
    };
    vi.stubGlobal('indexedDB', {
      open() {
        const request = { result: db, onsuccess: () => {} };
        queueMicrotask(() => request.onsuccess());
        return request;
      },
    });

    const callback = vi.fn<(setup: MouthSetup | null) => void>();
    const stop = watchMouth(callback);
    try {
      const model = parseMouth(file());
      const save = saveMouth({ model, tuning: defaultTuning });
      model.rgba[0] = 5;
      await save;
      await vi.waitFor(() => expect(reads).toHaveLength(2));
      reads[1]();
      reads[0]();
      await vi.waitFor(() => expect(callback).toHaveBeenCalledOnce());
      expect(callback.mock.calls[0][0]?.model.rgba[0]).toBe(0);

      abort = true;
      await expect(saveMouth(null)).rejects.toThrow('Browserspeicher');
      expect(stored).toBeDefined();
      expect(postMessage).toHaveBeenCalledExactlyOnceWith('changed');
      expect(reads).toHaveLength(2);

      abort = false;
      await saveMouth(null);
      await vi.waitFor(() => expect(reads).toHaveLength(3));
      reads[2]();
      await vi.waitFor(() => expect(callback).toHaveBeenLastCalledWith(null));
      await saveMouth({ model, tuning: defaultTuning });
      await vi.waitFor(() => expect(reads).toHaveLength(4));
      stop();
      reads[3]();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(callback).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
  });
});
