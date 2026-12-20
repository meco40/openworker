import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodePcm16, MAX_INPUT_SAMPLES } from '@/modules/master/voice/pcm/capture';
import {
  createPcmOutput,
  decodePcm16,
  MAX_OUTPUT_BYTES,
  readPcmResponse,
  speechEnvelope,
  speechReference,
} from '@/modules/master/voice/pcm/output';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function installAudio() {
  const start = vi.fn<() => void>();
  const stop = vi.fn<() => void>();
  const close = vi.fn<() => Promise<void>>(async () => {});
  const now = Date.now();
  let ended: (() => void) | null = null;

  class AudioContextStub {
    state = 'running';
    destination = {};

    get currentTime() {
      return (Date.now() - now) / 1000;
    }

    resume = async () => {};
    close = close;

    createBuffer(_channels: number, length: number) {
      return { getChannelData: () => new Float32Array(length) };
    }

    createBufferSource() {
      return {
        buffer: null,
        connect: vi.fn<() => void>(),
        disconnect: vi.fn<() => void>(),
        start,
        stop,
        set onended(callback: (() => void) | null) {
          ended = callback;
        },
      };
    }
  }

  vi.stubGlobal('AudioContext', AudioContextStub);

  return { start, stop, close, ended: () => ended?.(), snapshot: () => ended };
}

const response = (headers: Record<string, string>) =>
  new Response(new Uint8Array([1, 0]), {
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Master-Turn-Id': 'turn-1',
      'X-Audio-Sample-Rate': '24000',
      ...headers,
    },
  });

