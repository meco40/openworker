import type { SpeechMark } from '../types';
import { smileLevel, type Expression } from './speechArticulation';
import { MAX_OUTPUT_BYTES, OUTPUT_SAMPLE_RATE } from '../voice/pcm/output';

export const endpoint =
  process.env.NODE_ENV === 'production' ? undefined : '/__rust/master-preview/gnm';
const fps = 24;
const step = OUTPUT_SAMPLE_RATE / fps;
const batch = 6;
const lead = 6;
const tail = 8;
const idleFrames = 96;

// Only bounded pose codes, the viseme table and PCM leave the browser.
export type RestPose = { state: number; index: number };

const EMPATHETIC_RE =
  /\b(?:tut mir leid|schade|keine sorge|verständlich\w*|ich verstehe dich|ich verstehe das|sorry|unfortunately|no worries)\b/iu;
const PLAYFUL_RE =
  /\b(?:haha|hehe|witzig|lustig|schmunzel\w*|na klar|klar doch|gerne doch|abgemacht|zwinker\w*|genial)\b/iu;
const AMAZED_RE =
  /\b(?:wow|erstaunlich|unglaublich|faszinierend|krass|beeindruckend|wahnsinn|amazing|incredible|fascinating)\b/iu;
const THOUGHTFUL_RE =
  /\b(?:gute frage|interessante frage|lass mich|mal überlegen|überlegen wir|hm+|hmm|kommt drauf an|einerseits)\b/iu;
const NEGATIVE_GUARD_RE = /\b(?:fehler|error|problem|abgebrochen|fehlgeschlagen|leider|aber)\b/iu;

export function expressionCode(mode: Expression, text: string) {
  if (mode === 'neutral') return 0;
  if (mode === 'smile') return 2;
  if (mode === 'amazed') return 3;
  if (mode === 'empathetic') return 4;
  if (mode === 'playful') return 5;
  if (mode === 'thoughtful') return 6;
  if (smileLevel(mode, text, 0, 1) > 0) return 1;
  const trimmed = text.trim();
  const opening = trimmed.split(/[.!?\n]/, 1)[0].slice(0, 140);
  if (!opening) return 0;
  if (EMPATHETIC_RE.test(opening)) return 4;
  if (NEGATIVE_GUARD_RE.test(opening)) return 0;
  if (PLAYFUL_RE.test(opening)) return 5;
  if (AMAZED_RE.test(opening)) return 3;
  if (THOUGHTFUL_RE.test(opening) || /^[^.!?\n]{10,120}\?/.test(trimmed)) return 6;
  return 0;
}

export function idleControl(fromState: number, targetState: number) {
  return fromState < 3 && targetState < 3
    ? fromState + 3 * targetState
    : 9 + fromState * 7 + targetState;
}

export function speechControl(fromState: number, expression: number) {
  return fromState < 3 ? fromState + 3 * expression : 21 + fromState * 7 + expression;
}

export function speechPacket(pcm: Int16Array, marks: SpeechMark[], resting: number, control = 0) {
  if (
    !pcm.length ||
    pcm.byteLength > MAX_OUTPUT_BYTES ||
    marks.length > 16000 ||
    !Number.isInteger(control) ||
    control < 0 ||
    control >= 70 ||
    !Number.isInteger(resting) ||
    resting < 0 ||
    resting >= idleFrames
  )
    throw Error('Ungültige Sprachdaten');
  const data = new Uint8Array(6 + marks.length * 12 + pcm.byteLength);
  const view = new DataView(data.buffer);
  data[0] = resting;
  data[1] = control;
  view.setUint32(2, marks.length * 3, true);
  let offset = 6;
  for (const { sample, length, id } of marks) {
    if (
      ![sample, length, id].every(Number.isSafeInteger) ||
      sample < 0 ||
      sample > pcm.length ||
      length < 0 ||
      length > pcm.length ||
      id < 0 ||
      id > 21
    )
      throw Error('Ungültige Lautzeit');
    view.setUint32(offset, sample, true);
    view.setUint32(offset + 4, Math.min(length, pcm.length - sample), true);
    view.setUint32(offset + 8, id, true);
    offset += 12;
  }
  data.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), offset);
  return data;
}

export function images(data: ArrayBuffer, count: number) {
  const view = new DataView(data);
  const result: Blob[] = [];
  let at = 0;
  for (let i = 0; i < count; i++) {
    if (at + 4 > data.byteLength) throw Error('Unvollständige Bildfolge');
    const size = view.getUint32(at, true);
    at += 4;
    if (!size || at + size > data.byteLength) throw Error('Ungültiges Bild');
    result.push(new Blob([new Uint8Array(data, at, size)], { type: 'image/jpeg' }));
    at += size;
  }
  if (at !== data.byteLength) throw Error('Ungültige Bildfolge');
  return result;
}

export class GnmConflictError extends Error {
  constructor() {
    super('GNM-Konflikt');
  }
}

function requestFrames(signal: AbortSignal) {
  const token = crypto.getRandomValues(new Uint8Array(16));
  return async (cursor: number, count: number, packet?: Uint8Array) => {
    if (!endpoint) throw Error('Entwicklervorschau nicht verfügbar');
    const body = new Uint8Array(20 + (packet?.byteLength ?? 0));
    body.set(token);
    new DataView(body.buffer).setUint32(16, cursor, true);
    if (packet) body.set(packet, 20);
    const response = await fetch(endpoint, {
      method: 'POST',
      body,
      signal,
      cache: 'no-store',
      redirect: 'error',
    });
    if (response.status === 409) throw new GnmConflictError();
    if (!response.ok || response.headers.get('content-type') !== 'application/octet-stream')
      throw Error('GNM nicht verfügbar');
    return images(await response.arrayBuffer(), Math.min(count - cursor, batch));
  };
}

