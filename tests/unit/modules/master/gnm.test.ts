import { describe, expect, it, vi } from 'vitest';
import { expressionCode, images, rest, speechPacket, speak } from '@/modules/master/avatar/gnm';
import { extractCompleteSentences, splitForSpeech } from '@/modules/master/voice/sentenceQueue';

describe('Nicole · GNM', () => {
  it('passes only the selected PCM16 data and bounds the last viseme to the final sample', () => {
    const pcm = new Int16Array([5, -2, 7, 9, 5]).subarray(1, 4);
    const data = speechPacket(pcm, [{ sample: 1, length: 3, id: 21 }], 95);
    const view = new DataView(data.buffer);
    expect(data[0]).toBe(95);
    expect(data[1]).toBe(0);
    expect([2, 6, 10, 14].map((at) => view.getUint32(at, true))).toEqual([3, 1, 2, 21]);
    expect([18, 20, 22].map((at) => view.getInt16(at, true))).toEqual([-2, 7, 9]);
    expect(speechPacket(pcm, [], 0).length).toBe(12);
    expect(speechPacket(pcm, [], 0, 69)[1]).toBe(69);
    expect(() => speechPacket(pcm, [], 0, 70)).toThrow('Ungültige Sprachdaten');
    expect(() => speechPacket(pcm, [], 96)).toThrow('Ungültige Sprachdaten');
    expect(() => speechPacket(pcm, [{ sample: 4, length: 0, id: 0 }], 0)).toThrow(
      'Ungültige Lautzeit',
    );
    expect(() => speechPacket(pcm, [{ sample: 0, length: 1, id: 22 }], 0)).toThrow(
      'Ungültige Lautzeit',
    );
  });
  it('sends a bounded expression for a welcome, rich emotions, or a manual override', () => {
    expect(expressionCode('auto', 'Hi ich bin Nicole.')).toBe(1);
    expect(expressionCode('auto', 'Das ist ein Fehler.')).toBe(0);
    expect(expressionCode('auto', 'Super, aber leider zu spät.')).toBe(0);
    expect(expressionCode('auto', 'Wow, das ist ja unglaublich!')).toBe(3);
    expect(expressionCode('auto', 'Tut mir leid, das war sicher nervig.')).toBe(4);
    expect(expressionCode('auto', 'Na klar, das machen wir sofort!')).toBe(5);
    expect(expressionCode('auto', 'Gute Frage, lass mich kurz überlegen.')).toBe(6);
    expect(expressionCode('auto', 'Welche Option passt dir am besten?')).toBe(6);
    expect(expressionCode('neutral', 'Prima!')).toBe(0);
    expect(expressionCode('smile', '')).toBe(2);
    expect(expressionCode('amazed', '')).toBe(3);
    expect(expressionCode('empathetic', '')).toBe(4);
    expect(expressionCode('playful', '')).toBe(5);
    expect(expressionCode('thoughtful', '')).toBe(6);
  });
  it('splits streamed German sentences without breaking abbreviations or code fences', () => {
    const first = extractCompleteSentences('Hallo! Ich prüfe z. B. den Status. Und dann', 0);
    expect(first.sentences).toEqual(['Hallo! Ich prüfe z. B. den Status.']);
    const second = extractCompleteSentences(
      'Hallo! Ich prüfe z. B. den Status. Und dann **starten** wir sofort! Noch',
      first.nextOffset,
    );
    expect(second.sentences).toEqual(['Und dann starten wir sofort!']);
    const chunks = splitForSpeech(
      'Erster kurzer Satz zur schnellen Antwort. Zweiter Satz mit weiteren Details zum Vorgang und allen Schritten. Dritter Satz als Abschluss des gesamten Ablaufs.',
    );
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0]).toBe('Erster kurzer Satz zur schnellen Antwort.');
  });
  it('rejects short frames and extra bytes before decoding', () => {
    const data = Uint8Array.of(2, 0, 0, 0, 4, 5);
    expect(images(data.buffer, 1)[0].size).toBe(2);
    expect(() => images(data.buffer, 2)).toThrow('Unvollständige Bildfolge');
    expect(() => images(data.slice(0, 5).buffer, 1)).toThrow('Ungültiges Bild');
    expect(() => images(data.buffer, 0)).toThrow('Ungültige Bildfolge');
  });
  it('prefetches the listening loop during the transition and stops when the state changes', async () => {
    const controller = new AbortController();
    const packets: number[][] = [];
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    vi.stubGlobal('fetch', async (_url: string, { body }: { body: Uint8Array }) => {
      packets.push([new DataView(body.buffer).getUint32(16, true), ...body.slice(20)]);
      return new Response(new Uint8Array(Array.from({ length: 6 }, () => [1, 0, 0, 0, 1]).flat()), {
        headers: { 'content-type': 'application/octet-stream' },
      });
    });
    vi.stubGlobal('createImageBitmap', async () => ({ width: 720, height: 1280, close() {} }));
    const ctx = { drawImage: () => controller.abort() } as unknown as CanvasRenderingContext2D;
    try {
      await rest(
        ctx,
        [],
        controller.signal,
        () => {
          throw Error('transition is not a resting pose');
        },
        { state: 1, index: 33 },
        2,
      );
      expect(packets).toEqual([[0, 33, 7], [6]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('continues a same-state restart after the shown frame, from the cache and then the server', async () => {
    const controller = new AbortController();
    const packets: number[][] = [];
    const shown: number[] = [];
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    vi.stubGlobal('fetch', async (_url: string, { body }: { body: Uint8Array }) => {
      packets.push([new DataView(body.buffer).getUint32(16, true), ...body.slice(20)]);
      return new Response(new Uint8Array(Array.from({ length: 6 }, () => [1, 0, 0, 0, 1]).flat()), {
        headers: { 'content-type': 'application/octet-stream' },
      });
    });
    vi.stubGlobal('createImageBitmap', async () => ({ width: 720, height: 1280, close() {} }));
    const ctx = { drawImage: () => {} } as unknown as CanvasRenderingContext2D;
    // Frames 0..31 are cached and frame 29 was the last one shown.
    const cache = Array.from({ length: 32 }, () => new Blob());
    try {
      await rest(
        ctx,
        cache,
        controller.signal,
        (index) => {
          shown.push(index);
          if (shown.length === 12) controller.abort();
        },
        { state: 0, index: 29 },
        0,
      );
      expect(shown).toEqual([30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41]);
      // The first server turn starts at frame 32 (pose and yaw); later batches only advance its cursor.
      expect(packets[0]).toEqual([0, 32, 0]);
      expect(packets.slice(1).every((packet) => packet.length === 1)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('replays a full loop from the shown frame without asking the server', async () => {
    const controller = new AbortController();
    const shown: number[] = [];
    const ask = vi.fn<(url: string, options: RequestInit) => Promise<Response>>();
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    vi.stubGlobal('fetch', ask);
    vi.stubGlobal('createImageBitmap', async () => ({ width: 720, height: 1280, close() {} }));
    const ctx = { drawImage: () => {} } as unknown as CanvasRenderingContext2D;
    const cache = Array.from({ length: 96 }, () => new Blob());
    try {
      await rest(
        ctx,
        cache,
        controller.signal,
        (index) => {
          shown.push(index);
          if (shown.length === 70) controller.abort();
        },
        { state: 0, index: 95 },
        0,
      );
      expect(shown.slice(0, 3)).toEqual([0, 1, 2]);
      expect(shown.at(-1)).toBe(69);
      expect(ask).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('releases pending images and stops the only audio source on interruption', async () => {
    const signal = new AbortController();
    const close = vi.fn<() => void>();
    const stop = vi.fn<() => void>();
    const start = vi.fn<(time: number) => void>();
    const pcm = new Int16Array(6800);
    pcm[6799] = -16384;
    const channel = new Float32Array(pcm.length);
    const audio = {
      currentTime: 1,
      createBuffer: () => ({ getChannelData: () => channel }),
      createBufferSource: () => ({ connect() {}, disconnect() {}, stop, start }),
    } as unknown as AudioContext;
    const ask = vi.fn<(url: string, options: RequestInit) => Promise<Response>>(
      async (_url, options) => {
        const data = options.body as Uint8Array;
        const offset = new DataView(data.buffer).getUint32(16, true);
        return new Response(
          new Uint8Array(
            Array.from({ length: offset === 18 ? 3 : 6 }, () => [1, 0, 0, 0, 1]).flat(),
          ),
          { headers: { 'content-type': 'application/octet-stream' } },
        );
      },
    );
    vi.stubGlobal('performance', { now: () => 1 });
    let decoded = 0;
    vi.stubGlobal('fetch', ask);
    vi.stubGlobal('createImageBitmap', async () => {
      if (++decoded === 1) expect(ask).toHaveBeenCalledTimes(2);
      if (decoded === 21) signal.abort();
      return { width: 720, height: 1280, close };
    });
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    try {
      await expect(
        speak({} as CanvasRenderingContext2D, pcm, [], audio, signal.signal, 0, () => {}),
      ).rejects.toThrow('Bildfolge unterbrochen');
      expect(ask).toHaveBeenCalledTimes(4);
      expect(channel[6799]).toBe(-0.5);
      expect(start).toHaveBeenCalledTimes(1);
      expect(start.mock.calls[0][0]).toBeCloseTo(1 + 12 / 24);
      expect(stop).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledTimes(21);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
