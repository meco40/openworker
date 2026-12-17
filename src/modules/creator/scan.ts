import { cameraTracker } from '../master/training/cameraTracker';
import { clipGapMs } from '../master/training/clipBoundaries';
import type { Detection } from '../master/training/localTracker';
import { liveMotion, scanCalibration, type LivePose } from '../master/training/liveMotion';
import type { Point } from '../master/training/surface';
import { analyzeVoice, type Take } from './training';
import { sampleTimes } from './project';
import { observePresentation } from './sourceTiming';
import {
  sampleSourceFrame,
  summarizeSourceSamples,
  type SourceFrameSignals,
  type SourceSignals,
} from './datasetSignals';

export type Frame = {
  time: number;
  // Only present for a correlated requestVideoFrameCallback observation.
  mediaTime?: number;
  tracking?: 'tracked' | 'acquired' | 'missing' | 'cut';
  face: Point[];
  body: Point[];
  outline: number[][];
  extra: number[];
  pose?: LivePose;
  yaw?: number;
  shoulders?: [number, number];
  neckGuide?: boolean;
  sourceSignal?: SourceFrameSignals;
};
export type Scan = {
  width: number;
  height: number;
  duration: number;
  frames: Frame[];
  thumbnail: string;
  take?: Take;
  sourceSignals?: SourceSignals;
  analysis?: {
    accelerated: boolean;
    width: number;
    height: number;
    elapsedMs: number;
  };
};
// FaceLandmarker has no per-point visibility score (the runtime returns 0).
export const inFrame = (p: Point) => p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1;
export const visible = (p?: Point) => !!p && (p.visibility ?? 1) >= 0.6 && inFrame(p);
const options = {
  accelerated: true,
  compensate: false,
  withAudio: false,
  detailed: true,
  wholeBody: true,
};

// Keep the full source for playback and export. The tracker consumes normalized
// coordinates; shrinking its working copy bounds masks and optical-flow buffers.
function raster(width: number, height: number) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1)
    throw Error('Keine gültige Bildgröße. Bitte die Quelldatei prüfen.');
  const scale = 1920 / Math.max(width, height);
  if (scale >= 1 || typeof createImageBitmap !== 'function') return;
  return {
    resizeWidth: Math.max(1, Math.round(width * scale)),
    resizeHeight: Math.max(1, Math.round(height * scale)),
    resizeQuality: 'high' as const,
  };
}

