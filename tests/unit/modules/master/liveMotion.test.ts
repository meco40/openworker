import { describe, expect, it } from 'vitest';
import { liveMotion } from '@/modules/master/training/liveMotion';
import { motionReplay } from '@/modules/master/training/motionReplay';
import { PairedSamples } from '@/modules/master/training/pairedCapture';

function setup() {
  const points = Array.from({ length: 478 }, () => ({ x: 0, y: 0, z: 0 }));
  points[33].x = 0.2;
  points[133].x = 0.3;
  points[263].x = 0.8;
  points[362].x = 0.7;
  points[145].y = points[374].y = 0.03;
  const matrix = Array.from({ length: 16 }, (_, i) => Number(i % 5 === 0));
  const scores: Record<string, number> = {
    jawOpen: 0,
    eyeBlinkLeft: 0.12,
    eyeBlinkRight: 0.08,
    browOuterUpRight: 0.1,
  };
  const map = liveMotion();
  const detect = (ms: number) => map(ms, { scores, matrix }, points, 1);
  return { points, matrix, scores, detect };
}

describe('Live Motion Studio', () => {
  it('uses the seam arc for a closed smile and follows translation without opening teeth', () => {
    const { points, scores, matrix, detect } = setup();
    points[61].x = 0.3;
    points[291].x = 0.7;
    for (let i = 0; i < 12; i++) detect(i * 20);
    points[13].y = points[14].y = 0.06;
    scores.mouthSmileLeft = scores.mouthSmileRight = 0.38;
    matrix[12] = 1.5;
    matrix[13] = -1;
    const x = detect(500)!;
    expect(x.lips[3]).toBeGreaterThan(0.8);
    expect(x.lips[2]).toBe(0);
    expect(x.offset[0]).toBeGreaterThan(10);
    expect(x.offset[1]).toBeLessThan(-5);
  });
  it('keeps gaze conjugate and filters small left/right lid disagreements', () => {
    const { points, scores, detect } = setup();
    for (let i = 0; i < 12; i++) detect(i * 20);
    scores.eyeLookOutLeft = 0.65;
    scores.eyeLookInRight = 0.38;
    scores.eyeLookDownRight = 0.45;
    scores.eyeLookDownLeft = 0.3;
    points[145].y = 0.017;
    points[374].y = 0.019;
    const x = detect(450)!;
    expect(x.gaze[0]).toBeCloseTo(x.gaze[2]);
    expect(x.gaze[1]).toBeGreaterThan(2);
    expect(x.lids[0]).toBeCloseTo(x.lids[1]);
  });
  it('replays the original calibration even when a recording begins mid-expression', async () => {
    const { points, matrix, scores } = setup();
    for (let i = 0; i < 48; i++) scores['channel' + i] = 0;
    const take = new PairedSamples({
      width: 720,
      height: 720,
      calibration: {
        neutral: { ...scores },
        aperture: [0.3, 0.3],
        center: [0, 0, 0],
        origin: [0, 0, 0],
        restWidth: 0,
      },
    });
    take.append(0, new Int16Array(16000));
    scores.jawOpen = 0.7;
    points[14].y = 0.13;
    take.frame(0.1, points, { scores, matrix });
    take.frame(0.2, points, { scores, matrix });
    const data = await motionReplay(take.finish(true)!);
    expect(data.frames.map((f) => f.time)).toEqual([100, 200]);
    expect(data.frames[0].pose.lips[0]).toBeGreaterThan(0.8);
    await expect(motionReplay(new Blob(['{}']))).rejects.toThrow('Kein gültiger Datensatz');
  });
  it('ignores blinks during calibration, then drives only the moving side', () => {
    const { detect, scores, points } = setup();
    scores.eyeBlinkLeft = 0.9;
    for (let i = 0; i < 15; i++) expect(detect(i * 30)).toBeUndefined();
    scores.eyeBlinkLeft = 0.12;
    for (let i = 0; i < 11; i++) expect(detect(500 + i * 30)).toBeUndefined();
    const neutral = detect(830)!;
    expect(neutral.lids).toEqual([0, 0]);
    expect(neutral.expression[0]).toBeCloseTo(0);
    points[145].y = 0.002;
    scores.browOuterUpRight = 0.95;
    scores.eyeLookOutLeft = 0.65;
    scores.mouthSmileLeft = 0.8;
    const pose = detect(930)!;
    expect(pose.lids[0]).toBeGreaterThan(0.95);
    expect(pose.lids[1]).toBe(0);
    expect(pose.expression[0]).toBeGreaterThan(7);
    expect(pose.expression[1]).toBe(0);
    expect(pose.gaze[2]).toBeGreaterThan(2);
    expect(pose.gaze[0]).toBeCloseTo(0);
    expect(pose.asymmetry[1]).toBeGreaterThan(2);
  });
  it('seals lips even with jawOpen, preserves rounding and limits head rotations', () => {
    const { detect, scores, points, matrix } = setup();
    for (let i = 0; i < 12; i++) detect(i * 30);
    points[14].y = 0.08;
    scores.jawOpen = 0.85;
    scores.mouthUpperUpRight = 0.8;
    matrix[8] = 0.9;
    const pose = detect(530)!;
    expect(pose.lips[0]).toBeGreaterThan(0.8);
    expect(pose.lips[2]).toBeGreaterThan(0.7);
    expect(pose.angles[0]).toBeGreaterThan(0.1);
    expect(pose.angles[0]).toBeLessThanOrEqual(0.225);
    points[14].y = 0;
    scores.mouthPucker = 0.75;
    const closed = detect(630)!;
    expect(closed.lips[0]).toBeLessThan(0.001);
    expect(closed.lips[1]).toBeGreaterThan(0.7);
    expect(closed.lips[2]).toBeLessThan(0.001);
  });
  it('exports version 2 frames only for complete synchronized detections', async () => {
    const { points, matrix } = setup();
    const take = new PairedSamples({ width: 1280, height: 720 });
    const scores = Object.fromEntries(Array.from({ length: 52 }, (_, i) => ['shape' + i, 0.4]));
    take.append(16000, new Int16Array(16000));
    take.frame(1.05, points);
    take.frame(1.1, points, { scores, matrix });
    take.frame(1.2, points, { scores: { ...scores, shape1: NaN }, matrix });
    take.frame(1.3, points, { scores, matrix: matrix.slice(1) });
    take.frame(1.4, points, { scores, matrix });
    const data = JSON.parse(await take.finish(true)!.text());
    expect(data.version).toBe(2);
    expect(data.camera).toEqual({ width: 1280, height: 720 });
    expect(data.frames.map((f: { sample: number }) => f.sample)).toEqual([1600, 6400]);
    expect(data.frames[0].detail).toEqual({ scores, matrix });
    expect(data.frames[0].xyz).toHaveLength(1434);
  });
});
