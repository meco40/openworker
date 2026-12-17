import { describe, expect, it, vi } from 'vitest';
import {
  faceRegion,
  paintEvidence,
  sampleSourceFrame,
  summarizeSourceSamples,
  type SourcePixels,
} from '@/modules/creator/datasetSignals';
import {
  inspectAvReferences,
  inspectTrackTiming,
  observePresentation,
  videoTimestamp,
} from '@/modules/creator/sourceTiming';
import type { Point } from '@/modules/master/training/surface';
import mesh from '@/modules/master/avatar/portrait6Mesh.json';

const face: Point[] = Array.from({ length: 468 }, (_, i) => ({
  x: mesh.xyz[3 * i] / 1024,
  y: mesh.xyz[3 * i + 1] / 920,
  visibility: 0,
}));

function plane(
  pixel: (x: number, y: number) => number,
  scope: SourcePixels['scope'] = 'face',
): SourcePixels {
  const width = 64,
    height = 64;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      rgba.fill(pixel(x, y), (y * width + x) * 4, (y * width + x) * 4 + 3);
      rgba[(y * width + x) * 4 + 3] = 255;
    }
  return { scope, width, height, rgba };
}

const bar = (x: number) => (Math.floor(x / 8) % 2 ? 210 : 45);
const softened = (x: number) =>
  [-3, -2, -1, 0, 1, 2, 3].reduce((sum, d) => sum + bar(x + d), 0) / 7;

function sample(
  source: {
    face?: Point[];
    time?: number;
    faceCount?: number;
    yaw?: number;
    sceneReset?: boolean;
    pixels?: SourcePixels;
  } = {},
) {
  return sampleSourceFrame({
    width: 1024,
    height: 920,
    face,
    ...source,
    time: videoTimestamp(source.time ?? 0, source.time),
  });
}

describe('Creator source evidence', () => {
  it('distinguishes under/over-range luma from a small contrast and relative detail', () => {
    const low = paintEvidence(plane(() => 5))!;
    const high = paintEvidence(plane(() => 252))!;
    const sharp = paintEvidence(plane(bar))!;
    const defocused = paintEvidence(plane(softened))!;
    expect(low.luma).toEqual({ p05: 5, median: 5, p95: 5, nearBlack: 1, nearWhite: 0 });
    expect(high.luma.nearWhite).toBe(1);
    expect(low.relativeDetail).toBeUndefined();
    expect(paintEvidence(plane(bar, 'frame'))?.relativeDetail).toBeUndefined();
    expect(defocused.relativeDetail).toBeLessThan(sharp.relativeDetail!);
    expect(paintEvidence({ ...plane(bar), width: 0 })).toBeUndefined();
  });

  it('names directly observed coverage and warns about crop, ambiguity and gaps without inferring identity or mood', () => {
    const cropped = face.map((p, i) => (i === 33 ? { ...p, x: -0.04 } : p));
    const one = sample({ time: 0, yaw: 25, pixels: plane(bar) });
    const two = sample({ time: 0, face: cropped, yaw: -25, sceneReset: true });
    const three = sample({ time: 0.083, faceCount: 2, pixels: plane(bar, 'frame') });
    const four = sample({ face: [], pixels: plane(() => 252, 'frame') });
    expect(one).toMatchObject({
      face: 'observed',
      view: 'right',
      mouthWidthPx: expect.any(Number),
    });
    expect(two).toMatchObject({ face: 'critical-crop', view: 'left', sceneReset: true });
    expect(three.face).toBe('ambiguous');
    expect(four.face).toBe('not-observed');
    expect(faceRegion({ face, faceCount: 2 })).toBeUndefined();
    expect(summarizeSourceSamples([one, two, three, four])).toMatchObject({
      samples: 4,
      timing: { observed: 3, requested: 1, duplicateTimestamps: 1 },
      coverage: {
        right: 1,
        left: 1,
        center: 0,
        ambiguous: 1,
        criticalCrop: 1,
        faceNotObserved: 1,
        sceneResets: 1,
      },
      faceLuma: { samples: 1, highlightedSamples: 0 },
      detail: { samples: 1 },
    });
  });
});

describe('Creator video/audio timestamp provenance', () => {
  it('does not equate identical track starts and lengths with a visible and audible source event', () => {
    expect(
      inspectTrackTiming(
        { startSeconds: 0, durationSeconds: 2 },
        { startSeconds: 0, durationSeconds: 2 },
      ),
    ).toEqual({ basis: 'container', startDeltaMs: 0, durationDeltaMs: 0 });
    const sameLengthButShifted = [
      { video: videoTimestamp(0.5, 0.5), audioSeconds: 0.625, uncertaintyMs: 21 },
      {
        video: { seconds: 1.5, basis: 'container' as const },
        audioSeconds: 1.628,
        uncertaintyMs: 21,
      },
    ];
    expect(inspectAvReferences(sameLengthButShifted)).toEqual({
      basis: 'reference-events',
      samples: [
        { atSeconds: 0.5, offsetMs: 125, uncertaintyMs: 21 },
        { atSeconds: 1.5, offsetMs: 128, uncertaintyMs: 21 },
      ],
    });
    expect(
      inspectAvReferences([{ ...sameLengthButShifted[0], video: videoTimestamp(0.5) }]).basis,
    ).toBe('out-of-scope');
    expect(inspectAvReferences(sameLengthButShifted.slice().reverse()).samples).toEqual([]);
    expect(inspectAvReferences([]).basis).toBe('out-of-scope');
    expect(
      inspectTrackTiming({ durationSeconds: 2 }, { durationSeconds: 2.038 }).startDeltaMs,
    ).toBeUndefined();
    expect(inspectTrackTiming({ startSeconds: -0.021 }, { startSeconds: 0 }).startDeltaMs).toBe(21);
  });

  it('records an actual paused presentation only for a fresh observation of that seek', () => {
    let next: ((now: number, frame: VideoFrameCallbackMetadata) => void) | undefined;
    let id = 0;
    const source = {
      seeking: false,
      paused: true,
      currentTime: 0,
      requestVideoFrameCallback: (callback: typeof next) => {
        next = callback;
        return ++id;
      },
      cancelVideoFrameCallback: vi.fn<(id: number) => void>(),
    };
    const callback = (mediaTime: number) => next?.(0, { mediaTime } as VideoFrameCallbackMetadata);
    const controller = new AbortController();
    const clock = observePresentation(source as unknown as HTMLVideoElement, controller.signal);
    callback(0);
    expect(clock.read(0, 0.004)).toEqual({ seconds: 0, basis: 'presented' });
    const ticket = clock.ticket();
    source.currentTime = 0.168;
    expect(clock.read(ticket, 0.168)).toEqual({ seconds: 0.168, basis: 'requested' });
    source.seeking = true;
    callback(0.166667);
    expect(clock.read(ticket, 0.168).basis).toBe('requested');
    source.seeking = false;
    callback(0.166667);
    expect(clock.read(ticket, 0.168)).toEqual({ seconds: 0.166667, basis: 'presented' });
    source.currentTime = 0.171;
    expect(clock.read(clock.ticket(), 0.171).basis).toBe('requested');
    controller.abort();
    expect(source.cancelVideoFrameCallback).toHaveBeenCalledOnce();
    expect(clock.read(ticket, 0.168).basis).toBe('requested');
  });
});