describe('Master PCM', () => {
  it('übergibt GNM die Stimme einmal und verwirft den gestoppten Turn', async () => {
    const audio = installAudio();
    const output = createPcmOutput();
    const end = vi.fn<() => void>();
    const error = vi.fn<() => void>();
    const samples = new Int16Array([5, 6, 9]);
    let active: AbortSignal | undefined;
    const marks = [{ id: 21, sample: 0, length: 3 }];
    output.stream.drivePcm!(async (pcm, _context, signal, received, text) => {
      expect(text).toBe('Hallo, ich bin Nicole.');
      expect(received).toBe(marks);
      expect(pcm).toBe(samples);
      active = signal;
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
    });
    await output.prepare('live');
    output.play('live', samples, end, error, marks, 'Hallo, ich bin Nicole.');
    expect(active?.aborted).toBe(false);
    expect(audio.start).not.toHaveBeenCalled();
    output.cancel();
    await Promise.resolve();
    expect(active?.aborted).toBe(true);
    expect(end).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('meldet den Abschluss und Renderfehler getrennt', async () => {
    installAudio();
    const output = createPcmOutput();
    const end = vi.fn<() => void>();
    const error = vi.fn<() => void>();
    output.stream.drivePcm!(async () => {});
    await output.prepare('first');
    output.play('first', new Int16Array(10), end, error);
    await Promise.resolve();
    expect(end).toHaveBeenCalledTimes(1);
    output.stream.drivePcm!(async () => {
      throw Error('GPU');
    });
    await output.prepare('second');
    output.play('second', new Int16Array(10), end, error);
    await Promise.resolve();
    expect(end).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
  });
  it('kodiert begrenzte PCM16-Werte in Little Endian', () => {
    const bytes = encodePcm16(new Float32Array([-2, -1, 0, 1, 2]));

    expect(Array.from(bytes)).toEqual([0, 128, 0, 128, 0, 0, 255, 127, 255, 127]);
    expect(Array.from(decodePcm16(bytes))).toEqual([-32768, -32768, 0, 32767, 32767]);
    expect(MAX_INPUT_SAMPLES).toBe(480000);
  });

  it('berücksichtigt den Byte-Offset und lehnt ungültige Puffer ab', () => {
    const bytes = new Uint8Array([99, 1, 0, 255, 255, 99]);

    expect(Array.from(decodePcm16(bytes.subarray(1, 5)))).toEqual([1, -1]);
    expect(() => decodePcm16(new Uint8Array())).toThrow('Ungültige PCM-Daten.');
    expect(() => decodePcm16(new Uint8Array(3))).toThrow('Ungültige PCM-Daten.');
    expect(() => decodePcm16(new Uint8Array(MAX_OUTPUT_BYTES + 2))).toThrow('Ungültige PCM-Daten.');
  });

  it('verwirft fremde Turns, falsche Abtastraten und übergroße Antworten', async () => {
    await expect(readPcmResponse(response({}), 'turn-1')).resolves.toEqual(new Int16Array([1]));
    await expect(readPcmResponse(response({}), 'turn-2')).rejects.toThrow(
      'Ungültige Sprachantwort.',
    );
    await expect(
      readPcmResponse(response({ 'X-Audio-Sample-Rate': '16000' }), 'turn-1'),
    ).rejects.toThrow('Ungültige Sprachantwort.');
    await expect(
      readPcmResponse(response({ 'Content-Length': String(MAX_OUTPUT_BYTES + 2) }), 'turn-1'),
    ).rejects.toThrow('Ungültige Sprachantwort.');
  });

  it('öffnet den Mund kurz vor der Silbe und schließt ihn in der Pause', () => {
    const pcm = new Int16Array(24000);
    pcm.fill(3600, 12000, 14400);
    expect(speechEnvelope(pcm, 0.44)).toBe(0);
    expect(speechEnvelope(pcm, 0.49)).toBeGreaterThan(0.5);
    expect(speechEnvelope(pcm, 0.55)).toBe(1);
    expect(speechEnvelope(pcm, 0.64)).toBe(0);
    expect(speechEnvelope(pcm, 1.1)).toBe(0);
  });

  it('erhält leise und betonte Silben bei unterschiedlicher Stimmenlautstärke', () => {
    for (const gain of [1, 4]) {
      const pcm = new Int16Array(24000);
      pcm.fill(1200 * gain, 2400, 9600);
      pcm.fill(6000 * gain, 9600, 16800);
      pcm.fill(32000, 16800, 17280);
      const reference = speechReference(pcm);
      expect(reference).toBeCloseTo((6000 * gain) / 32768);
      expect(speechEnvelope(pcm, 0.2, reference)).toBeLessThan(0.5);
      expect(speechEnvelope(pcm, 0.6, reference)).toBeGreaterThan(0.95);
    }
  });

  it('bindet die Hybrid-Analyse an die einzige hörbare PCM-Quelle', async () => {
    vi.useFakeTimers();
    const audio = installAudio();
    const output = createPcmOutput();
    const observe = vi.fn<(value: unknown) => void>();
    const unsubscribe = output.stream.observePcm!(observe);
    await output.prepare('hybrid');
    const pcm = new Int16Array(24000);
    output.play('hybrid', pcm, vi.fn(), vi.fn());
    expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({ pcm, origin: 0.13 }));
    await vi.advanceTimersByTimeAsync(500);
    expect(audio.start).toHaveBeenCalledTimes(1);
    output.cancel();
    expect(observe).toHaveBeenLastCalledWith(null);
    expect(audio.stop).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('spielt ohne Avatar genau über Web Audio ab', async () => {
    vi.useFakeTimers();
    const audio = installAudio();
    const output = createPcmOutput();
    const end = vi.fn<() => void>();
    const fail = vi.fn<() => void>();

    await output.prepare('a');
    output.play('a', new Int16Array(2400), end, fail);

    await vi.advanceTimersByTimeAsync(250);

    expect(audio.start).toHaveBeenCalledTimes(1);
    expect(end).not.toHaveBeenCalled();
    audio.ended();
    expect(end).toHaveBeenCalledTimes(1);
    expect(fail).not.toHaveBeenCalled();
    expect(audio.close).toHaveBeenCalledTimes(1);
  });

  it('ignoriert verspätete Audiodaten und Endsignale nach einem Wechsel', async () => {
    const audio = installAudio();
    const output = createPcmOutput();
    const oldEnd = vi.fn<() => void>();
    const newEnd = vi.fn<() => void>();
    await output.prepare('old');
    output.play('old', new Int16Array(24000), oldEnd, vi.fn());
    const lateEnd = audio.snapshot();
    await output.prepare('new');
    output.play('old', new Int16Array(2400), oldEnd, vi.fn());
    output.play('new', new Int16Array(2400), newEnd, vi.fn());
    lateEnd?.();
    expect(audio.start).toHaveBeenCalledTimes(2);
    expect(newEnd).not.toHaveBeenCalled();
    audio.ended();
    expect(newEnd).toHaveBeenCalledTimes(1);
    expect(oldEnd).not.toHaveBeenCalled();
  });

  it('meldet einen fehlgeschlagenen Audiostart und schließt die Ausgabe', async () => {
    const audio = installAudio();
    const output = createPcmOutput();
    const fail = vi.fn<() => void>();
    audio.start.mockImplementationOnce(() => {
      throw Error('unavailable');
    });
    await output.prepare('local');
    output.play('local', new Int16Array(24), vi.fn(), fail);
    expect(fail).toHaveBeenCalledTimes(1);
    expect(audio.close).toHaveBeenCalledTimes(1);
  });

  it('stoppt bereits geplante lokale Audioquellen unmittelbar', async () => {
    vi.useFakeTimers();
    const audio = installAudio();
    const output = createPcmOutput();
    const end = vi.fn<() => void>();

    await output.prepare('local');
    output.play('local', new Int16Array(24000), end, vi.fn<() => void>());

    expect(audio.start).toHaveBeenCalled();

    output.cancel();

    expect(audio.stop).toHaveBeenCalledTimes(audio.start.mock.calls.length);
    expect(audio.close).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2000);

    expect(end).not.toHaveBeenCalled();
  });
});
