import { localTracker, type TrackingOptions, type Detection } from './localTracker';

async function backgroundTracker(
  video: HTMLVideoElement | ImageBitmap,
  options: TrackingOptions,
  signal: AbortSignal,
  resize?: ImageBitmapOptions,
) {
  const worker = new Worker(new URL('./tracking.worker.ts', import.meta.url));
  let rejectPending: ((reason: Error) => void) | undefined;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', close);
    worker.terminate();
    rejectPending?.(new Error('Erkennung beendet.'));
    rejectPending = undefined;
  }
  signal.addEventListener('abort', close, { once: true });

  // The capture loop awaits each result. Never queue stale video frames.
  function request<T>(message: unknown, transfer: Transferable[] = []) {
    return new Promise<T>((resolve, reject) => {
      signal.throwIfAborted();
      if (closed) throw new Error('Erkennung beendet.');
      if (rejectPending) throw new Error('Erkennung bereits aktiv.');
      rejectPending = reject;
      worker.onmessage = ({ data }) => {
        if (data === 'error') close();
        else {
          rejectPending = undefined;
          resolve(data);
        }
      };
      worker.onerror = worker.onmessageerror = close;
      try {
        worker.postMessage(message, transfer);
      } catch {
        close();
      }
    });
  }
  async function detect(time: number, reset = false) {
    signal.throwIfAborted();
    async function capture() {
      const image = await createImageBitmap(video, resize);
      try {
        return await request<Detection>({ image, time, ...(reset && { reset }) }, [image]);
      } finally {
        image.close();
      }
    }
    const result = capture();
    if (!options.clip) return result;
    // Bound a wedged bitmap capture or inference. A late capture is closed
    // and may not post to the terminated worker.
    let timeout: number | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timeout = window.setTimeout(() => {
        close();
        reject(Error('Zeitüberschreitung der Video-Erkennung.'));
      }, 10000);
    });
    try {
      return await Promise.race([result, expired]);
    } finally {
      clearTimeout(timeout);
    }
  }
  const timeout = window.setTimeout(close, 30000);
  try {
    await request(options);
    if (options.clip !== 'displayed') await detect(0);
    return { detect, close, accelerated: options.accelerated };
  } catch (error) {
    close();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export async function cameraTracker(
  video: HTMLVideoElement | ImageBitmap,
  options: TrackingOptions,
  signal: AbortSignal,
  resize?: ImageBitmapOptions,
) {
  signal.throwIfAborted();
  if (
    typeof Worker !== 'undefined' &&
    typeof OffscreenCanvas !== 'undefined' &&
    typeof createImageBitmap === 'function'
  ) {
    for (const accelerated of options.accelerated ? [true, false] : [false]) {
      try {
        return await backgroundTracker(video, { ...options, accelerated }, signal, resize);
      } catch {
        signal.throwIfAborted();
      }
    }
  }
  // Do not block playback on main-thread MediaPipe. The indexed scan may
  // fall back locally, but continuous display tracking requires a worker.
  if (options.clip === 'displayed') throw Error('Video-Erkennung im Hintergrund nicht verfügbar.');
  // Browsers without worker WebGL or transferable images can still record locally.
  const local = await localTracker({ ...options, accelerated: false }, signal);
  // Only Creator opts in. Keep live camera capture synchronous and avoid a
  // second full-resolution landmark pass when a large clip falls back to CPU.
  async function detect(time: number, reset = false): Promise<Detection> {
    signal.throwIfAborted();
    const image = resize ? await createImageBitmap(video, resize) : video;
    try {
      signal.throwIfAborted();
      return local.detectClip
        ? await local.detectClip(image, time, reset)
        : local.detect(image, time);
    } finally {
      if (image !== video) (image as ImageBitmap).close();
    }
  }
  try {
    await detect(0);
    signal.throwIfAborted();
    return {
      detect,
      close: local.close,
      accelerated: false,
    };
  } catch (error) {
    local.close();
    throw error;
  }
}
