import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fileSize,
  material,
  mediaFiles,
  nextScan,
  retainScan,
  type Item,
} from '@/modules/creator/media';
import { sampleTimes } from '@/modules/creator/project';
import { avatarEvidenceFor } from '@/modules/creator/avatarDataset';
import { scan, type Scan } from '@/modules/creator/scan';
import * as training from '@/modules/creator/training';
import * as tracking from '@/modules/master/training/localTracker';

const file = new File(['video'], 'test.mp4', { type: 'video/mp4' });
const rows = Array.from({ length: 3 }, () => ({ feature: { x: [], gate: 0 }, baseline: [] }));
const take = { rows, valid: 0, hash: 'synthetic' };
const sample: Scan = {
  width: 640,
  height: 480,
  duration: 0.125,
  frames: [],
  thumbnail: 'thumb',
  take,
};
const item = (url: string): Item => ({ file, url, frame: 0, role: 'train' });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Creator material and preview cache', () => {
  it('infers only missing container types without changing bytes or last modified time', async () => {
    const mov = new File(['xyz'], 'intro.MOV', { lastModified: 123 });
    const jpeg = new File(['abc'], 'shot.jpeg', { type: 'application/octet-stream' });
    const invalid = new File(['text'], 'not-a-video.mp4', { type: 'text/html' });
    const files = [file, mov, jpeg, invalid, new File([], 'empty.jpg'), new File(['x'], 'mp4')];
    const valid = mediaFiles(files);
    expect(valid.map((f) => f.type)).toEqual(['video/mp4', 'video/quicktime', 'image/jpeg']);
    expect(valid[0]).toBe(file);
    expect(valid[1]).toMatchObject({ name: mov.name, lastModified: 123 });
    expect(await valid[1].text()).toBe('xyz');
    expect(mediaFiles(files, true)).toHaveLength(2);
    expect(fileSize(48000)).toBe('48 kB');
    expect(fileSize(1400000)).toBe('1,4 MB');
    expect(fileSize(98)).toBe('98 B');
  });

  it('releases temporary object URLs if opening a batch fails midway', () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(URL, 'createObjectURL')
      .mockReturnValueOnce('blob:created')
      .mockImplementationOnce(() => {
        throw Error('allocation');
      });
    expect(() => material([file, file])).toThrow('allocation');
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:created');
  });

  it('skips errors and excluded background jobs but allows an explicit preview', () => {
    const off = { ...item('off'), role: 'off' as const };
    const pending = item('pending');
    const ready = { ...item('ready'), result: sample, thumbnail: 'thumb' };
    const items = [off, { ...item('error'), error: 'failed' }, ready, pending];
    expect(nextScan(items, ready)).toBe(pending);
    expect(nextScan(items, off)).toBe(off);
    expect(nextScan(items.slice(0, 3), ready)).toBeUndefined();
  });

  it('retains the selected and previous previews without dropping acoustic data or accepting stale completions', () => {
    const clips = [item('a'), item('b'), item('c')];
    const a = retainScan(clips, 'a', sample, [1]);
    const b = retainScan(a, 'b', sample, [2], 'b', 'a');
    expect(b.filter((i) => i.result)).toHaveLength(2);
    const c = retainScan(b, 'c', sample, [3], 'c', 'b');
    expect(c.map((i) => !!i.result)).toEqual([false, true, true]);
    expect(c[0]).toMatchObject({ thumbnail: 'thumb', take, coverage: [1] });
    const replay = retainScan(c, 'a', sample, [99], 'c', 'b');
    expect(replay.map((i) => !!i.result)).toEqual([true, false, true]);
    expect(replay[0].coverage).toEqual([1]);
    expect(retainScan(replay, 'removed', sample, [0])).toBe(replay);
    const stopped = [{ ...item('cancelled'), error: 'cancelled' }];
    expect(retainScan(stopped, 'cancelled', sample, [0])).toBe(stopped);
  });
});

