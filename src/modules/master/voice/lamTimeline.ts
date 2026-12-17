// The audio clock runs at 24 kHz. Wav2ARKit expects mono 16 kHz, emits 30 Hz.
export const frameSamples = 800;
export const channels = 52;

// Polyphase low-pass FIR. The two possible fractional centres are 0 and 1/2.
const filters = [0, 0.5].map((phase) => {
  const taps = Array.from({ length: 25 }, (_, i) => {
    const x = i - 12 - phase;
    const omega = Math.PI * 0.61;
    return (x === 0 ? omega : Math.sin(omega * x) / x) * (0.5 + 0.5 * Math.cos((Math.PI * x) / 13));
  });
  const sum = taps.reduce((a, b) => a + b, 0);
  return taps.map((v) => v / sum / 32768);
});

export function audio16(pcm: Int16Array, start: number, count: number) {
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const center = start + Math.floor(i * 1.5);
    const taps = filters[i % 2];
    let value = 0;
    for (let k = 0; k < taps.length; k++) value += (pcm[center + k - 12] ?? 0) * taps[k];
    out[i] = value;
  }
  return out;
}

export function interpolateMouth(track: Float32Array, frame: number, dst: Float32Array) {
  const lo = Math.floor(frame);
  if (lo < 0 || (lo + 1) * channels > track.length || !Number.isFinite(track[lo * channels]))
    return false;
  const hi = Number.isFinite(track[(lo + 1) * channels]) ? lo + 1 : lo;
  dst.fill(0);
  // Only jaw and mouth. Eyes, brows and cheeks belong to the conversation.
  for (let i = 22; i <= 48; i++) {
    const a = track[lo * channels + i],
      b = track[hi * channels + i];
    dst[i] = Math.max(0, Math.min(1, a + (b - a) * (frame - lo)));
  }
  return true;
}
