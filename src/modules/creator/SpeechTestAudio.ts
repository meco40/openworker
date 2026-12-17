import type { MasterAvatarAudioStream, PcmPlayback, SpeechMark } from '../master/types';
import { createPcmOutput, OUTPUT_SAMPLE_RATE } from '../master/voice/pcm/output';
import type { windowsSpeech } from '../master/voice/windowsSpeech';

export type Voice = Parameters<typeof windowsSpeech>[0];
export const names: Record<Voice, string> = { sarah: 'Sarah', de: 'Hedda', en: 'Zira' };
export type Sample = Awaited<ReturnType<typeof windowsSpeech>> &
  ({ voice: Voice; line: string } | { voice: 'file'; name: string; line?: never });

export async function localSample(file: File, signal: AbortSignal): Promise<Sample> {
  signal.throwIfAborted();
  if (!file.size) throw Error('Die Audiodatei ist leer.');
  if (file.size > 12 * 1024 * 1024) throw Error('Wähle eine Audiodatei mit höchstens 12 MB.');
  if (typeof OfflineAudioContext === 'undefined')
    throw Error('Der Browser unterstützt das lokale Dekodieren mit Web Audio nicht.');
  let audio: AudioBuffer;
  try {
    const data = await file.arrayBuffer();
    signal.throwIfAborted();
    audio = await new OfflineAudioContext(1, 1, OUTPUT_SAMPLE_RATE).decodeAudioData(data);
  } catch {
    signal.throwIfAborted();
    throw Error('Audio konnte nicht gelesen werden. Versuche eine WAV-Datei mit PCM-Ton.');
  }
  signal.throwIfAborted();
  if (audio.duration > 30 || audio.length > 30 * OUTPUT_SAMPLE_RATE)
    throw Error('Kürze die Aufnahme auf höchstens 30 Sekunden.');
  if (!audio.length || !audio.numberOfChannels || audio.sampleRate !== OUTPUT_SAMPLE_RATE)
    throw Error('Keine verwendbare Tonspur. Versuche eine WAV-Datei mit PCM-Ton.');
  const channels = Array.from({ length: audio.numberOfChannels }, (_, i) =>
    audio.getChannelData(i),
  );
  const pcm = new Int16Array(audio.length);
  for (let i = 0; i < pcm.length; i++) {
    let sample = 0;
    for (const channel of channels) sample = Math.fround(sample + channel[i] / channels.length);
    if (!Number.isFinite(sample)) throw Error('Die Aufnahme enthält ungültige Audiodaten.');
    pcm[i] = Math.round(Math.max(-1, Math.min(1, sample)) * 32767);
  }
  if (!pcm.some(Boolean))
    throw Error('Die Aufnahme enthält nur Stille. Wähle eine Sprachaufnahme.');
  return { voice: 'file', name: file.name, pcm, marks: [] };
}

export async function previewVoice(signal: AbortSignal): Promise<Voice> {
  if (process.env.NODE_ENV === 'production') throw Error('Windows-Vorschau nicht verfügbar.');
  const options = { method: 'HEAD', signal, redirect: 'error', cache: 'no-store' } as const;
  const sarah = await fetch('/__rust/master-preview/voice-sarah', options);
  if (sarah.ok && sarah.headers.get('x-master-voice') === 'sarah') return 'sarah';
  // Only Sarah has a voice-specific HEAD handler. Check the same dev router
  // without synthesizing text or loading any portrait assets.
  const route = await fetch('/__rust/master-preview/motion.json', options);
  if (route.ok && route.headers.get('content-type')?.split(';')[0] === 'application/json')
    return 'de';
  throw Error('Windows-Vorschau nicht verfügbar.');
}