class TestVideo extends EventTarget {
  paused = true;
  seeking = false;
  private time = 0;
  get currentTime() {
    return this.time;
  }
  videoWidth = 3840;
  videoHeight = 2160;
  duration = 0.125;
  seek = vi.fn<(time: number) => void>(() => {
    this.dispatchEvent(new Event('seeked'));
  });
  load = vi.fn<() => void>();
  removeAttribute = vi.fn<(attribute: string) => void>();
  set src(_url: string) {
    this.dispatchEvent(new Event('loadeddata'));
  }
  set currentTime(time: number) {
    this.time = time;
    this.seek(time);
  }
}

function runtime(sequence: tracking.Detection[] = []) {
  const video = new TestVideo();
  const drawImage = vi.fn<(...args: unknown[]) => void>();
  const canvas = { getContext: () => ({ drawImage }), toDataURL: () => 'thumb' };
  const close = vi.fn<() => void>();
  const terminate = vi.fn<() => void>();
  const image = vi.fn<() => Promise<{ close: () => void }>>(async () => ({ close }));
  const face = [{ x: 0.25, y: 0.75, z: 0, visibility: 1 }];
  const detection: tracking.Detection = {
    points: face,
    outline: [],
    body: undefined,
    motion: undefined,
    detail: undefined,
  };
  class TestWorker {
    onmessage?: (message: { data: unknown }) => void;
    terminate = terminate;
    postMessage(data: { time?: number }) {
      const frame = data.time && sequence.length ? sequence.shift() : detection;
      this.onmessage?.({ data: data.time === undefined ? 'ready' : frame });
    }
  }
  vi.stubGlobal('document', { createElement: (tag: string) => (tag === 'video' ? video : canvas) });
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('Worker', TestWorker);
  vi.stubGlobal('OffscreenCanvas', class {});
  vi.stubGlobal('createImageBitmap', image);
  const analyze = vi.spyOn(training, 'analyzeVoice').mockResolvedValue(take);
  const abort = new AbortController();
  const progress = vi.fn<(percent: number) => void>();
  const run = (cached?: training.Take) => scan(file, 'blob:video', abort.signal, progress, cached);
  return { video, drawImage, close, terminate, image, detection, analyze, progress, abort, run };
}

function motionSample(pucker: number, active = false): tracking.Detection {
  const points = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: 0 }));
  points[33].x = 0.2;
  points[133].x = 0.3;
  points[263].x = 0.8;
  points[362].x = 0.7;
  points[61].x = 0.32;
  points[291].x = 0.68;
  points[145].y = points[374].y = active ? 0.5 : 0.53;
  points[14].y = active ? 0.65 : 0.5;
  const matrix = Array.from({ length: 16 }, (_, i) => Number(i % 5 === 0));
  matrix[12] = active ? 1 : 0;
  const scores = {
    jawOpen: active ? 0.8 : 0,
    eyeBlinkLeft: active ? 1 : 0,
    mouthPucker: pucker,
  };
  return {
    points,
    body: undefined,
    motion: undefined,
    outline: [],
    detail: { matrix, scores, surface: undefined },
  };
}

