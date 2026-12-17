import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cameraTracker } from '@/modules/master/training/cameraTracker';
import type { TrackingOptions } from '@/modules/master/training/localTracker';

const options = { accelerated: true, compensate: true, withAudio: false };
const video = {} as HTMLVideoElement;
type Send = (message: TrackingOptions | { time: number }) => void;

describe('Master camera tracking worker', () => {
  const workers: FakeWorker[] = [];
  const close = vi.fn<() => void>();

  class FakeWorker {
    onmessage?: (message: { data: unknown }) => void;
    terminate = vi.fn<() => void>();
    constructor() {
      workers.push(this);
    }
    postMessage = vi.fn<Send>((message) => {
      if ('time' in message) {
        this.onmessage?.({ data: { motion: { yaw: 0.1 } } });
      } else {
        this.onmessage?.({ data: message.accelerated ? 'error' : 'ready' });
      }
    });
  }

  beforeEach(() => {
    workers.length = 0;
    close.mockClear();
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('createImageBitmap', async () => ({ close }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('retries failed WebGL in a CPU worker, warms up before capture and releases images', async () => {
    const abort = new AbortController();
    const tracker = await cameraTracker(video, options, abort.signal);
    expect(tracker.accelerated).toBe(false);
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(workers[1].postMessage).toHaveBeenNthCalledWith(
      1,
      { ...options, accelerated: false },
      [],
    );
    expect(workers[1].postMessage).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ time: 0 }),
      expect.any(Array),
    );
    expect(await tracker.detect(500)).toEqual({ motion: { yaw: 0.1 } });
    expect(close).toHaveBeenCalledTimes(2);
    abort.abort();
    tracker.close();
    expect(workers[1].terminate).toHaveBeenCalledOnce();
  });

  it('cancels a pending initialization without reopening another tracker', async () => {
    vi.stubGlobal(
      'Worker',
      class extends FakeWorker {
        override postMessage = vi.fn<Send>();
      },
    );
    const abort = new AbortController();
    const result = cameraTracker(video, options, abort.signal);
    abort.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(workers).toHaveLength(1);
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });
});