export const phrases = [
  {
    label: 'Lippenschluss · M, B, P',
    focus: 'Schließen die Lippen bei M, B und P vollständig?',
    line: 'Bei meinem nächsten Besuch bringe ich frische Brötchen und Pflaumen mit.',
    english: 'Mum packed a big blue bag with plums, bread and apples.',
  },
  {
    label: 'Rundung · O, U, Ü',
    englishLabel: 'Rundung · O, U',
    focus: 'Achte auf den Wechsel zwischen runden und offenen Vokalen.',
    line: 'Udo und Bruno holen früh am Morgen die großen grünen Boote.',
    english: 'Two blue boats slowly moved across the open water.',
  },
  {
    label: 'Breite & Zähne · I, E, F',
    focus: 'Achte auf die Mundwinkel und den Kontakt der Unterlippe bei F.',
    line: 'Feli findet vier feine Federn zwischen den hellen Steinen.',
    english: 'Fiona sees five fine feathers floating over the field.',
  },
  {
    label: 'Kieferöffnung · A, Ä',
    englishLabel: 'Kieferöffnung · A',
    focus: 'Öffnet sich der Kiefer bei betonten Vokalen ruhig und gleichmäßig?',
    line: 'Anna trägt am Abend acht Äpfel aus dem Garten nach Hause.',
    english: 'Anna carried a basket of apples past the garden path.',
  },
  {
    label: 'Übergänge & Pausen',
    focus: 'Prüfe, ob der Mund zwischen den Sätzen zur Ruhe kommt.',
    line: 'Perfekt. Einen Moment bitte. Jetzt probieren wir es noch einmal, ganz in Ruhe.',
    english: 'Perfect. Just a moment, please. Now let us try again, nice and slowly.',
  },
  {
    label: 'Zischlaute · S, Sch',
    englishLabel: 'Zischlaute · S, Sh',
    focus: 'Bleibt der Kiefer bei S eng und wechseln die Lippen weich zur Rundung?',
    line: 'Sechs schmale Schiffe ziehen leise zwischen zwei Sandbänken hindurch.',
    english: 'Six small ships sail slowly past the sandy shore.',
  },
];

export const seconds = (sample: number) =>
  (sample / OUTPUT_SAMPLE_RATE).toFixed(2).replace('.', ',') + ' s';

// Only expose places for which SAPI actually returned a usable guide mark.
// The mark is a cue for inspection, not a measured lip-sync offset.
export function cues({ marks, pcm }: Sample) {
  const result: { index: number; label: string }[] = [];
  marks.forEach(({ id, sample, length }, index) => {
    const size = Math.min(length, pcm.length - sample);
    if (size <= 0) return;
    const label = cueName(id, size);
    if (label) result.push({ index, label: seconds(sample) + ' · ' + label });
  });
  return result;
}

function cueName(id: number, length: number) {
  if (id === 21) return 'M/B/P';
  if (id === 18) return 'F/V';
  if (id === 15 || id === 16) return 'Zischlaut';
  if (id === 0 && length >= OUTPUT_SAMPLE_RATE / 10) return 'Pause';
  if (id >= 1 && id <= 11) return 'Vokal';
}

export function excerpt(sample: Sample, index: number, paddingMs: number) {
  const { pcm, marks } = sample;
  const cue: SpeechMark | undefined = marks[index];
  if (!cue || !cue.length || cue.sample >= pcm.length)
    return { start: 0, end: pcm.length, pcm, sample };
  const padding = Math.round((paddingMs * OUTPUT_SAMPLE_RATE) / 1000);
  const start = Math.max(0, cue.sample - padding);
  const end = Math.min(pcm.length, cue.sample + cue.length + padding);
  if (!start && end === pcm.length) return { start, end, pcm, sample };
  // Short fade only at new cut edges; never mutate the reusable original.
  const part = pcm.slice(start, end);
  const fade = Math.min(Math.floor(part.length / 2), OUTPUT_SAMPLE_RATE / 200);
  for (let i = 0; i < fade; i++) {
    if (start) part[i] *= i / fade;
    if (end < pcm.length) part[part.length - 1 - i] *= i / fade;
  }
  return { start, end, pcm: part, sample };
}

// Output the sound once. Both renderers observe the same audio clock and
// full analysis buffer, even for excerpts: no local level renormalization,
// shifted marks, or lost phonetic context at the edges of the selected cue.
export function comparison() {
  const output = createPcmOutput();
  const listeners = new Set<(value: PcmPlayback | null) => void>();
  let current: PcmPlayback | null = null;
  let clip: ReturnType<typeof excerpt> | undefined;
  output.stream.observePcm?.((playback) => {
    if (!playback) clip = undefined;
    current =
      playback && clip
        ? {
            ...playback,
            pcm: clip.sample.pcm,
            origin: playback.origin - clip.start / OUTPUT_SAMPLE_RATE,
            marks: clip.sample.marks,
          }
        : playback;
    listeners.forEach((fn) => fn(current));
  });
  const stream: MasterAvatarAudioStream = {
    ...output.stream,
    observePcm(fn) {
      listeners.add(fn);
      fn(current);
      return () => {
        listeners.delete(fn);
      };
    },
  };
  function play(selection: ReturnType<typeof excerpt>, done: () => void, failed: () => void) {
    clip = selection;
    const { pcm, sample } = selection;
    output.play(
      'creator',
      pcm,
      done,
      failed,
      pcm === sample.pcm ? sample.marks : undefined,
      sample.line,
    );
  }
  return { stream, play, prepare: output.prepare, cancel: output.cancel };
}