describe('Creator local analysis', () => {
  it('exports observed PTS separately from seeks without reading an extra pixel crop', async () => {
    const { video, run } = runtime();
    let callback: VideoFrameRequestCallback;
    const cancel = vi.fn<(id: number) => void>();
    Object.assign(video, {
      requestVideoFrameCallback(fn: VideoFrameRequestCallback) {
        callback = fn;
        return 1;
      },
      cancelVideoFrameCallback: cancel,
    });
    const present = (mediaTime: number) =>
      setTimeout(() => callback(0, { mediaTime } as VideoFrameCallbackMetadata), 0);
    video.addEventListener('loadeddata', () => present(0));
    video.addEventListener('seeked', () => present(video.currentTime < 0.06 ? 0.041667 : 0.083333));
    const getContext = vi.fn<() => void>();
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext = getContext;
      },
    );
    const result = await run();
    expect(result.frames.map((f) => f.time)).toEqual(sampleTimes(video.duration));
    expect(result.frames.map((f) => f.mediaTime)).toEqual([0, 0.041667, 0.083333]);
    expect(result.sourceSignals?.timing.observed).toBe(3);
    expect(avatarEvidenceFor(result)).toMatchObject({
      timing: 'presented-pts',
      samples: [{ ptsUs: 0 }, { ptsUs: 41667 }, { ptsUs: 83333 }],
    });
    expect(getContext).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('calibrates per shot, retaining an initial blink and speech with no IIR tail in training', async () => {
    const { video, run, analyze } = runtime([
      motionSample(0.6, true),
      motionSample(0.1),
      motionSample(0.21),
      motionSample(0.1),
      { ...motionSample(0.2), cut: true },
      motionSample(0.6, true),
      motionSample(0.2),
    ]);
    video.duration = 7 / 24;
    await run();
    const poses = analyze.mock.calls[0][1].map((f) => f.pose!);
    expect(poses[0].lips[0]).toBe(1);
    expect(poses[0].lips[1]).toBeCloseTo(0.5 * 1.35);
    expect(poses[0].offset[0]).toBe(8);
    expect(poses[0].lids[0]).toBe(1);
    expect(poses[0].surface[2 * 14 + 1]).toBeGreaterThan(2);
    expect(poses[1].lips).toEqual([0, 0, 0, 0, 0, 0]);
    expect(poses[1].lids).toEqual([0, 0]);
    expect(poses[1].surface[2 * 14 + 1]).toBe(0);
    expect(poses[5].lips[1]).toBeCloseTo(0.4 * 1.35);
    expect(poses[6].lips).toEqual(poses[1].lips);
  });

  it('keeps speech and estimates geometry across the shot when no frame is neutral', async () => {
    const first = motionSample(0.6, true);
    first.detail!.matrix[12] = 3;
    first.points![14].y = 0.7;
    const { run } = runtime([first, motionSample(0.6, true), motionSample(0.6, true)]);
    const { frames } = await run();
    expect(frames[0].pose!.offset[0]).toBe(16);
    expect(frames[0].pose!.surface[2 * 14 + 1]).toBeGreaterThan(1);
    for (const { pose } of frames) {
      expect(pose!.lips[0]).toBe(1);
      expect(pose!.lips[1]).toBeCloseTo(0.81);
    }
  });

  it('releases a photo decoded after cancellation without starting the tracker', async () => {
    const { image, abort, progress, terminate } = runtime();
    const close = vi.fn<() => void>();
    image.mockImplementationOnce(async () => {
      abort.abort();
      return { close };
    });
    const photo = new File(['image'], 'photo.jpg', { type: 'image/jpeg' });
    await expect(scan(photo, 'blob:photo', abort.signal, progress)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(close).toHaveBeenCalledOnce();
    expect(terminate).not.toHaveBeenCalled();
    expect(progress).not.toHaveBeenCalledWith(100);
  });

  it('reports an unreadable photo without exposing raw decoder errors', async () => {
    const { image, abort, progress } = runtime();
    image.mockRejectedValueOnce(Error('decoder detail'));
    const photo = new File(['broken'], 'photo.jpg', { type: 'image/jpeg' });
    await expect(scan(photo, 'blob:photo', abort.signal, progress)).rejects.toThrow(
      'Bild nicht lesbar',
    );
    expect(progress).not.toHaveBeenCalledWith(100);
  });

  it('bounds a 4K working copy, preserves normalized coordinates and closes the worker before audio', async () => {
    const { video, drawImage, close, terminate, image, analyze, progress, run } = runtime();
    analyze.mockImplementation(async () => {
      expect(terminate).toHaveBeenCalledOnce();
      expect(progress).toHaveBeenLastCalledWith(95);
      return take;
    });
    const result = await run();
    expect(result).toMatchObject({
      width: 3840,
      height: 2160,
      analysis: { accelerated: true, width: 1920, height: 1080 },
    });
    expect(result.frames[0].face).toMatchObject([{ x: 0.25, y: 0.75 }]);
    expect(result.frames.map((f) => f.time)).toEqual(sampleTimes(video.duration));
    expect(video.seek.mock.calls.flat()).toEqual(sampleTimes(video.duration).slice(1));
    expect(image).toHaveBeenCalledWith(video, {
      resizeWidth: 1920,
      resizeHeight: 1080,
      resizeQuality: 'high',
    });
    expect(drawImage).toHaveBeenCalledWith(video, 840, 0, 2160, 2160, 0, 0, 128, 128);
    expect(close).toHaveBeenCalledTimes(4);
    expect(analyze.mock.calls[0][2]).toBe(1920);
    expect(progress).toHaveBeenLastCalledWith(100);
    expect(video.removeAttribute).toHaveBeenCalledWith('src');
    expect(video.load).toHaveBeenCalledOnce();
  });

  it('uses the same portrait raster on CPU and replays cached training rows without re-decoding audio', async () => {
    const { video, image, close, detection, analyze, run } = runtime();
    video.videoWidth = 2160;
    video.videoHeight = 3840;
    vi.stubGlobal(
      'Worker',
      class UnsupportedWorker {
        constructor() {
          throw Error('unavailable');
        }
      },
    );
    const release = vi.fn<() => void>();
    vi.spyOn(tracking, 'localTracker').mockResolvedValue({
      detect: () => detection,
      close: release,
    });
    const result = await run(take);
    expect(result.analysis).toMatchObject({ accelerated: false, width: 1080, height: 1920 });
    expect(result.take).toBe(take);
    expect(analyze).not.toHaveBeenCalled();
    expect(image).toHaveBeenCalledTimes(4);
    expect(close).toHaveBeenCalledTimes(4);
    expect(release).toHaveBeenCalledOnce();
  });

  it('keeps bounded training time and raw measurements separate from reacquisition diagnostics', async () => {
    const points = Array.from({ length: 478 }, () => ({ x: 0.1, y: 0.2, z: 0, visibility: 0 }));
    const found = { points, body: undefined, detail: undefined, motion: undefined, outline: [] };
    const lost = { ...found, points: undefined };
    const { video, analyze, run } = runtime([
      found,
      found,
      lost,
      found,
      { ...found, cut: true },
      found,
    ]);
    video.duration = 0.25;
    const result = await run();
    expect(result.frames.map((frame) => frame.tracking)).toEqual([
      'acquired',
      'tracked',
      'missing',
      'acquired',
      'cut',
      'tracked',
    ]);
    expect(result.frames.every((frame) => !('mediaTime' in frame))).toBe(true);
    expect(result.frames.map((frame) => frame.time)).toEqual(sampleTimes(video.duration));
    expect(result.frames[2].face).toEqual([]);
    expect(analyze.mock.calls[0][1]).toBe(result.frames);
  });

  it('does not upscale native images, and does not reuse a mismatched time grid', async () => {
    const { video, image, analyze, run } = runtime();
    video.videoWidth = 800;
    video.videoHeight = 600;
    const result = await run({ ...take, rows: rows.slice(1) });
    expect(result.analysis).toMatchObject({ width: 800, height: 600 });
    expect(image).toHaveBeenCalledWith(video, undefined);
    expect(analyze).toHaveBeenCalledOnce();
  });

  it('aborts a pending seek without decoding audio, keeping listeners or reporting completion', async () => {
    const { video, abort, analyze, terminate, progress, run } = runtime();
    const remove = vi.spyOn(video, 'removeEventListener');
    video.seek.mockImplementation(() => abort.abort());
    await expect(run()).rejects.toMatchObject({ name: 'AbortError' });
    expect(remove).toHaveBeenCalledWith('seeked', expect.any(Function));
    expect(analyze).not.toHaveBeenCalled();
    expect(terminate).toHaveBeenCalledOnce();
    expect(video.load).toHaveBeenCalledOnce();
    expect(progress).not.toHaveBeenCalledWith(100);
  });

  it('cleans up synchronous seek failures and invalid video dimensions', async () => {
    const { video, terminate, analyze, run } = runtime();
    video.seek.mockImplementation(() => {
      throw Error('seek failed');
    });
    await expect(run()).rejects.toThrow('Video nicht lesbar');
    expect(terminate).toHaveBeenCalledOnce();
    video.videoHeight = 0;
    await expect(run()).rejects.toThrow('Bildgröße');
    expect(video.load).toHaveBeenCalledTimes(2);
    expect(analyze).not.toHaveBeenCalled();
  });
});
