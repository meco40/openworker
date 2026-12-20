import { decodePcm16, MAX_OUTPUT_BYTES, OUTPUT_SAMPLE_RATE } from './pcm/output';
import type { SpeechMark } from '../types';

export function decodeWindowsSpeech(data: ArrayBuffer) {
  const view = new DataView(data);
  if (data.byteLength < 4) throw new Error('Ungültige lokale Sprachdaten');
  const count = view.getUint32(0, true);
  const offset = 4 + count * 4;
  if (
    count % 3 ||
    count > 48000 ||
    offset >= data.byteLength ||
    data.byteLength - offset > MAX_OUTPUT_BYTES
  )
    throw new Error('Ungültige lokale Sprachdaten');
  const pcm = decodePcm16(new Uint8Array(data, offset));
  const marks: SpeechMark[] = [];
  for (let i = 4; i < offset; i += 12) {
    const sample = view.getUint32(i, true);
    const length = view.getUint32(i + 4, true);
    const id = view.getUint32(i + 8, true);
    if (sample > pcm.length || length > pcm.length || id > 21)
      throw new Error('Ungültige Lautzeit');
    marks.push({ sample, length, id });
  }
  // Desktop SAPI callbacks can arrive out of order. Some two-part vowels
  // share an onset. Separate them only when their durations fill the slot.
  marks.sort((a, b) => a.sample - b.sample);
  for (let i = 1; i + 1 < marks.length; i++) {
    const a = marks[i - 1],
      b = marks[i];
    if (
      a.sample === b.sample &&
      vowel(a.id) &&
      vowel(b.id) &&
      a.id !== b.id &&
      Math.abs(marks[i + 1].sample - a.sample - a.length - b.length) <= OUTPUT_SAMPLE_RATE / 1000
    ) {
      b.sample += a.length;
    }
  }
  return { pcm, marks };
}

export async function windowsSpeech(
  lang: 'de' | 'en' | 'sarah',
  text: string,
  signal: AbortSignal,
) {
  if (process.env.NODE_ENV === 'production') throw Error('Lokale Stimme fehlt');
  const response = await fetch('/__rust/master-preview/voice-' + lang, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    body: text,
    redirect: 'error',
    cache: 'no-store',
    signal,
  });
  if (!response.ok || response.headers.get('content-type') !== 'application/octet-stream')
    throw new Error('Lokale Stimme fehlt');
  return decodeWindowsSpeech(await response.arrayBuffer());
}

const samplesPerMs = OUTPUT_SAMPLE_RATE / 1000;
const vowel = (id: number) => id >= 1 && id <= 11;
const rounded = (id: number) => id === 3 || id === 7 || id === 8 || id === 10;
// Jaw aperture at the beginning of each SAPI vowel, indexed by viseme ID.
const vowelOpening = [0, 0.19, 0.245, 0.207, 0.19, 0.155, 0.123, 0.126, 0.17, 0.235, 0.2, 0.235];
const smooth = (t: number) => {
  const u = Math.min(1, Math.max(0, t));
  return u * u * (3 - 2 * u);
};

