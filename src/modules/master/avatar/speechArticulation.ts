import type { PcmPlayback } from '../types';
import { acousticReader, driveSpeech, type SpeechModel } from './speechModel';
import { OUTPUT_SAMPLE_RATE, speechEnvelope, speechReference } from '../voice/pcm/output';
import { articulation } from '../voice/windowsSpeech';

export type Expression =
  'auto' | 'neutral' | 'smile' | 'amazed' | 'empathetic' | 'playful' | 'thoughtful';

// Keep ambiguous replies neutral. Automatic cues apply only to the opening,
// never to a later quote or to an entire long reply.
const samples = 23040;
export function smileLevel(mode: Expression, text: string, offset: number, length: number) {
  if (mode === 'neutral' || mode === 'empathetic' || mode === 'thoughtful' || offset >= length)
    return 0;
  const block = offset / samples;
  if (mode === 'auto') {
    const opening = text
      .trim()
      .split(/[.!?\n]/, 1)[0]
      .slice(0, 100);
    if (
      !/^(?:hi|hallo|guten (?:morgen|tag|abend)|prima|klasse|wie schön|das freut mich|ich freue mich|herzlichen glückwunsch|super|toll|wunderbar|great|congratulations|i['’]m happy|wonderful)\b/iu.test(
        opening,
      ) ||
      /\b(?:nicht|kein\w*|leider|aber|fehler|not|but|sorry)\b/iu.test(opening)
    )
      return 0;
    if (block >= 4) return 0;
  }
  const peak = mode === 'auto' ? 8 : 10;
  if (block === 0) return 7;
  if (length - offset <= samples || (mode === 'auto' && block === 3)) return 2;
  return peak;
}

const clamp = (x: number) => Math.min(1, Math.max(0, x));

// Sample the articulators on a fixed audio timeline. A single render frame
// can be shorter than a consonant or span several phoneme boundaries.
function articulators(playback: Pick<PcmPlayback, 'marks'>, sample: number, level: number) {
  const { marks } = playback;
  const w: Record<string, number> = { jawOpen: level * 0.16 };
  articulation(marks ?? [], sample, w, level);
  const round = clamp((w.mouthPucker ?? 0) / 0.34);
  const spread = clamp((w.mouthStretchLeft ?? 0) / 0.23);
  const contact = clamp((w.mouthUpperUpLeft ?? 0) / 0.1);
  const jaw = clamp((w.jawOpen - 0.02) / 0.25);
  const labial = clamp((w.mouthRollLower ?? 0) / 0.26);
  const teeth = Math.max(spread, contact) * (1 - round);
  // F/V touch the lip with the upper incisors. Avoid a full dental smile.
  const opening = Math.max(jaw * (1 - 0.36 * round), (0.4 - 0.22 * labial) * teeth);
  return { opening, round, teeth: teeth * (1 - 0.35 * labial), spread, upper: contact };
}

function smooth(x: number) {
  const u = clamp(x);
  return u * u * (3 - 2 * u);
}

export function createArticulationTrack(playback: PcmPlayback) {
  const sampler = articulationSampler(playback);
  return (mode: Expression, model?: SpeechModel) =>
    sampler(playback.audio.currentTime - playback.origin, mode, model);
}

export function articulationSampler(playback: Pick<PcmPlayback, 'pcm' | 'marks' | 'localText'>) {
  const { pcm, marks = [], localText } = playback;
  const reference = speechReference(pcm);
  const features = acousticReader(pcm, reference);
  const step = OUTPUT_SAMPLE_RATE / 100;
  // The shared rig anticipates M/B/P well before contact. On this portrait
  // applying that anticipation twice swallows the first vowel in "Mama".
  const speech = { ...playback, marks: marks.filter((mark) => mark.id !== 21) };
  const seals = marks.filter(
    (mark) => (mark.id === 21 && mark.length > 0) || (mark.id === 0 && mark.length >= 10 * step),
  );
  function aperture(t: number) {
    let free = 1;
    for (const mark of seals) {
      const start = mark.sample / step;
      if (start > t + 8) break;
      const end = start + mark.length / step;
      if (end < t - 6) continue;
      // Silence should only suppress leakage from the extended vowel filter
      // inside a pause. Don't anticipate the pause like a bilabial.
      if (mark.id === 0) {
        free = Math.min(free, smooth(1 - Math.min(t - start, end - t) / 7));
      } else {
        const release = Math.min(3, (end - start) * 0.36);
        free = Math.min(free, smooth(Math.max((start - t) / 7.5, (t - end + release) / 6.5)));
      }
    }
    return free;
  }
  const cache = new Map<number, ReturnType<typeof articulators>>();
  function at(i: number) {
    let pose = cache.get(i);
    if (!pose) {
      pose = articulators(speech, i * step, speechEnvelope(pcm, i / 100, reference));
      cache.set(i, pose);
    }
    return pose;
  }
  return (seconds: number, mode: Expression, model?: SpeechModel) => {
    const time = (seconds + 0.012) * 100;
    if (time < 0 || time * step >= pcm.length) return [0, 0, 0, 0, 0, 0];
    const center = Math.round(time);
    let jaw = 0,
      round = 0,
      teeth = 0,
      spread = 0,
      upper = 0,
      sum = 0;
    // Both neighbours matter. A short vowel between two lip contacts
    // should never be as wide as the same vowel held for 200 ms.
    for (let i = center - 15; i <= center + 15; i++) {
      const k = Math.exp(-0.5 * ((i - time) / 6.3) ** 2);
      sum += k;
      if (i < 0 || i * step >= pcm.length) continue;
      const pose = at(i);
      jaw += pose.opening * k;
      round += pose.round * k;
      teeth += pose.teeth * k;
      spread += pose.spread * k;
      upper += pose.upper * k;
    }
    const free = aperture(time) / sum;
    const sample = time * step;
    const fade = smooth(Math.min(sample, pcm.length - sample) / (OUTPUT_SAMPLE_RATE * 0.24));
    const smile = smileLevel(mode, localText ?? '', sample, pcm.length) * 0.1;
    const result = [
      jaw * free * 0.73,
      clamp(round * free * 1.32),
      teeth * free,
      fade * smile,
      spread * free,
      upper * free,
    ];
    return model
      ? driveSpeech(result, model, features(seconds), marks.length > 0, aperture(time))
      : result;
  };
}
