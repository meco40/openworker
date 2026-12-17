import { OUTPUT_SAMPLE_RATE, speechEnvelope, speechReference } from '../voice/pcm/output';

// Inputs are log band energies relative to the speaker's own speech level.
// Every window is relative to the PCM playback clock. No microphone or
// future packet is needed because Hybrid schedules a complete utterance.
const bands = [220, 340, 480, 640, 820, 1030, 1300, 1630, 2050, 2600, 3300, 4200, 5400, 6850].map(
  (hz) => {
    const w = (2 * Math.PI * hz) / OUTPUT_SAMPLE_RATE;
    const alpha = Math.sin(w) / 6;
    return [alpha / (1 + alpha), (2 * Math.cos(w)) / (1 + alpha), (alpha - 1) / (1 + alpha)];
  },
);
const windows = [-0.065, 0.005, 0.065, 0.13];
export const featureCount = 1 + (bands.length + 1) * windows.length;
export const outputs = [0, 1, 2, 4] as const;
export type SpeechModel = { version: 1; weights: number[][]; enabled: boolean[] };
export type AcousticFrame = { x: number[]; gate: number };
const clamp = (v: number) => Math.max(0, Math.min(1, v));
export function acousticReader(pcm: Int16Array, reference = speechReference(pcm)) {
  return (time: number): AcousticFrame => {
    const x = [1];
    let peak = 0;
    for (const offset of windows) {
      const t = time + offset;
      const energy = speechEnvelope(pcm, t, reference);
      if (Math.abs(offset) < 0.1) peak = Math.max(peak, energy);
      x.push(energy);
      const first = Math.max(0, Math.round((t - 0.023) * OUTPUT_SAMPLE_RATE));
      const last = Math.min(pcm.length, Math.round((t + 0.023) * OUTPUT_SAMPLE_RATE));
      for (const [gain, a, b] of bands) {
        let prev = 0,
          older = 0,
          sum = 0;
        for (let j = first; j < last; j++) {
          const y = gain * (pcm[j] - (j >= 2 ? pcm[j - 2] : 0)) + a * prev + b * older;
          sum += y * y;
          older = prev;
          prev = y;
        }
        const rms = Math.sqrt(sum / Math.max(1, last - first)) / 32768;
        x.push(Math.log1p((40 * rms) / reference));
      }
    }
    return { x, gate: clamp(peak * 3) };
  };
}

export function estimate(weights: number[], frame: AcousticFrame) {
  let value = 0;
  for (let j = 0; j < weights.length; j++) value += frame.x[j] * weights[j];
  return clamp(value) * frame.gate;
}

export function driveSpeech(
  pose: number[],
  model: SpeechModel,
  frame: AcousticFrame,
  _marked = false,
  free = 1,
) {
  // Hybrid already encodes the local viseme in pose and the seal in free.
  // A mark elsewhere in the utterance must not switch predictors.
  const next = pose.slice();
  outputs.forEach((channel, k) => {
    if (!model.enabled[k]) return;
    const value = estimate(model.weights[k], frame) * free;
    if (channel === 0) {
      next[0] = value;
    } else {
      // Retain at least half the articulated shape without pinning zero channels.
      const shape = Math.min(free, Math.max(pose[channel] * 0.5, value));
      next[channel] = channel === 2 ? Math.min(shape, next[0] * 2.2) : shape;
    }
  });
  if (model.enabled[0] && next[0] < 0.012) {
    next[0] = 0;
    next[2] = 0;
    next[5] = 0;
  }
  return next;
}

export function validModel(value: unknown): value is SpeechModel {
  const m = value as SpeechModel | null;
  return (
    m?.version === 1 &&
    Array.isArray(m.weights) &&
    m.weights.length === outputs.length &&
    m.weights.every(
      (row) =>
        Array.isArray(row) &&
        row.length === featureCount &&
        row.every((w) => Number.isFinite(w) && Math.abs(w) < 100),
    ) &&
    Array.isArray(m.enabled) &&
    m.enabled.length === outputs.length &&
    m.enabled.every((v) => typeof v === 'boolean') &&
    m.enabled.some(Boolean)
  );
}
export const speechKey = 'betaclaw.master.hybrid.speech.v1';
export const speechStorageKey = (scope = '') =>
  scope ? speechKey + ':' + encodeURIComponent(scope) : speechKey;
export function readSpeechModel(scope = '') {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(speechStorageKey(scope)) ?? 'null');
    if (validModel(value)) return value;
  } catch {
    /* Storage can be unavailable in private sessions. */
  }
}
export function storeSpeechModel(model?: SpeechModel, scope = '') {
  const key = speechStorageKey(scope);
  if (model) {
    if (!validModel(model)) throw Error('Ungültiges Sprachprofil');
    localStorage.setItem(key, JSON.stringify(model));
  } else localStorage.removeItem(key);
  window.dispatchEvent(new Event(key));
}
