import { afterEach, describe, expect, it, vi } from 'vitest';
import { cameraTracker } from '@/modules/master/training/cameraTracker';
import { clipGapMs, sceneDiscontinuity } from '@/modules/master/training/clipBoundaries';

const options = {
  accelerated: true,
  compensate: false,
  withAudio: false,
  clip: 'displayed',
} as const;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Creator clip worker signals', () => {
  it('distinguishes an expected sparse analysis grid from a real timestamp jump', () => {
    expect(clipGapMs()).toBe(480);
    expect(clipGapMs(1000 / 24)).toBe(480);
    expect(clipGapMs(1200)).toBe(2400);
  });

  it('distinguishes a broad image jump from detector noise or a changed patch', () => {
    const previous = new Uint8ClampedArray(16 * 9 * 4).fill(70);
    const slight = new Uint8ClampedArray(previous).fill(100);
    const patch = new Uint8ClampedArray(previous).fill(230, 0, 4 * 16);
    const cut = new Uint8ClampedArray(previous).fill(205);
    expect(sceneDiscontinuity(previous, slight)).toBe(false);
    expect(sceneDiscontinuity(previous, patch)).toBe(false);
    expect(sceneDiscontinuity(previous, cut)).toBe(true);
    expect(sceneDiscontinuity(cut, previous)).toBe(true);
    expect(sceneDiscontinuity(previous, cut.slice(4))).toBe(false);
  });

  it('never sends an unpresented warm-up frame and bounds an unresponsive worker', async () => {
    vi.useFakeTimers();
    const messages = vi.fn<(message: unknown, transfer: Transferable[]) => void>();
    const terminate = vi.fn<() => void>();
    class Worker {
      onmessage?: (message: { data: unknown }) => void;
      postMessage(message: { time?: number }, transfer: Transferable[]) {
        messages(message, transfer);
        if (message.time === undefined) this.onmessage?.({ data: 'ready' });
      }
      terminate = terminate;
    }
    vi.stubGlobal('Worker', Worker);
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('window', globalThis);
    const close = vi.fn<() => void>();
    const bitmap = vi.fn<() => Promise<{ close: () => void }>>().mockResolvedValue({ close });
    vi.stubGlobal('createImageBitmap', bitmap);
    const tracker = await cameraTracker(
      {} as HTMLVideoElement,
      options,
      new AbortController().signal,
    );
    expect(messages).toHaveBeenCalledOnce();
    expect(bitmap).not.toHaveBeenCalled();
    const result = tracker.detect(101, true).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(10000);
    expect(await result).toMatchObject({ message: 'Zeitüberschreitung der Video-Erkennung.' });
    expect(messages).toHaveBeenLastCalledWith(
      {
        image: expect.any(Object),
        time: 101,
        reset: true,
      },
      expect.any(Array),
    );
    expect(terminate).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it('bounds a stuck bitmap and closes a late transfer without submitting it', async () => {
    vi.useFakeTimers();
    const terminate = vi.fn<() => void>();
    const messages = vi.fn<(message: unknown) => void>();
    class Worker {
      onmessage?: (message: { data: unknown }) => void;
      postMessage(message: unknown) {
        messages(message);
        this.onmessage?.({ data: 'ready' });
      }
      terminate = terminate;
    }
    vi.stubGlobal('Worker', Worker);
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('window', globalThis);
    const close = vi.fn<() => void>();
    let returnImage!: (image: { close: () => void }) => void;
    vi.stubGlobal(
      'createImageBitmap',
      () =>
        new Promise<{ close: () => void }>((resolve) => {
          returnImage = resolve;
        }),
    );
    const tracker = await cameraTracker(
      {} as HTMLVideoElement,
      options,
      new AbortController().signal,
    );
    const result = tracker.detect(2).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(10000);
    expect(await result).toMatchObject({ message: 'Zeitüberschreitung der Video-Erkennung.' });
    returnImage({ close });
    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toHaveBeenCalledOnce();
    expect(terminate).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
});
