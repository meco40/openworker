import type {
  MasterAvatarAudioEvent,
  MasterAvatarAudioListener,
  MasterAvatarAudioStream,
  PcmPlayback,
  SpeechMark,
} from '../../types';

export const OUTPUT_SAMPLE_RATE = 24_000;
export const MAX_OUTPUT_BYTES = OUTPUT_SAMPLE_RATE * 2 * 120;

const FRAME_SAMPLES = OUTPUT_SAMPLE_RATE / 50;
const LOOKAHEAD_SECONDS = 0.08;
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
  fail: (turnId: string, message: string) => void;
}

const send = (target: MasterAvatarAudioListener, event: MasterAvatarAudioEvent) => {
  try {
    target(event);
    return true;
  } catch {
    return false;
  }
};

export function createPcmOutput(): PcmOutput {
  let listener: MasterAvatarAudioListener | null = null;
  let analysisOnly = false;
  let speechLevel: (() => number) | null = null;
  let context: AudioContext | null = null;
  let currentTurn: string | null = null;
  let avatarOwner: MasterAvatarAudioListener | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let playback: PcmPlayback | null = null;
  let observer: ((value: PcmPlayback | null) => void) | null = null;

  const sources = new Set<AudioBufferSourceNode>();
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
    subscribeAnalysis(callback) {
      if (listener) return () => {};
      const release = stream.subscribe(callback);
      analysisOnly = true;
      return release;
    },
    subscribe(callback) {
      if (listener && listener !== callback) {
        // Ein zweiter TalkingHead würde dieselben Samples erneut abspielen.
        return () => {};
      }

      listener = callback;

      return () => {
        if (listener === callback) {
          listener = null;
          analysisOnly = false;
        }

        if (avatarOwner === callback) {
          avatarOwner = null;
        }
      };
    },
  };

  const release = () => {
    rendering?.abort();
    rendering = null;
    playback = null;
    observer?.(null);
    speechLevel = null;
    generation++;
    clearTimeout(timer);
    timer = undefined;

    for (const source of sources) {
      source.onended = null;

      try {
        source.stop();
      } catch {
        // Bereits beendeter Puffer.
      }

      source.disconnect();
    }

    sources.clear();

    if (context && context.state !== 'closed') {
      void context.close().catch(() => {});
    }

    context = null;
    currentTurn = null;
    avatarOwner = null;
  };

  const cancel = () => {
    const turnId = currentTurn;
    const owner = avatarOwner;

    release();

    if (turnId && owner) {
      send(owner, {
        type: 'cancel',
        turnId,
        at: Date.now(),
        sampleRate: OUTPUT_SAMPLE_RATE,
      });
    }
  };

  const fail = (turnId: string, message: string) => {
    if (currentTurn !== turnId) return;

    const owner = avatarOwner;
    release();

    if (owner) {
      send(owner, {
        type: 'error',
        turnId,
        at: Date.now(),
        sampleRate: OUTPUT_SAMPLE_RATE,
        message,
      });
    }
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
    if (!audio || currentTurn !== turnId) return;

    const playbackGeneration = generation;
    if (driver) {
      const request = new AbortController();
      rendering = request;
      const finish = (error: boolean) => {
        if (generation !== playbackGeneration || currentTurn !== turnId) return;
        const failed = error && !request.signal.aborted;
        release();
        if (failed) onError();
        else onEnd();
      };
      void driver(pcm, audio, request.signal, localText).then(
        () => finish(false),
        () => finish(true),
      );
      return;
    }
    const advance = (listener && analysisOnly) || (!listener && observer) ? LIP_SYNC_LEAD : 0;
    const reference = listener || observer ? speechReference(pcm) : 0.1;
    const origin = audio.currentTime + 0.02 + advance;
    speechLevel = () => speechEnvelope(pcm, audio.currentTime - origin, reference);
    const startedAt = Date.now() + 20 + advance * 1000;
    const duration = pcm.length / OUTPUT_SAMPLE_RATE;
    let offset = 0;

    avatarOwner = listener;
    playback = { pcm, audio, origin, marks, localText };
    observer?.(playback);

    const base = (sample: number) => ({
      turnId,
      at: startedAt + Math.round((sample * 1000) / OUTPUT_SAMPLE_RATE),
      sampleRate: OUTPUT_SAMPLE_RATE,
    });

    if (avatarOwner && !send(avatarOwner, { type: 'start', ...base(0) })) {
      avatarOwner = null;
    }

    const scheduleLocal = (frame: Int16Array, sample: number) => {
      const buffer = audio.createBuffer(1, frame.length, OUTPUT_SAMPLE_RATE);
      const channel = buffer.getChannelData(0);

      for (let index = 0; index < frame.length; index++) {
        channel[index] = (frame[index] ?? 0) / 32768;
      }

      const source = audio.createBufferSource();
      source.buffer = buffer;
      source.connect(audio.destination);
      sources.add(source);

      source.onended = () => {
        sources.delete(source);
        source.disconnect();
      };

      source.start(Math.max(audio.currentTime, origin + sample / OUTPUT_SAMPLE_RATE));
    };

    const pump = () => {
      if (generation !== playbackGeneration || currentTurn !== turnId) return;

      try {
        const elapsed = Math.max(0, audio.currentTime - origin);
        const until = Math.min(
          pcm.length,
          Math.ceil(
            (Math.max(0, audio.currentTime - origin + advance) + LOOKAHEAD_SECONDS) *
              OUTPUT_SAMPLE_RATE,
          ),
        );

        while (offset < until) {
          if (generation !== playbackGeneration || currentTurn !== turnId) return;

          const end = Math.min(offset + FRAME_SAMPLES, pcm.length);
          const frame = pcm.slice(offset, end);

          if (advance) {
            scheduleLocal(frame, offset);
            if (
              avatarOwner &&
              !send(avatarOwner, { type: 'chunk', pcm16: frame, ...base(offset) })
            ) {
              avatarOwner = null;
            }
          } else if (avatarOwner) {
            const owner = avatarOwner;
            const delivered = send(owner, {
              type: 'chunk',
              pcm16: frame,
              ...base(offset),
            });

            if (generation !== playbackGeneration) return;

            if (!delivered) {
              send(owner, { type: 'cancel', ...base(offset) });
              avatarOwner = null;
              scheduleLocal(frame, offset);
            }
          } else {
            scheduleLocal(frame, offset);
          }

          offset = end;
        }

        if (elapsed >= duration && offset === pcm.length) {
          const owner = avatarOwner;
          if (owner) send(owner, { type: 'end', ...base(pcm.length) });

          if (generation !== playbackGeneration) return;
          release();
          onEnd();
          return;
        }

        timer = setTimeout(pump, 15);
      } catch {
        if (generation !== playbackGeneration) return;
        fail(turnId, 'Die Sprachausgabe ist fehlgeschlagen.');
        onError();
      }
    };

    // With an analysis-only full-buffer consumer, schedule a single source.
    // GPU or worker stalls then cannot leave gaps between audible 20 ms frames.
    if (observer && !listener) {
      try {
        scheduleLocal(pcm, 0);
        offset = pcm.length;
      } catch {
        fail(turnId, 'Die Sprachausgabe ist fehlgeschlagen.');
        onError();
        return;
      }
    }
    pump();
  };

  return { stream, prepare, play, cancel, fail };
}
