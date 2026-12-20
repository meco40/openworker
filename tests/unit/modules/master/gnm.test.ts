import { describe, expect, it, vi } from 'vitest';
import { expressionCode, images, rest, speechPacket, speak } from '@/modules/master/avatar/gnm';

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
    expect(speechPacket(pcm, [], 0, 8)[1]).toBe(8);
    expect(() => speechPacket(pcm, [], 0, 9)).toThrow('Ungültige Sprachdaten');
    expect(() => speechPacket(pcm, [], 96)).toThrow('Ungültige Sprachdaten');
    expect(() => speechPacket(pcm, [{ sample: 4, length: 0, id: 0 }], 0)).toThrow(
      'Ungültige Lautzeit',
    );
    expect(() => speechPacket(pcm, [{ sample: 0, length: 1, id: 22 }], 0)).toThrow(
      'Ungültige Lautzeit',
    );
  });
  it('sends a bounded expression for a welcome or a manual override', () => {
    expect(expressionCode('auto', 'Hi ich bin Nicole.')).toBe(1);
    expect(expressionCode('auto', 'Das ist ein Fehler.')).toBe(0);
    expect(expressionCode('auto', 'Super, aber leider zu spät.')).toBe(0);
    expect(expressionCode('neutral', 'Prima!')).toBe(0);
    expect(expressionCode('smile', '')).toBe(2);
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