async function decode(blob: Blob, signal: AbortSignal) {
  const image = await createImageBitmap(blob);
  if (signal.aborted || image.width !== 720 || image.height !== 1280) {
    image.close();
    throw Error('GNM-Bild unterbrochen');
  }
  return image;
}

// Retain just the compressed quiet poses. A stopped turn must not keep the GPU busy.
export async function rest(
  ctx: CanvasRenderingContext2D,
  cache: Blob[],
  signal: AbortSignal,
  shown: (index: number) => void,
  from: RestPose,
  state: number,
) {
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const pull = requestFrames(signal);
  const transition = from.state === state || still ? 0 : lead;
  const count = idleFrames + transition;
  const control = idleControl(still ? state : from.state, state);
  // A new state restarts the loop. A same-state restart keeps the frames and goes on after the shown one.
  if (transition && cache.length < idleFrames) cache.length = 0;
  let index = still
    ? 0
    : transition
      ? -transition
      : Math.min(from.index + 1, cache.length) % idleFrames;
  const intro = transition ? await pull(0, count, Uint8Array.of(from.index, control)) : [];
  // Loop index of the first frame of the current server turn; the cursor counts from there.
  let origin = -transition;
  const prefetch = () =>
    pull(cache.length - origin, count).catch((error) => {
      if (error instanceof GnmConflictError) throw error;
      return null;
    });
  let due = 0;
  let pending = transition && !cache.length ? prefetch() : undefined;
  while (!signal.aborted) {
    if (index >= cache.length) {
      // A same-state turn starts at the first missing frame, so its pose and yaw continue the loop.
      if (!pending) origin = index;
      const loaded = await (pending ?? pull(0, count, Uint8Array.of(index, control)));
      if (!loaded || signal.aborted) throw Error('Ruhebewegung unterbrochen');
      cache.push(...loaded.slice(0, idleFrames - cache.length));
      if (!still && cache.length < idleFrames) pending = prefetch();
    }
    const image = await decode(index < 0 ? intro[index + transition] : cache[index], signal);
    try {
      if (due > performance.now())
        await new Promise((resolve) => setTimeout(resolve, due - performance.now()));
      if (signal.aborted) return;
      ctx.drawImage(image, 0, 0);
      if (index >= 0) shown(index);
    } finally {
      image.close();
    }
    if (still) return;
    due = Math.max(due, performance.now() - 10) + 1000 / fps;
    index = (index + 1) % idleFrames;
  }
}

export async function speak(
  ctx: CanvasRenderingContext2D,
  pcm: Int16Array,
  marks: SpeechMark[],
  audio: AudioContext,
  signal: AbortSignal,
  resting: number,
  started: () => void,
  control = 0,
) {
  const packet = speechPacket(pcm, marks, resting, control);
  const count = lead + Math.ceil(pcm.length / step) + tail;
  const pull = requestFrames(signal);
  let source: AudioBufferSourceNode | undefined;
  const frames: { time: number; image: ImageBitmap }[] = [];
  let next = 0;
  let raf = 0;
  const draw = () => {
    if (signal.aborted) return;
    const now = audio.currentTime;
    while (frames.length && frames[0].time <= now) {
      const { image } = frames.shift()!;
      if (!frames.length || frames[0].time > now) ctx.drawImage(image, 0, 0);
      image.close();
    }
    raf = requestAnimationFrame(draw);
  };
  const cancel = () => {
    cancelAnimationFrame(raf);
    for (const frame of frames) frame.image.close();
    frames.length = 0;
    source?.stop();
    source?.disconnect();
    source = undefined;
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const requested = performance.now();
    let pending: Promise<Blob[] | null> = pull(0, count, packet);
    for (let offset = 0; offset < count; offset += batch) {
      // Bound decoded frames and overlap the next GPU batch with JPEG decoding.
      while (next - audio.currentTime > 1.1 && !signal.aborted)
        await new Promise((resolve) => setTimeout(resolve, 15));
      signal.throwIfAborted();
      const blobs = await pending;
      if (!blobs || signal.aborted) throw Error('Bildfolge unterbrochen');
      if (offset + batch < count) pending = pull(offset + batch, count).catch(() => null);
      const decoded = await Promise.allSettled(blobs.map((blob) => decode(blob, signal)));
      if (signal.aborted || decoded.some((item) => item.status === 'rejected')) {
        for (const item of decoded) if (item.status === 'fulfilled') item.value.close();
        throw Error('Bildfolge unterbrochen');
      }
      if (!offset) {
        const reserve = Math.min(1, Math.max(batch / fps, (performance.now() - requested) / 1000));
        next = audio.currentTime + reserve;
      }
      decoded.forEach((item, i) => {
        if (item.status === 'fulfilled') frames.push({ time: next + i / fps, image: item.value });
      });
      if (!offset) {
        // The entire utterance is already here. A slow render must never interrupt the voice.
        const buffer = audio.createBuffer(1, pcm.length, OUTPUT_SAMPLE_RATE);
        const channel = buffer.getChannelData(0);
        for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
        source = audio.createBufferSource();
        source.buffer = buffer;
        source.connect(audio.destination);
        source.start(next + lead / fps);
        started();
        draw();
      }
      next += blobs.length / fps;
    }
    while (next > audio.currentTime && !signal.aborted)
      await new Promise((resolve) => setTimeout(resolve, 12));
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}
