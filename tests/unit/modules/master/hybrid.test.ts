import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  texturePose,
  createMixer,
  createArticulationTrack,
  parseHybrid,
} from '@/modules/master/avatar/hybrid';
import { createRestMotion } from '@/modules/master/avatar/flashHeadMotion';
import type { PcmPlayback } from '@/modules/master/types';

function playback(id: number, time = 0.5): PcmPlayback {
  return {
    audio: { currentTime: 10 + time } as AudioContext,
    origin: 10,
    pcm: new Int16Array(24000).fill(8000),
    localText: 'Prima, das freut mich!',
    marks: [{ sample: 7200, length: 9600, id }],
  };
}

const pose = (id: number) => createArticulationTrack(playback(id))('neutral');

describe('Hybrid · Audiozeit und Bewegung', () => {
  it('resets before the first sample and after the last sample', () => {
    for (const p of [playback(2, -0.1), playback(2, 1.05)]) {
      expect(createArticulationTrack(p)('smile')).toEqual([0, 0, 0, 0, 0, 0]);
    }
  });

  it('seals M/B/P under high energy and keeps extended pauses closed', () => {
    for (const id of [21, 0]) {
      expect(createArticulationTrack(playback(id))('neutral')).toEqual([0, 0, 0, 0, 0, 0]);
    }
  });

  it('preserves the short vowel between two seals without reaching the held vowel peak', () => {
    const p = playback(2);
    p.marks = [
      { sample: 2400, length: 2160, id: 21 },
      { sample: 4560, length: 1680, id: 2 },
      { sample: 6240, length: 1800, id: 21 },
      { sample: 8040, length: 6000, id: 2 },
    ];
    const clock = { currentTime: 10 };
    p.audio = clock as AudioContext;
    const track = createArticulationTrack(p);
    const opening = (ms: number) => {
      clock.currentTime = p.origin + ms / 1000;
      return track('neutral')[0];
    };
    expect(opening(135)).toBe(0);
    expect(opening(200)).toBeGreaterThan(0.2);
    expect(opening(290)).toBe(0);
    expect(opening(200)).toBeLessThan(opening(420));
  });

  it('separates open, round and spread vowel shapes at identical energy', () => {
    expect(pose(2)[0]).toBeGreaterThan(pose(7)[0]);
    expect(pose(7)[1]).toBeGreaterThan(0.8);
    expect(pose(6)[2]).toBeGreaterThan(0.8);
    expect(pose(18)[2]).toBeGreaterThan(0.45);
    expect(pose(18)[0]).toBeLessThan(pose(6)[0]);
  });

  it('drives unmarked PCM from energy and uses the local introduction for Auto', () => {
    const p = playback(6);
    expect(createArticulationTrack(p)('auto')[3]).toBeGreaterThan(0);
    expect(createArticulationTrack({ ...p, localText: 'Leider nein.' })('auto')[3]).toBe(0);
    const raw = { ...p, marks: undefined };
    expect(createArticulationTrack(raw)('neutral')[0]).toBeGreaterThan(0);
    expect(createArticulationTrack({ ...raw, pcm: new Int16Array(24000) })('neutral')[0]).toBe(0);
  });

  it('avoids mixing clenched teeth and a smile into an open vowel', () => {
    expect(texturePose([0.9, 0, 0.48, 1])).toEqual([0.9, 0, 0, 0]);
    expect(texturePose([0.5, 1, 0, 1])[3]).toBe(0);
    expect(texturePose([0.5, 0, 1, 1])[3]).toBeCloseTo(1);
  });

  it('distinguishes upper-lip contact from a spread vowel in HYB2', () => {
    expect(pose(6)[4]).toBeGreaterThan(pose(18)[4]);
    expect(pose(18)[5]).toBeGreaterThan(pose(6)[5]);
    expect(texturePose([0.8, 0, 0.6, 1, 0, 0.5])).toEqual([0.8, 0, 0.6, 1, 0.8, 0.5]);
  });

  it('leaves the resting eyes alone and engages brow and gaze on speech, with a pause blink', () => {
    const motion = createRestMotion({
      targets: [{ hold: 4, x: 1, y: 0.3, yaw: -1, pitch: 1, roll: 0 }],
      blinks: [{ wait: 5, close: 0.09, open: 0.15 }],
      breaths: [{ inhale: 1.5, exhale: 2, rest: 0.3, depth: 0.9 }],
    });
    const rest = Array.from({ length: 48 }, () => motion('idle', 1 / 30, false, false)).at(-1)!;
    expect(rest.gaze.every((v) => v === 0)).toBe(true);
    expect(rest.expression.every((v) => v === 0)).toBe(true);
    const talking = Array.from({ length: 36 }, () => motion('speaking', 1 / 30, false, false, 0.8));
    expect(Math.max(...talking.map((r) => r.expression[0]))).toBeGreaterThan(4);
    expect(Math.max(...talking.map((r) => r.gaze[0]))).toBeGreaterThan(0.25);
    const pause = Array.from({ length: 20 }, () => motion('speaking', 1 / 30, false, false, 0));
    expect(pause.some((r) => r.pauseLid === 3)).toBe(true);
    expect(pause.at(-1)?.pauseLid).toBe(0);
  });
});