function frameReader(width: number, height: number, expectedStepMs = 0) {
  const maxGap = clipGapMs(expectedStepMs) / 1000;
  let origin: number[] | undefined;
  let previous = [0, 0];
  const segment: { frame: Frame; face: Point[]; detail: NonNullable<Detection['detail']> }[] = [];
  function finish() {
    if (!segment.length) return;
    const aspect = width / height;
    const map = liveMotion(undefined, scanCalibration(segment, aspect), 'raw');
    for (const { frame, face, detail } of segment) {
      const pose = map(frame.time * 1000, detail, face, aspect);
      if (pose) frame.pose = { ...pose, time: Infinity };
    }
    segment.length = 0;
  }
  let previousDetection = false;
  let lastTime: number | undefined;
  function read({ points, body, outline, detail, cut }: Detection, time: number): Frame {
    const detected = points?.length === 478;
    const reset = cut || !detected || (lastTime !== undefined && time - lastTime > maxGap);
    if (reset) {
      origin = undefined;
      previous = [0, 0];
    }
    const tracking = cut
      ? 'cut'
      : detected
        ? previousDetection && !reset
          ? 'tracked'
          : 'acquired'
        : 'missing';
    previousDetection = detected;
    lastTime = time;
    const frame: Frame = {
      time,
      tracking,
      face: points ?? [],
      body: body ?? [],
      outline,
      extra: detail?.surface?.xyc ?? [],
      neckGuide: time === 0 && !!detail?.surface?.shoulders,
    };
    // Reset the baseline if a shoulder leaves the image or turns edge-on.
    const span =
      body && visible(body[11]) && visible(body[12])
        ? (Math.abs(body[11].x - body[12].x) * width) / height
        : 0;
    if (body && span > 0.14) {
      const y = [body[12].y, body[11].y];
      origin ??= y;
      previous = y.map(
        (v, i) => previous[i] * 0.7 + Math.tanh(((origin![i] - v) * 10) / span) * 7.2,
      );
      frame.shoulders = [previous[0], previous[1]];
    } else {
      previous = [0, 0];
      origin = undefined;
    }
    if (reset || !detail) finish();
    if (detail && points?.length === 478) {
      const m = detail.matrix;
      segment.push({ frame, face: points, detail });
      frame.yaw = (Math.atan2(m[8], m[10]) * 180) / Math.PI;
    }
    return frame;
  }
  return { read, finish };
}
function thumb(source: ImageBitmap | HTMLVideoElement, width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const size = Math.min(width, height);
  canvas
    .getContext('2d')
    ?.drawImage(
      source,
      (width - size) / 2,
      Math.max(0, (height - size) * 0.15),
      size,
      size,
      0,
      0,
      128,
      128,
    );
  return canvas.toDataURL('image/jpeg', 0.84);
}
function waitFor(
  video: HTMLVideoElement,
  event: 'loadeddata' | 'seeked',
  signal: AbortSignal,
  start: () => void,
) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(failed, 15000);
    function cleanup() {
      clearTimeout(timer);
      signal.removeEventListener('abort', failed);
      video.removeEventListener('error', failed);
      video.removeEventListener(event, done);
    }
    function done() {
      cleanup();
      resolve();
    }
    function failed() {
      cleanup();
      reject(
        signal.aborted
          ? signal.reason
          : Error('Video nicht lesbar. Bitte MP4 mit H.264 oder WebM mit VP9 verwenden.'),
      );
    }
    signal.addEventListener('abort', failed);
    video.addEventListener('error', failed);
    video.addEventListener(event, done);
    try {
      start();
    } catch {
      failed();
    }
  });
}
export async function scan(
  file: File,
  url: string,
  signal: AbortSignal,
  progress: (value: number) => void,
  cachedTake?: Take,
): Promise<Scan> {
  signal.throwIfAborted();
  const started = performance.now();
  progress(0);
  if (file.type.startsWith('image/')) {
    const bitmap = await createImageBitmap(file).catch(() => {
      signal.throwIfAborted();
      throw Error('Bild nicht lesbar. Bitte JPEG, PNG oder WebP verwenden.');
    });
    try {
      signal.throwIfAborted();
      const { width, height } = bitmap;
      const resize = raster(width, height);
      progress(10);
      const tracker = await cameraTracker(bitmap, options, signal, resize);
      try {
        signal.throwIfAborted();
        progress(65);
        const detection = await tracker.detect(1);
        signal.throwIfAborted();
        const thumbnail = thumb(bitmap, width, height);
        const reader = frameReader(width, height);
        const frames = [reader.read(detection, 0)];
        reader.finish();
        progress(100);
        return {
          width,
          height,
          duration: 0,
          thumbnail,
          frames,
          analysis: {
            accelerated: tracker.accelerated,
            width: resize?.resizeWidth ?? width,
            height: resize?.resizeHeight ?? height,
            elapsedMs: performance.now() - started,
          },
        };
      } finally {
        tracker.close();
      }
    } finally {
      bitmap.close();
    }
  }
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  const clock = observePresentation(video, signal);
  try {
    await waitFor(video, 'loadeddata', signal, () => {
      video.src = url;
    });
    signal.throwIfAborted();
    const { videoWidth: width, videoHeight: height, duration } = video;
    const resize = raster(width, height);
    const times = sampleTimes(duration);
    const thumbnail = thumb(video, width, height);
    const expectedStepMs = times.length > 1 ? (times[1] - times[0]) * 1000 : 0;
    const reader = frameReader(width, height, expectedStepMs);
    progress(4);
    const tracker = await cameraTracker(
      video,
      { ...options, clip: 'indexed', expectedStepMs },
      signal,
      resize,
    );
    const frames: Frame[] = [];
    try {
      let percent = 8;
      progress(percent);
      for (const time of times) {
        signal.throwIfAborted();
        const ticket = frames.length ? clock.ticket() : 0;
        if (frames.length) {
          await waitFor(video, 'seeked', signal, () => {
            video.currentTime = time;
          });
          signal.throwIfAborted();
        }
        const detection = await tracker.detect(Math.round(time * 1000) + 1);
        signal.throwIfAborted();
        const stamp = await clock.afterSeek(ticket, time);
        signal.throwIfAborted();
        const frame = reader.read(detection, time);
        if (stamp.basis === 'presented') frame.mediaTime = stamp.seconds;
        frame.sourceSignal = sampleSourceFrame({
          face: frame.face,
          faceCount: detection.faceCount,
          yaw: frame.yaw,
          time: stamp,
          width,
          height,
          sceneReset: frame.tracking === 'cut',
        });
        frames.push(frame);
        const next = 8 + Math.floor((86 * frames.length) / times.length);
        if (next !== percent) {
          percent = next;
          progress(percent);
        }
      }
    } finally {
      // Free GPU and worker resources before decoding the entire audio track.
      tracker.close();
    }
    signal.throwIfAborted();
    reader.finish();
    progress(95);
    const analysisWidth = resize?.resizeWidth ?? width;
    // The same immutable file may need a new preview after cache eviction.
    // Keep the exact targets and audio rows used for training and comparison.
    const take =
      cachedTake && cachedTake.rows.length === frames.length
        ? cachedTake
        : await analyzeVoice(file, frames, analysisWidth, duration, signal);
    signal.throwIfAborted();
    progress(100);
    return {
      width,
      height,
      duration,
      frames,
      thumbnail,
      take,
      sourceSignals: summarizeSourceSamples(
        frames.flatMap((f) => (f.sourceSignal ? [f.sourceSignal] : [])),
      ),
      analysis: {
        accelerated: tracker.accelerated,
        width: analysisWidth,
        height: resize?.resizeHeight ?? height,
        elapsedMs: performance.now() - started,
      },
    };
  } finally {
    clock.close();
    video.removeAttribute('src');
    video.load();
  }
}
