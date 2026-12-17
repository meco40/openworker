import { calibrate, frameMs, type Motion } from './model';

export const cameraFrameLimit = 120;
export const cameraDurationMs = cameraFrameLimit * frameMs;

type Category = {
  categoryName: string;
  score: number;
};

type Landmark = {
  x: number;
  z: number;
  visibility?: number;
};

type FaceResult = {
  facialTransformationMatrixes: ReadonlyArray<{
    data: ArrayLike<number>;
  }>;
  faceBlendshapes: ReadonlyArray<{
    categories: readonly Category[];
  }>;
};

type PoseResult = {
  worldLandmarks: ReadonlyArray<readonly Landmark[]>;
};

function shoulderYaw(pose: PoseResult): number {
  const left = pose.worldLandmarks[0]?.[11];
  const right = pose.worldLandmarks[0]?.[12];

  if (!left || !right || (left.visibility ?? 0) < 0.6 || (right.visibility ?? 0) < 0.6) {
    return 0;
  }

  const dx = left.x - right.x;
  const dz = left.z - right.z;

  if (!Number.isFinite(dx) || !Number.isFinite(dz) || dx < 0.1) return 0;

  return Math.atan2(dz, dx);
}

export function mapCameraMotion(
  face: FaceResult,
  pose: PoseResult | undefined,
  compensateShoulders: boolean,
): Motion | undefined {
  const matrix = face.facialTransformationMatrixes[0]?.data;
  const categories = face.faceBlendshapes[0]?.categories;

  if (!matrix || matrix.length !== 16 || !categories?.length) return undefined;

  // Die dritte Spalte der MediaPipe-Matrix beschreibt die Blickrichtung.
  const x = matrix[8]!;
  const y = matrix[9]!;
  const z = matrix[10]!;

  if (![x, y, z].every(Number.isFinite) || z <= 0) return undefined;

  const scores = new Map(categories.map(({ categoryName, score }) => [categoryName, score]));

  const jaw = scores.get('jawOpen');
  const blinkLeft = scores.get('eyeBlinkLeft');
  const blinkRight = scores.get('eyeBlinkRight');
  const smileLeft = scores.get('mouthSmileLeft');
  const smileRight = scores.get('mouthSmileRight');

  if (
    jaw === undefined ||
    blinkLeft === undefined ||
    blinkRight === undefined ||
    smileLeft === undefined ||
    smileRight === undefined ||
    ![jaw, blinkLeft, blinkRight, smileLeft, smileRight].every(Number.isFinite)
  ) {
    return undefined;
  }

  const correction = compensateShoulders && pose ? shoulderYaw(pose) : 0;

  return calibrate(
    {
      yaw: Math.atan2(x, z) - correction,
      pitch: Math.atan2(-y, Math.hypot(x, z)),
      jaw,
      blink: (blinkLeft + blinkRight) / 2,
      smile: (smileLeft + smileRight) / 2,
    },
    1,
  );
}

export function createMotionFilter() {
  let previous: Motion | undefined;
  let previousMs = -Infinity;

  return (motion: Motion, timestampMs: number): Motion | undefined => {
    if (
      !Number.isFinite(timestampMs) ||
      timestampMs <= previousMs ||
      !Object.values(motion).every(Number.isFinite)
    ) {
      return undefined;
    }

    const current = calibrate(motion, 1);
    const elapsed = timestampMs - previousMs;
    previousMs = timestampMs;

    // Nach längeren Erkennungslücken keine alte Bewegung einmischen.
    if (!previous || elapsed > frameMs * 3) {
      previous = current;
      return { ...current };
    }

    const last = previous;

    function smooth(key: keyof Motion, timeConstant: number, deadband: number) {
      const delta = current[key] - last[key];
      if (Math.abs(delta) < deadband) return last[key];

      const alpha = 1 - Math.exp(-elapsed / timeConstant);
      return last[key] + alpha * delta;
    }

    previous = calibrate(
      {
        yaw: smooth('yaw', 110, 0.006),
        pitch: smooth('pitch', 110, 0.006),
        jaw: smooth('jaw', 65, 0.015),
        blink: smooth('blink', 30, 0.02),
        smile: smooth('smile', 90, 0.015),
      },
      1,
    );

    return { ...previous };
  };
}
