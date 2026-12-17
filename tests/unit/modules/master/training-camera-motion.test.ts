import { describe, expect, it } from 'vitest';

import {
  cameraDurationMs,
  cameraFrameLimit,
  createMotionFilter,
  mapCameraMotion,
} from '@/modules/master/training/cameraMotion';
import { frameMs, neutral } from '@/modules/master/training/model';

function face(yaw = 0, pitch = 0) {
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);

  return {
    facialTransformationMatrixes: [
      {
        data: [cy, 0, -sy, 0, sy * sp, cp, cy * sp, 0, sy * cp, -sp, cy * cp, 0, 0, 0, 0, 1],
      },
    ],
    faceBlendshapes: [
      {
        categories: [
          { categoryName: 'jawOpen', score: 0.65 },
          { categoryName: 'eyeBlinkLeft', score: 0.8 },
          { categoryName: 'eyeBlinkRight', score: 0.4 },
          { categoryName: 'mouthSmileLeft', score: 0.3 },
          { categoryName: 'mouthSmileRight', score: 0.7 },
          { categoryName: 'browInnerUp', score: 1 },
        ],
      },
    ],
  };
}

function pose(yaw = 0, visibility = 1) {
  const points = Array.from({ length: 33 }, () => ({
    x: 0,
    z: 0,
    visibility,
  }));

  points[11] = { x: 0.2, z: 0.2 * Math.tan(yaw), visibility };
  points[12] = { x: -0.2, z: -0.2 * Math.tan(yaw), visibility };

  return { worldLandmarks: [points] };
}

describe('Master camera motion mapping', () => {
  it('maps head rotation and bilateral expressions to exactly five channels', () => {
    const motion = mapCameraMotion(face(0.18, -0.12), pose(), false)!;

    expect(Object.keys(motion).sort()).toEqual(['blink', 'jaw', 'pitch', 'smile', 'yaw']);
    expect(motion.yaw).toBeCloseTo(0.18);
    expect(motion.pitch).toBeCloseTo(-0.12);
    expect(motion.jaw).toBeCloseTo(0.65);
    expect(motion.blink).toBeCloseTo(0.6);
    expect(motion.smile).toBeCloseTo(0.5);
  });

  it('preserves neutral head rotation', () => {
    const motion = mapCameraMotion(face(), pose(), false)!;

    expect(motion.yaw).toBeCloseTo(0);
    expect(motion.pitch).toBeCloseTo(0);
  });

  it('subtracts shoulder rotation only when enabled', () => {
    const source = face(0.24, 0.1);
    const shoulders = pose(0.15);

    expect(mapCameraMotion(source, shoulders, false)?.yaw).toBeCloseTo(0.24);
    expect(mapCameraMotion(source, shoulders, true)?.yaw).toBeCloseTo(0.09);
    expect(mapCameraMotion(source, shoulders, true)?.pitch).toBeCloseTo(0.1);
  });

  it('ignores missing, unreliable or invalid shoulders', () => {
    const source = face(-0.16);
    const invalid = pose(0.2);

    invalid.worldLandmarks[0]![11]!.z = Number.NaN;

    expect(mapCameraMotion(source, { worldLandmarks: [] }, true)?.yaw).toBeCloseTo(-0.16);
    expect(mapCameraMotion(source, pose(0.2, 0.2), true)?.yaw).toBeCloseTo(-0.16);
    expect(mapCameraMotion(source, invalid, true)?.yaw).toBeCloseTo(-0.16);
  });

  it('clamps head angles and expression scores to the existing Motion contract', () => {
    const source = face(0.8, -0.7);
    const categories = source.faceBlendshapes[0]!.categories;

    categories[0]!.score = 1.5;
    categories[1]!.score = -0.5;
    categories[2]!.score = -0.5;
    categories[3]!.score = 1.5;
    categories[4]!.score = 1.5;

    expect(mapCameraMotion(source, pose(), false)).toEqual({
      yaw: 0.3,
      pitch: -0.3,
      jaw: 1,
      blink: 0,
      smile: 1,
    });
  });

  it('rejects missing faces, incomplete expressions and malformed matrices', () => {
    const missingFace = face();
    missingFace.facialTransformationMatrixes = [];

    const missingExpression = face();
    missingExpression.faceBlendshapes[0]!.categories.shift();

    const shortMatrix = face();
    shortMatrix.facialTransformationMatrixes[0]!.data = [1, 0, 0];

    const invalidMatrix = face();
    invalidMatrix.facialTransformationMatrixes[0]!.data[8] = Number.NaN;

    const invalidScore = face();
    invalidScore.faceBlendshapes[0]!.categories[0]!.score = Infinity;

    for (const source of [
      missingFace,
      missingExpression,
      shortMatrix,
      invalidMatrix,
      invalidScore,
    ]) {
      expect(mapCameraMotion(source, pose(), false)).toBeUndefined();
    }
  });

  it('does not expose landmarks, matrices or additional blendshapes', () => {
    const motion = mapCameraMotion(face(), pose(), true)!;

    expect(Object.keys(motion)).toHaveLength(5);
    expect(Object.values(motion).every(Number.isFinite)).toBe(true);
    expect(JSON.stringify(motion)).not.toContain('landmark');
    expect(JSON.stringify(motion)).not.toContain('browInnerUp');
  });
});

