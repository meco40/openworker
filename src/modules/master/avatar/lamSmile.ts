import { sampleKeys, sampleFrames } from './lamScanSample.ts';

export const smileDurationMs = sampleFrames[sampleFrames.length - 1][0] / 1000;

// The rig and its residual have distinct input ranges. Interpolate both
// on the recorded timeline. The camera still only sampled at 24 Hz.
export function sampleSmile(elapsedMs: number, weights: Record<string, number>) {
  if (elapsedMs < 0 || elapsedMs >= smileDurationMs) return null;
  const us = elapsedMs * 1000;
  let i = 1;
  while (sampleFrames[i][0] < us) i++;
  const a = sampleFrames[i - 1],
    b = sampleFrames[i];
  const phase = (us - a[0]) / (b[0] - a[0]);
  const amount = Math.min(1, elapsedMs / 180, (smileDurationMs - elapsedMs) / 240);
  function blend(j: number, key: string) {
    const target = (a[j] + phase * (b[j] - a[j])) / 10000;
    return (weights[key] ?? 0) * (1 - amount) + amount * target;
  }
  const drive = {
    mouthSmileLeft: blend(1, 'mouthSmileLeft'),
    mouthSmileRight: blend(2, 'mouthSmileRight'),
    browInnerUp: blend(3, 'browInnerUp'),
  };
  const previous: Record<string, number> = {};
  for (const [k, key] of sampleKeys.entries()) {
    previous[key] = weights[key] ?? 0;
    weights[key] = blend(k + 4, key);
  }
  return { drive, restore: () => Object.assign(weights, previous) };
}
