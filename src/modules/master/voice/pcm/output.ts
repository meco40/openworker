import type { MasterAvatarAudioStream, PcmPlayback, SpeechMark } from '../../types';

export const OUTPUT_SAMPLE_RATE = 24_000;
export const MAX_OUTPUT_BYTES = OUTPUT_SAMPLE_RATE * 2 * 120;

const FRAME_SAMPLES = OUTPUT_SAMPLE_RATE / 50;
// Includes classification, blendshape easing and the next rendered frame.
const LIP_SYNC_LEAD = 0.11;

// Estimate the level of stressed syllables once per utterance. Exclude
// silence and isolated peaks so different voices retain their dynamics.
export function speechReference(pcm: Int16Array) {
  const levels = [];
  for (let start = 0; start < pcm.length; start += FRAME_SAMPLES) {
    const end = Math.min(start + FRAME_SAMPLES, pcm.length);
    let sum = 0;
    for (let i = start; i < end; i++) sum += pcm[i] * pcm[i];
    const rms = Math.sqrt(sum / (end - start)) / 32768;
    if (rms > 0.003) levels.push(rms);
  }
  levels.sort((a, b) => a - b);
  return Math.max(0.018, levels[Math.floor(levels.length * 0.94)] ?? 0);
}

// Use the playback clock, not the arrival of a network chunk. A short
// anticipatory window lets the lips part just before a voiced syllable.
export function speechEnvelope(pcm: Int16Array, time: number, reference = 0.1) {
  const first = Math.max(0, Math.floor((time - 0.01) * OUTPUT_SAMPLE_RATE));
  const last = Math.min(pcm.length, Math.ceil((time + 0.04) * OUTPUT_SAMPLE_RATE));
  if (last <= first) return 0;
  let sum = 0;
  for (let i = first; i < last; i++) sum += pcm[i] * pcm[i];
  const rms = Math.sqrt(sum / (last - first)) / 32768;
  return Math.min(1, Math.sqrt(Math.max(0, rms - 0.0015) / reference));
}

export function decodePcm16(bytes: Uint8Array): Int16Array {
  if (!bytes.length || bytes.length > MAX_OUTPUT_BYTES || bytes.length % 2 !== 0) {
    throw new Error('Ungültige PCM-Daten.');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pcm = new Int16Array(bytes.length / 2);

  for (let index = 0; index < pcm.length; index++) {
    pcm[index] = view.getInt16(index * 2, true);
  }

  return pcm;
}

export async function readPcmResponse(response: Response, turnId: string): Promise<Int16Array> {
  const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();

  if (
    !response.ok ||
    !response.body ||
    mime !== 'application/octet-stream' ||
    response.headers.get('x-master-turn-id') !== turnId ||
    response.headers.get('x-audio-sample-rate') !== String(OUTPUT_SAMPLE_RATE) ||
    Number(response.headers.get('content-length')) > MAX_OUTPUT_BYTES
  ) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Ungültige Sprachantwort.');
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;

      if (value.byteLength > MAX_OUTPUT_BYTES - size) {
        throw new Error('Die Sprachantwort ist zu lang.');
      }

      chunks.push(value);
      size += value.byteLength;
    }
  } catch (cause) {
    await reader.cancel().catch(() => {});
    throw cause;
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return decodePcm16(bytes);
}

export interface PcmOutput {
  stream: MasterAvatarAudioStream;
  prepare: (turnId: string) => Promise<void>;
  play: (
    turnId: string,
    pcm: Int16Array,
    onEnd: () => void,
    onError: () => void,
    marks?: SpeechMark[],
    localText?: string,
  ) => void;
  cancel: () => void;
}

export function createPcmOutput(): PcmOutput {
  let context: AudioContext | null = null;
  let currentTurn: string | null = null;
  let source: AudioBufferSourceNode | null = null;
  let speechLevel: (() => number) | null = null;
  let playback: PcmPlayback | null = null;
  let observer: ((value: PcmPlayback | null) => void) | null = null;
  let driver: Parameters<NonNullable<MasterAvatarAudioStream['drivePcm']>>[0] | null = null;
  let rendering: AbortController | null = null;

  const stream: MasterAvatarAudioStream = {
    drivePcm(callback) {
      driver = callback;
      return () => {
        if (driver === callback) {
          driver = null;
          rendering?.abort();
        }
      };
    },
    observePcm(callback) {
      observer = callback;
      callback(playback);
      return () => {
        if (observer === callback) observer = null;
      };
    },
    speechLevel: () => speechLevel?.() ?? 0,
  };

  const cancel = () => {
    rendering?.abort();
    rendering = null;
    if (source) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // Already stopped or never started.
      }
      source.disconnect();
      source = null;
    }
    if (context && context.state !== 'closed') void context.close().catch(() => {});
    context = null;
    currentTurn = null;
    playback = null;
    speechLevel = null;
    observer?.(null);
  };

  const prepare = async (turnId: string) => {
    cancel();
    const audio = new AudioContext(observer ? { sampleRate: OUTPUT_SAMPLE_RATE } : undefined);
    context = audio;
    currentTurn = turnId;
    await audio.resume();
    if (context === audio && audio.state !== 'running') {
      throw new Error('Audioausgabe nicht verfügbar.');
    }
  };

  const play: PcmOutput['play'] = (turnId, pcm, onEnd, onError, marks, localText) => {
    const audio = context;
    if (!audio || currentTurn !== turnId || source || rendering) return;
    const finish = (error = false) => {
      if (context !== audio) return;
      cancel();
      if (error) onError();
      else onEnd();
    };
    try {
      if (driver) {
        const request = new AbortController();
        rendering = request;
        void driver(pcm, audio, request.signal, marks, localText).then(
          () => finish(),
          () => finish(!request.signal.aborted),
        );
        return;
      }
      // A single scheduled buffer keeps playback continuous during heavy rendering.
      const buffer = audio.createBuffer(1, pcm.length, OUTPUT_SAMPLE_RATE);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i]! / 32768;
      source = audio.createBufferSource();
      source.buffer = buffer;
      source.connect(audio.destination);
      source.onended = () => finish();
      const reference = observer ? speechReference(pcm) : 0.1;
      const origin = audio.currentTime + 0.02 + (observer ? LIP_SYNC_LEAD : 0);
      speechLevel = () => speechEnvelope(pcm, audio.currentTime - origin, reference);
      source.start(origin);
      playback = { pcm, audio, origin, marks, localText };
      observer?.(playback);
    } catch {
      finish(true);
    }
  };

  return { stream, prepare, play, cancel };
}
