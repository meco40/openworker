import { afterEach, describe, expect, it, vi } from 'vitest';
import { observeVideoMesh, type VideoMesh } from '@/modules/creator/videoTracking';
import mesh from '@/modules/master/avatar/portrait6Mesh.json';
import type { cameraTracker } from '@/modules/master/training/cameraTracker';
import type { Detection } from '@/modules/master/training/localTracker';

const points = Array.from({ length: mesh.xyz.length / 3 }, (_, i) => ({
  x: 0.5 + (mesh.xyz[3 * i] - 510) / 1150,
  y: 0.48 + ((mesh.xyz[3 * i + 1] - 480) / 1150) * (16 / 9),
  z: mesh.xyz[3 * i + 2] / 1150,
  visibility: 0,
}));
const observed: Detection = {
  points,
  body: undefined,
  detail: undefined,
  motion: undefined,
  outline: [],
};
const missing = { ...observed, points: undefined };
type Tracker = Awaited<ReturnType<typeof cameraTracker>>;

function worker(accelerated = true) {
  return {
    accelerated,
    detect: vi.fn<Tracker['detect']>().mockResolvedValue(observed),
    close: vi.fn<Tracker['close']>(),
  };
}

function deferred<T>() {
  let complete!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    complete = resolve;
  });
  return { promise, resolve: complete };
}

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function settled() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

const emit = (callback: VideoFrameRequestCallback, time: number) =>
  callback(performance.now(), { mediaTime: time } as VideoFrameCallbackMetadata);

function runtime(open = vi.fn<typeof cameraTracker>().mockResolvedValue(worker()), strict = false) {
  vi.stubGlobal('Worker', class {});
  vi.stubGlobal('OffscreenCanvas', class {});
  vi.stubGlobal('createImageBitmap', vi.fn<() => void>());
  const video = document.createElement('video');
  const media = { paused: true, ended: false, seeking: false, ready: 4, hidden: false };
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => media.hidden);
  Object.defineProperties(video, {
    paused: { get: () => media.paused },
    ended: { get: () => media.ended },
    seeking: { get: () => media.seeking },
    readyState: { get: () => media.ready },
    videoWidth: { value: 1920 },
    videoHeight: { value: 1080 },
  });
  const queued = new Map<number, VideoFrameRequestCallback>();
  let id = 0;
  video.requestVideoFrameCallback = (callback) => {
    queued.set(++id, callback);
    return id;
  };
  video.cancelVideoFrameCallback = (key) => queued.delete(key);
  const event = (name: string) => video.dispatchEvent(new Event(name));
  function frame(time: number) {
    const next = queued.entries().next().value;
    if (!next) throw Error('Expected a pending video frame callback');
    const [key, fn] = next;
    queued.delete(key);
    emit(fn, time);
  }
  const state = vi.fn<(value: VideoMesh) => void>();
  const controller = observeVideoMesh(video, state, open, strict);
  if (!controller) throw Error('Expected rVFC to be supported');
  stops.push(controller.close);
  const play = async () => {
    media.paused = false;
    event('playing');
    await settled();
  };
  return {
    video,
    media,
    state,
    queued,
    event,
    frame,
    emit,
    open,
    play,
    stop: controller.close,
    reacquire: controller.reacquire,
  };
}