// SAPI 21 = M/B/P, 18 = F/V. Keep the neural movement between contacts.
// Envelopes share the PCM clock so they survive a skipped render frame.
export function articulation(
  marks: SpeechMark[],
  sample: number,
  weights: Record<string, number>,
  energy = 0,
) {
  if (!marks.length) return;
  let closure = 0,
    teeth = 0,
    round = 0,
    wide = 0,
    narrow = 0,
    closeVowel = 0,
    hiss = 0,
    protrude = 0,
    voiced = 0,
    rest = 0,
    open = 0;
  for (let i = 0; i < marks.length; i++) {
    const mark = marks[i];
    const t = (sample - mark.sample) / samplesPerMs;
    if (t < -70) break;
    const duration = mark.length / samplesPerMs;
    if (t > duration + 55 || !duration) continue;
    const id = mark.id;
    if (id === 0) {
      if (duration >= 100) rest = Math.max(rest, smooth(Math.min(t / 65, (duration - t) / 70)));
      continue;
    }
    const previous = marks[i - 1]?.id ?? 0;
    const next = marks[i + 1]?.id ?? 0;
    if (id === 21) {
      // Seal through the middle of even a short consonant. Start releasing
      // sooner for a vowel than for another consonant.
      const attack = rounded(previous) ? 65 : 54;
      const release = next === 6 || next === 7 ? 54 : vowel(next) ? 38 : 50;
      // Short vowel–consonant–vowel runs need a full frame of contact even
      // when the adjacent vowels are both driving the jaw open.
      const betweenVowels = vowel(previous) && vowel(next);
      const lead = Math.min(duration > 90 ? 30 : 20, duration * (betweenVowels ? 0.18 : 0.35));
      const seal = betweenVowels ? 8 : 0;
      closure = Math.max(
        closure,
        smooth(
          Math.min((attack + t) / (attack - seal), (duration + release - t) / (release + lead)),
        ),
      );
    } else if (id === 18) {
      teeth = Math.max(teeth, smooth(Math.min(1 + t / 42, (duration + 34 - t) / 62)));
    } else if (vowel(id)) {
      const attack = previous === 21 ? 25 : rounded(id) ? 70 : 48;
      const release = next === 21 ? 22 : 50;
      const amount = smooth(Math.min(1 + t / attack, 1 + (duration - t) / release));
      // Lip rounding can anticipate a vowel. The jaw follows the sound
      // more closely so short consonants between vowels remain visible.
      const aperture = smooth(Math.min((t + 36) / 52, (duration - t + 38) / 54));
      voiced = Math.max(voiced, aperture);
      // Diphthongs move through two shapes on one mark. AW closes
      // towards U, OY and AY finish with a spread, closer vowel.
      const glide = smooth((t / duration - 0.2) / 0.65);
      const ending = id === 9 || id === 10 || id === 11 ? glide : 0;
      closeVowel = Math.max(closeVowel, aperture * (id === 6 || id === 7 ? 1 : ending));
      const roundedPart = id === 9 ? glide : rounded(id) ? 1 - ending : 0;
      const spreadPart = id === 6 ? 1 : id === 4 ? 0.48 : id === 10 || id === 11 ? glide : 0;
      round = Math.max(round, amount * roundedPart);
      wide = Math.max(wide, amount * spreadPart);
      protrude = Math.max(protrude, amount * (id === 7 ? 1 : roundedPart * 0.55));
      const start = vowelOpening[id];
      open = Math.max(open, aperture * (start + (0.12 - start) * ending));
    } else if ((id >= 15 && id <= 17) || id === 19) {
      // S/Z spread the corners. SH/CH use a small funnel instead.
      // Keep the jaw close to the teeth without sealing the lips.
      const amount = smooth(Math.min((t + 32) / 44, (duration - t + 27) / 42));
      const sibilant = id === 15 || id === 16;
      narrow = Math.max(narrow, amount * (sibilant ? 1 : 0.65));
      if (sibilant) hiss = Math.max(hiss, amount);
      if (id === 15) wide = Math.max(wide, 0.65 * amount);
      if (id === 16) round = Math.max(round, 0.72 * amount);
    }
  }
  const free = (1 - closure) * (1 - rest);
  const shape = free * (1 - 0.8 * teeth);
  const jaw = weights.jawOpen ?? 0;
  // Compress only the high end of the jaw range on the frontal portrait.
  const limited = jaw <= 0.22 ? jaw : 0.22 + 0.105 * Math.tanh((jaw - 0.22) / 0.105);
  const level = Math.min(1, Math.max(0, energy));
  const accent = voiced * level;
  // Keep the neural jaw shape but let it relax between accented syllables.
  const opening = Math.max(open * (0.8 + 0.2 * level), limited * (0.72 + 0.28 * level));
  // The neural jaw can already be at the next open vowel during a short
  // I/U. Ease only the excess opening, preserving the lip release itself.
  const jawTarget =
    opening +
    0.065 * accent * (1 - opening / 0.4) -
    0.82 * closeVowel * Math.max(0, opening - 0.15);
  weights.jawOpen =
    (jawTarget + (0.085 - jawTarget) * narrow * 0.83) * free * (1 - 0.68 * teeth) + 0.02 * rest;
  const pressure = shape * (1 - 0.65 * voiced) * (1 - 0.85 * hiss);
  weights.mouthClose = (weights.mouthClose ?? 0) * pressure + 0.09 * closure;
  // Resolve opposing muscle groups before applying them to the rig.
  const rounding = Math.max(0, round - wide);
  const spreading = Math.max(0, wide - round);
  weights.mouthPucker =
    Math.max(weights.mouthPucker ?? 0, 0.24 * rounding + 0.13 * protrude) *
    shape *
    (1 - 0.85 * spreading);
  weights.mouthFunnel =
    Math.max(weights.mouthFunnel ?? 0, 0.22 * rounding) * shape * (1 - 0.85 * spreading);
  weights.mouthRollLower = Math.max(weights.mouthRollLower ?? 0, 0.26 * teeth) * free;
  weights.mouthRollUpper = (weights.mouthRollUpper ?? 0) * shape;
  for (const side of ['Left', 'Right']) {
    const press = 'mouthPress' + side,
      stretch = 'mouthStretch' + side,
      smile = 'mouthSmile' + side;
    weights[press] = (weights[press] ?? 0) * pressure + 0.065 * closure;
    weights[stretch] =
      Math.max(weights[stretch] ?? 0, 0.23 * spreading) * shape * (1 - 0.9 * rounding);
    weights[smile] = (weights[smile] ?? 0) * (1 - closure) * (1 - 0.8 * rounding);
    const dimple = 'mouthDimple' + side;
    weights[dimple] = Math.max(weights[dimple] ?? 0, 0.08 * spreading) * shape * (1 - rounding);
    weights['mouthLowerDown' + side] =
      Math.max(weights['mouthLowerDown' + side] ?? 0, 0.08 * accent) * shape * (1 - 0.65 * narrow);
    weights['mouthUpperUp' + side] =
      Math.max(weights['mouthUpperUp' + side] ?? 0, 0.12 * teeth, 0.1 * hiss, 0.055 * spreading) *
      free;
  }
}