describe('Hybrid · lokale Gewichte', () => {
  it('matches a known two-layer network and keeps each displacement on its reference', () => {
    const data = new Float32Array(2270);
    data[2] = 2;
    data[320 + 5 * 64] = 3;
    data[320 + 9 * 64] = -1;
    const mixer = createMixer(data);
    mixer.predict([0, 0, 0.5, 0]);
    const hidden = 1 / (1 + Math.exp(-1));
    expect(mixer.weight[1]).toBeCloseTo(1 / (1 + 5 * Math.exp(-3 * hidden)));
    expect(mixer.flow[7]).toBeCloseTo(-Math.tanh(hidden));
    expect(mixer.flow[8]).toBe(0);
    expect(mixer.weight.reduce((a, b) => a + b)).toBeCloseTo(1);
    mixer.predict([0, 0, 0, 0]);
    expect(mixer.weight[1]).toBeCloseTo(1 / 6);
    expect(mixer.flow[7]).toBeCloseTo(0);
  });

  it('loads the wide model with twelve independent references and requires the torso', () => {
    const params = 7 * 64 + 60 * 65;
    const end = 4 + 4 * (params + 44 * 44 * 96);
    const buffer = new ArrayBuffer(end + 6 * 5);
    const view = new DataView(buffer);
    view.setUint32(0, 0x48594232);
    for (let i = end; i < buffer.byteLength; i += 5) view.setUint32(i, 1, true);
    const data = new Float32Array(buffer, 4, params);
    data[5] = 1;
    data[64 * (7 + 55)] = 2;
    const { images, mixer } = parseHybrid(buffer);
    expect(images).toHaveLength(6);
    expect(mixer.weight).toHaveLength(12);
    expect(mixer.flow).toHaveLength(48);
    mixer.predict([0, 0, 0, 0, 0, 1]);
    expect(mixer.weight[11]).toBeGreaterThan(mixer.weight[0]);
    expect(() => parseHybrid(buffer.slice(0, -5))).toThrow(/Hybridmodell/);
  });

  it('rejects missing headers, non-finite weights and truncated textures', () => {
    expect(() => parseHybrid(new ArrayBuffer(0))).toThrow(/Hybridmodell/);
    const buf = new ArrayBuffer(4 + (2270 + 44 * 44 * 48) * 4 + 8);
    const view = new DataView(buf);
    view.setUint32(0, 0x48594231);
    view.setUint32(buf.byteLength - 8, 20, true);
    expect(() => parseHybrid(buf)).toThrow(/Hybridmodell/);
    view.setFloat32(4, NaN, true);
    expect(() => parseHybrid(buf)).toThrow(/Hybridmodell/);
  });
});

async function preview(extraBytes = 0) {
  const end = 4 + 4 * (2270 + 44 * 44 * 48);
  const buffer = new ArrayBuffer(end + 5 * 5 + 1 + extraBytes);
  const view = new DataView(buffer);
  view.setUint32(0, 0x48594231);
  for (let i = 0; i < 5; i++) view.setUint32(end + i * 5, i === 4 ? 2 + extraBytes : 1, true);
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(buffer));
  const decode = vi.fn<(image: Blob) => Promise<ImageBitmap>>(async (image) => {
    const atlas = image.size > 1;
    return { width: atlas ? 176 : 1024, height: atlas ? 1056 : 1024, close: vi.fn<() => void>() };
  });
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('createImageBitmap', decode);
  const { loadHybrid } = await import('@/modules/master/avatar/hybrid');
  return { fetch, decode, load: (signal = new AbortController().signal) => loadHybrid(signal) };
}

describe('Hybrid · Vorschau laden', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('shares one download across concurrent and later previews with independent rendering state', async () => {
    const { fetch, load } = await preview();
    const [a, b] = await Promise.all([load(), load()]);
    a.frames[0].close();
    a.mixer.predict([0, 0, 0, 0]);
    expect(b.frames[0].close).not.toHaveBeenCalled();
    expect(b.mixer.weight[0]).toBe(0);
    expect(b.mixer.flow).not.toBe(a.mixer.flow);
    expect(b.bases).not.toBe(a.bases);
    expect((await load()).atlas).not.toBe(a.atlas);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('aborts only the cancelled caller while the shared fetch is pending', async () => {
    const { fetch, load } = await preview();
    const controller = new AbortController();
    const first = load(controller.signal);
    const second = load();
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(false);
    await second;
    await load();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('cancels the last pending request and allows immediate retry', async () => {
    const { fetch, load } = await preview();
    const controller = new AbortController();
    await expect(load(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).not.toHaveBeenCalled();
    const first = load(controller.signal);
    controller.abort();
    const retry = load();
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await retry;
    await load();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('retries failed downloads, malformed files and bitmap decoding, closing partial frames', async () => {
    const { fetch, decode, load } = await preview();
    fetch
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response('bad'));
    await expect(load()).rejects.toThrow(/fehlt/);
    await expect(load()).rejects.toThrow(/Hybridmodell/);
    const close = vi.fn<() => void>();
    decode
      .mockResolvedValueOnce({ width: 1024, height: 1024, close })
      .mockRejectedValueOnce(Error('decode'));
    await expect(load()).rejects.toThrow('decode');
    expect(close).toHaveBeenCalledOnce();
    await load();
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('closes the in-flight bitmap on abort without discarding the shared bytes', async () => {
    const { fetch, decode, load } = await preview();
    const controller = new AbortController();
    const close = vi.fn<() => void>();
    decode.mockImplementationOnce(async () => {
      controller.abort();
      return { width: 1024, height: 1024, close };
    });
    await expect(load(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(close).toHaveBeenCalledOnce();
    await load();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not retain files larger than 16 MiB', async () => {
    const { fetch, load } = await preview(16 * 1024 * 1024);
    await load();
    await load();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