describe('Creator continuous video mesh', () => {
  it('uses presented source time, with no warm-up capture, queue, or stale completion', async () => {
    const handle = worker();
    const view = runtime(vi.fn<typeof cameraTracker>().mockResolvedValue(handle));
    expect(view.open).not.toHaveBeenCalled();
    await view.play();
    expect(view.open.mock.calls[0][1]).toMatchObject({ clip: 'displayed', withAudio: false });
    expect(view.open.mock.calls[0][3]).toMatchObject({ resizeWidth: 1280, resizeHeight: 720 });
    expect(handle.detect).not.toHaveBeenCalled();
    const pending = deferred<Detection>();
    handle.detect.mockReturnValueOnce(pending.promise);
    view.frame(0.1);
    view.frame(0.133);
    view.frame(0.488);
    expect(handle.detect.mock.calls).toEqual([[101, true]]);
    pending.resolve(observed);
    await settled();
    expect(view.state.mock.lastCall?.[0].status).toBe('loading');
    view.frame(0.5);
    await settled();
    expect(handle.detect.mock.lastCall).toEqual([501, false]);
    const { frame, status } = view.state.mock.lastCall![0];
    expect(status).toBe('tracking');
    expect(frame).toMatchObject({ time: 0.5, mediaTime: 0.5, face: points });
    view.frame(0.5);
    expect(handle.detect).toHaveBeenCalledTimes(2);
  });

  it('clears on pause, isolates seek generations, and stops a late canceled callback', async () => {
    const handle = worker();
    const view = runtime(vi.fn<typeof cameraTracker>().mockResolvedValue(handle));
    await view.play();
    view.frame(0.5);
    await settled();
    const pending = deferred<Detection>();
    handle.detect.mockReturnValueOnce(pending.promise);
    view.frame(0.533);
    const old = [...view.queued.values()][0];
    view.media.seeking = true;
    view.event('seeking');
    expect(view.state.mock.lastCall?.[0]).toMatchObject({ status: 'idle', frame: undefined });
    expect(view.queued.size).toBe(0);
    view.media.seeking = false;
    view.event('seeked');
    // Simulate a callback queued before cancel. It cannot consume the new slot.
    view.emit(old, 0.567);
    expect(view.queued.size).toBe(1);
    pending.resolve(observed);
    await settled();
    expect(view.state.mock.lastCall?.[0].status).toBe('loading');
    view.frame(0.1);
    await settled();
    expect(handle.detect.mock.lastCall).toEqual([101, true]);
    expect(view.state.mock.lastCall?.[0].frame?.mediaTime).toBe(0.1);
    view.media.paused = true;
    view.event('pause');
    expect(view.queued.size).toBe(0);
    expect(view.state.mock.lastCall?.[0].frame).toBeUndefined();
  });

  it('resumes when a callback notices buffering before the waiting event', async () => {
    const handle = worker();
    const view = runtime(vi.fn<typeof cameraTracker>().mockResolvedValue(handle));
    await view.play();
    view.media.ready = 1;
    view.frame(0.083);
    expect(handle.detect).not.toHaveBeenCalled();
    expect(view.queued.size).toBe(0);
    view.media.ready = 4;
    await view.play();
    view.frame(0.125);
    await settled();
    expect(handle.detect.mock.calls).toEqual([[126, true]]);
    expect(view.state.mock.lastCall?.[0].status).toBe('tracking');
  });

  it('hides missing data immediately, reacquires with fresh coordinates, and expires a frozen feed', async () => {
    vi.useFakeTimers();
    const handle = worker();
    handle.detect.mockResolvedValueOnce(observed).mockResolvedValueOnce(missing);
    const discontinuity = points.map((point) => ({ ...point, x: point.x + 0.002 }));
    handle.detect.mockResolvedValueOnce({ ...observed, points: discontinuity, cut: true });
    const view = runtime(vi.fn<typeof cameraTracker>().mockResolvedValue(handle));
    await view.play();
    view.frame(0.1);
    await settled();
    expect(view.state.mock.lastCall?.[0].status).toBe('tracking');
    view.frame(0.14);
    await settled();
    expect(view.state.mock.lastCall?.[0]).toMatchObject({ status: 'missing', frame: undefined });
    view.frame(0.18);
    await settled();
    expect(view.state.mock.lastCall?.[0].frame?.face).toEqual(discontinuity);
    vi.advanceTimersByTime(221);
    expect(view.state.mock.lastCall?.[0]).toMatchObject({ status: 'loading', frame: undefined });
  });

  it('does not silently display a distant face after losing the tracked position', async () => {
    const handle = worker();
    const displaced = points.map((point) => ({ ...point, x: point.x + 0.32 }));
    handle.detect
      .mockResolvedValueOnce(observed)
      .mockResolvedValueOnce(missing)
      .mockResolvedValueOnce({ ...observed, points: displaced });
    const view = runtime(vi.fn<typeof cameraTracker>().mockResolvedValue(handle));
    await view.play();
    view.frame(0.1);
    await settled();
    expect(view.state.mock.lastCall?.[0].status).toBe('tracking');
    view.frame(0.14);
    await settled();
    expect(view.state.mock.lastCall?.[0].status).toBe('missing');
    view.frame(0.18);
    await settled();
    expect(view.state.mock.lastCall?.[0]).toMatchObject({
      status: 'interrupted',
      frame: undefined,
    });
  });

  it('accepts a nearby abrupt head move and automatically resumes after a brief occlusion', async () => {
    const handle = worker();
    const displaced = points.map((point) => ({ ...point, x: point.x + 0.05 }));
    const near = { ...observed, points: displaced };
    handle.detect
      .mockResolvedValueOnce(observed)
      .mockResolvedValueOnce(near)
      .mockResolvedValueOnce(missing)
      .mockResolvedValueOnce(near);
    const view = runtime(vi.fn<typeof cameraTracker>().mockResolvedValue(handle));
    await view.play();
    for (const [time, status] of [
      [0.1, 'tracking'],
      [0.14, 'tracking'],
      [0.18, 'missing'],
      [0.26, 'tracking'],
    ] as const) {
      view.frame(time);
      await settled();
      expect(view.state.mock.lastCall?.[0].status).toBe(status);
    }
    expect(view.open.mock.calls[0][1].strictSingleFace).toBe(false);
  });

  it('holds a strict multi-face interruption until the viewer explicitly re-arms', async () => {
    const handle = worker();
    const displaced = points.map((point) => ({ ...point, x: point.x + 0.32 }));
    const newFace = { ...observed, faceCount: 1, points: displaced };
    const ambiguous = { ...observed, faceCount: 2 };
    handle.detect
      .mockResolvedValueOnce(observed)
      .mockResolvedValueOnce(ambiguous)
      .mockResolvedValue(newFace);
    const view = runtime(vi.fn<typeof cameraTracker>().mockResolvedValue(handle), true);
    await view.play();
    expect(view.open.mock.calls[0][1].strictSingleFace).toBe(true);
    for (const [time, status] of [
      [0.1, 'tracking'],
      [0.14, 'ambiguous'],
      [0.18, 'interrupted'],
      [0.22, 'interrupted'],
    ] as const) {
      view.frame(time);
      await settled();
      expect(view.state.mock.lastCall?.[0].status).toBe(status);
      if (status !== 'tracking') expect(view.state.mock.lastCall?.[0].frame).toBeUndefined();
    }
    view.reacquire();
    view.frame(0.26);
    await settled();
    expect(handle.detect.mock.lastCall).toEqual([261, true]);
    expect(view.state.mock.lastCall?.[0]).toMatchObject({
      status: 'tracking',
      frame: { mediaTime: 0.26, face: displaced },
    });
  });

  it('starts fresh at a broad image-change boundary and at an explicit seek', async () => {
    const handle = worker();
    const displaced = points.map((point) => ({ ...point, x: point.x + 0.32 }));
    handle.detect
      .mockResolvedValueOnce(observed)
      .mockResolvedValueOnce({ ...observed, points: displaced, cut: true })
      .mockResolvedValue(observed);
    const view = runtime(vi.fn<typeof cameraTracker>().mockResolvedValue(handle));
    await view.play();
    view.frame(0.1);
    await settled();
    view.frame(0.14);
    await settled();
    expect(view.state.mock.lastCall?.[0]).toMatchObject({
      status: 'tracking',
      frame: { face: displaced },
    });
    view.frame(0.18);
    await settled();
    expect(view.state.mock.lastCall?.[0].status).toBe('interrupted');
    view.event('seeking');
    view.event('seeked');
    view.frame(0.112);
    await settled();
    expect(view.state.mock.lastCall?.[0]).toMatchObject({
      status: 'tracking',
      frame: { face: points },
    });
  });

  it('registers a cut even when that frame is too old to paint', async () => {
    const handle = worker();
    const displaced = points.map((point) => ({ ...point, x: point.x + 0.32 }));
    const firstNew = deferred<Detection>();
    handle.detect
      .mockResolvedValueOnce(observed)
      .mockReturnValueOnce(firstNew.promise)
      .mockResolvedValue({ ...observed, points: displaced });
    const view = runtime(vi.fn<typeof cameraTracker>().mockResolvedValue(handle));
    await view.play();
    view.frame(0.1);
    await settled();
    view.frame(0.14);
    view.frame(0.42);
    firstNew.resolve({ ...observed, points: displaced, cut: true });
    await settled();
    expect(view.state.mock.lastCall?.[0]).toMatchObject({ status: 'loading', frame: undefined });
    view.frame(0.46);
    await settled();
    expect(view.state.mock.lastCall?.[0]).toMatchObject({
      status: 'tracking',
      frame: { mediaTime: 0.46, face: displaced },
    });
  });

  it('remembers a delayed multi-face observation without painting old landmarks', async () => {
    const handle = worker();
    const unresolved = deferred<Detection>();
    handle.detect.mockResolvedValueOnce(observed).mockReturnValueOnce(unresolved.promise);
    const view = runtime(vi.fn<typeof cameraTracker>().mockResolvedValue(handle), true);
    await view.play();
    view.frame(0.1);
    await settled();
    view.frame(0.14);
    view.frame(0.42);
    unresolved.resolve({ ...observed, faceCount: 2 });
    await settled();
    expect(view.state.mock.lastCall?.[0]).toMatchObject({
      status: 'interrupted',
      frame: undefined,
    });
    view.frame(0.46);
    await settled();
    expect(view.state.mock.lastCall?.[0]).toMatchObject({
      status: 'interrupted',
      frame: undefined,
    });
  });

  it('releases hidden warm-up results and can reopen automatically on return', async () => {
    const pending = deferred<Tracker>();
    const hiddenWorker = worker();
    const visibleWorker = worker();
    const open = vi
      .fn<typeof cameraTracker>()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(visibleWorker);
    const view = runtime(open);
    await view.play();
    view.media.hidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(open.mock.calls[0][2].aborted).toBe(true);
    pending.resolve(hiddenWorker);
    await settled();
    expect(hiddenWorker.close).toHaveBeenCalledOnce();
    expect(hiddenWorker.detect).not.toHaveBeenCalled();
    expect(view.queued.size).toBe(0);
    view.media.hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    await settled();
    view.frame(2);
    await settled();
    expect(visibleWorker.detect.mock.calls).toEqual([[2001, true]]);
    view.stop();
    expect(visibleWorker.close).toHaveBeenCalledOnce();
  });

  it('retries failed GPU inference on a CPU worker, never on a stale bitmap', async () => {
    const gpu = worker();
    gpu.detect.mockRejectedValueOnce(Error('GL'));
    const cpu = worker(false);
    const open = vi
      .fn<typeof cameraTracker>()
      .mockResolvedValueOnce(gpu)
      .mockResolvedValueOnce(cpu);
    const view = runtime(open);
    await view.play();
    view.frame(0.1);
    await settled();
    expect(gpu.close).toHaveBeenCalledOnce();
    expect(open.mock.calls[1][1].accelerated).toBe(false);
    expect(cpu.detect).not.toHaveBeenCalled();
    view.frame(0.233);
    await settled();
    expect(cpu.detect.mock.calls).toEqual([[234, true]]);
    expect(view.state.mock.lastCall?.[0].frame?.mediaTime).toBe(0.233);
  });
});