describe('Master camera motion filter', () => {
  it('uses the existing clip timebase and frame limit', () => {
    expect(frameMs).toBe(100);
    expect(cameraFrameLimit).toBe(120);
    expect(cameraDurationMs).toBe(12_000);
  });

  it('suppresses small tracking fluctuations', () => {
    const filter = createMotionFilter();

    filter(neutral, 100);

    expect(
      filter(
        {
          yaw: 0.003,
          pitch: -0.004,
          jaw: 0.01,
          blink: 0.01,
          smile: 0.01,
        },
        200,
      ),
    ).toEqual(neutral);
  });

  it('smooths movement while preserving short blinks', () => {
    const filter = createMotionFilter();

    filter(neutral, 0);

    const motion = filter({ yaw: 0.3, pitch: -0.3, jaw: 1, blink: 1, smile: 1 }, 100)!;

    expect(motion.yaw).toBeGreaterThan(0);
    expect(motion.yaw).toBeLessThan(0.3);
    expect(motion.pitch).toBeCloseTo(-motion.yaw);
    expect(motion.jaw).toBeGreaterThan(0);
    expect(motion.jaw).toBeLessThan(1);
    expect(motion.blink).toBeGreaterThan(0.95);
    expect(motion.blink).toBeGreaterThan(motion.smile);
  });

  it('rejects duplicate, backwards and invalid timestamps without changing state', () => {
    const filter = createMotionFilter();
    const reference = createMotionFilter();
    const movement = { ...neutral, yaw: 0.25 };

    filter(neutral, 100);
    reference(neutral, 100);

    expect(filter(movement, 100)).toBeUndefined();
    expect(filter(movement, 50)).toBeUndefined();
    expect(filter(movement, Number.NaN)).toBeUndefined();
    expect(filter({ ...movement, jaw: Infinity }, 150)).toBeUndefined();

    expect(filter(movement, 200)).toEqual(reference(movement, 200));
  });

  it('resets smoothing after extended tracking loss', () => {
    const filter = createMotionFilter();

    filter({ ...neutral, yaw: 0.3, smile: 1 }, 0);

    expect(filter(neutral, frameMs * 4)).toEqual(neutral);
  });

  it('keeps separate recordings independent and returns detached values', () => {
    const first = createMotionFilter();
    const second = createMotionFilter();

    const captured = first(neutral, 0)!;
    captured.yaw = 0.3;

    expect(first(neutral, 100)).toEqual(neutral);
    expect(second({ ...neutral, yaw: -0.2 }, 0)?.yaw).toBeCloseTo(-0.2);
  });

  it('clamps all channels even for the first sample', () => {
    const filter = createMotionFilter();

    expect(
      filter(
        {
          yaw: 5,
          pitch: -5,
          jaw: 2,
          blink: -1,
          smile: 4,
        },
        0,
      ),
    ).toEqual({
      yaw: 0.3,
      pitch: -0.3,
      jaw: 1,
      blink: 0,
      smile: 1,
    });
  });
});
