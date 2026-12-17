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
import type { MasterAvatarAudioEvent } from '@/modules/master/types';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function installAudio() {
  const start = vi.fn<() => void>();
  const stop = vi.fn<() => void>();
  const close = vi.fn<() => Promise<void>>(async () => {});
  const now = Date.now();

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
        onended: null,
      };
    }
  }

  vi.stubGlobal('AudioContext', AudioContextStub);

  return { start, stop, close };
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
  it('übergibt FlashHead die Stimme einmal und verwirft den gestoppten Turn', async () => {
    const audio = installAudio();
    const output = createPcmOutput();
    const end = vi.fn<() => void>();
    const error = vi.fn<() => void>();
    const samples = new Int16Array([5, 6, 9]);
    let active: AbortSignal | undefined;
    output.stream.drivePcm!(async (pcm, _context, signal) => {
      expect(pcm).toBe(samples);
      active = signal;
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
    });
    await output.prepare('live');
    output.play('live', samples, end, error);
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

  it('bindet die vollständige LAM-Analyse an die einzige hörbare PCM-Quelle', async () => {
    vi.useFakeTimers();
    const audio = installAudio();
    const output = createPcmOutput();
    const observe = vi.fn<(value: unknown) => void>();
    const unsubscribe = output.stream.observePcm!(observe);
    await output.prepare('lam');
    const pcm = new Int16Array(24000);
    output.play('lam', pcm, vi.fn(), vi.fn());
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

    expect(audio.start).toHaveBeenCalledTimes(5);
    expect(end).toHaveBeenCalledTimes(1);
    expect(fail).not.toHaveBeenCalled();
    expect(audio.close).toHaveBeenCalledTimes(1);
  });

  it('liefert stumme Analyseframes vor dem einzigen hörbaren Signal und verwirft den Vorlauf beim Abbruch', async () => {
    vi.useFakeTimers();
    const audio = installAudio();
    const output = createPcmOutput();
    const events: MasterAvatarAudioEvent[] = [];
    const end = vi.fn<() => void>();
    output.stream.subscribeAnalysis!((event) => events.push(event));
    await output.prepare('preview');
    output.play('preview', new Int16Array(2400), end, vi.fn<() => void>());
    expect(audio.start).toHaveBeenNthCalledWith(1, 0.13);
    expect(events[1]).toMatchObject({ type: 'chunk', turnId: 'preview' });
    await vi.advanceTimersByTimeAsync(130);
    expect(end).not.toHaveBeenCalled();
    expect(audio.start).toHaveBeenCalledTimes(5);
    output.cancel();
    expect(audio.stop).toHaveBeenCalledTimes(5);
    expect(events.at(-1)?.type).toBe('cancel');
    await vi.advanceTimersByTimeAsync(300);
    expect(end).not.toHaveBeenCalled();
  });

  it('übergibt PCM ausschließlich an einen abspielenden Avatar', async () => {
    vi.useFakeTimers();
    const audio = installAudio();
    const output = createPcmOutput();
    const events: MasterAvatarAudioEvent[] = [];
    const second = vi.fn<() => void>();
    const end = vi.fn<() => void>();

    output.stream.subscribe((event) => events.push(event));
    output.stream.subscribe(second);

    await output.prepare('turn-1');
    output.play('turn-1', new Int16Array(2400), end, vi.fn<() => void>());

    await vi.advanceTimersByTimeAsync(250);

    expect(events[0]?.type).toBe('start');
    expect(events.at(-1)?.type).toBe('end');
    expect(events.filter((event) => event.type === 'chunk')).toHaveLength(5);
    expect(events.every((event) => event.turnId === 'turn-1')).toBe(true);
    expect(events.every((event) => event.sampleRate === 24000)).toBe(true);
    expect(second).not.toHaveBeenCalled();
    expect(audio.start).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('beendet bei Abbruch den Turn und verwirft verspätete Frames', async () => {
    vi.useFakeTimers();
    installAudio();

    const output = createPcmOutput();
    const events: MasterAvatarAudioEvent[] = [];
    const oldEnd = vi.fn<() => void>();

    output.stream.subscribe((event) => events.push(event));

    await output.prepare('old');
    output.play('old', new Int16Array(24000), oldEnd, vi.fn<() => void>());

    output.cancel();
    const count = events.length;

    expect(events.at(-1)?.type).toBe('cancel');

    await vi.advanceTimersByTimeAsync(1500);

    expect(events).toHaveLength(count);
    expect(oldEnd).not.toHaveBeenCalled();

    await output.prepare('new');
    output.play('old', new Int16Array(2400), oldEnd, vi.fn<() => void>());

    const newEnd = vi.fn<() => void>();
    output.play('new', new Int16Array(2400), newEnd, vi.fn<() => void>());

    await vi.advanceTimersByTimeAsync(250);

    expect(events.slice(count).every((event) => event.turnId === 'new')).toBe(true);
    expect(newEnd).toHaveBeenCalledTimes(1);
    expect(oldEnd).not.toHaveBeenCalled();
  });

  it('übernimmt nach Abmeldung des Avatars die verbleibenden Frames', async () => {
    vi.useFakeTimers();
    const audio = installAudio();
    const output = createPcmOutput();
    const end = vi.fn<() => void>();

    const unsubscribe = output.stream.subscribe(vi.fn<() => void>());

    await output.prepare('fallback');
    output.play('fallback', new Int16Array(24000), end, vi.fn<() => void>());

    expect(audio.start).not.toHaveBeenCalled();

    unsubscribe();

    await vi.advanceTimersByTimeAsync(1200);

    expect(audio.start).toHaveBeenCalled();
    expect(end).toHaveBeenCalledTimes(1);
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
