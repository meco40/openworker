import { localTracker, type TrackingOptions } from './localTracker';

// TFLite writes this informational startup message to stderr. Route just
// that diagnostic to info in this dedicated worker. Preserve all errors.
const stderr = console.error.bind(console);
console.error = (...args: unknown[]) => {
  if (args.length === 1 && args[0] === 'INFO: Created TensorFlow Lite XNNPACK delegate for CPU.')
    console.info(args[0]);
  else stderr(...args);
};

let tracker: Awaited<ReturnType<typeof localTracker>>;

// Classic worker: MediaPipe loads the local WASM runtime via importScripts.
self.onmessage = async ({
  data,
}: MessageEvent<TrackingOptions | { image: ImageBitmap; time: number; reset?: boolean }>) => {
  try {
    if ('image' in data) {
      try {
        const result = tracker.detectClip
          ? await tracker.detectClip(data.image, data.time, !!data.reset)
          : tracker.detect(data.image, data.time);
        self.postMessage(result);
      } finally {
        data.image.close();
      }
    } else {
      tracker = await localTracker(data);
      self.postMessage('ready');
    }
  } catch {
    self.postMessage('error');
  }
};
