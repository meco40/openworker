import { liveMotion, type Calibration, type LivePose } from './liveMotion';
import type { FaceDetail } from './pairedCapture';
import { nativeCount, total, type Surface } from './surface';

type Measurement = { sample: number; xyz: number[]; detail: FaceDetail };
export type PoseFrame = { pose: LivePose; xyz: number[]; time: number; surface?: Surface };
export type MotionReplay = { frames: PoseFrame[]; aspect: number };

function numeric(values: number[], length: number) {
  return (
    Array.isArray(values) &&
    values.length === length &&
    values.every((v) => Number.isFinite(v) && Math.abs(v) < 10000)
  );
}

function coordinates(xyz: number[]) {
  return Array.from({ length: nativeCount }, (_, i) => ({
    x: xyz[i * 3],
    y: xyz[i * 3 + 1],
    z: xyz[i * 3 + 2],
  }));
}

// Replay uses measurements only, never the microphone samples or a video.
export async function motionReplay(blob: Blob): Promise<MotionReplay> {
  const invalid = new Error('Kein gültiger Datensatz aus dem Live-Studio.');
  if (blob.size > 128 * 1024 * 1024) throw invalid;
  const {
    version,
    frames,
    sampleRate,
    camera,
  }: {
    version: number;
    frames: Measurement[];
    sampleRate: number;
    camera: { width: number; height: number; calibration?: Calibration };
  } = JSON.parse(await blob.text());
  if (
    version !== 2 ||
    sampleRate !== 16000 ||
    !Array.isArray(frames) ||
    frames.length < 2 ||
    frames.length > 2000
  )
    throw invalid;
  const aspect = camera.width / camera.height;
  if (!(aspect > 0.1 && aspect < 10)) throw invalid;
  const neutral = camera.calibration;
  if (
    neutral &&
    (!numeric(neutral.origin, 3) ||
      !numeric(neutral.center, 3) ||
      !numeric(neutral.aperture, 2) ||
      (neutral.rest !== undefined && !numeric(neutral.rest, nativeCount * 2)) ||
      !Number.isFinite(neutral.restWidth) ||
      !numeric(Object.values(neutral.neutral), 52))
  )
    throw invalid;
  let baseline = neutral;
  const calibrate = liveMotion((value) => {
    baseline = value;
  });
  const output: PoseFrame[] = [];
  let last = -1;
  for (const { sample, xyz, detail } of frames) {
    if (
      !Number.isInteger(sample) ||
      sample <= last ||
      sample > sampleRate * 31 ||
      !numeric(xyz, 1434) ||
      !numeric(detail.matrix, 16) ||
      (detail.surface !== undefined &&
        (!numeric(detail.surface.xyc, (total - nativeCount) * 3) ||
          detail.surface.xyc.some((v, i) => i % 3 === 2 && (v < 0 || v > 1)) ||
          (detail.surface.shoulders !== undefined && !numeric(detail.surface.shoulders, 4)))) ||
      !numeric(Object.values(detail.scores), 52)
    )
      throw invalid;
    last = sample;
    if (!baseline) calibrate((sample * 1000) / sampleRate, detail, coordinates(xyz), aspect);
  }
  if (!baseline) throw invalid;
  const map = liveMotion(undefined, baseline);
  for (const { sample, xyz, detail } of frames) {
    const time = (sample * 1000) / sampleRate;
    const points = coordinates(xyz);
    const pose = map(time, detail, points, aspect);
    if (pose) output.push({ pose, xyz, time, surface: detail.surface });
  }
  if (output.length < 2) throw invalid;
  return { frames: output, aspect };
}
