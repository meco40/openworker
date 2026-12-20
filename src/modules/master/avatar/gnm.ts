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

export function expressionCode(mode: Expression, text: string) {
  if (mode === 'smile') return 2;
  return smileLevel(mode, text, 0, 1) > 0 ? 1 : 0;
}

export function speechPacket(pcm: Int16Array, marks: SpeechMark[], resting: number, control = 0) {
  if (
    !pcm.length ||
    pcm.byteLength > MAX_OUTPUT_BYTES ||
    marks.length > 16000 ||
    !Number.isInteger(control) ||
    control < 0 ||
    control >= 9 ||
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
  const packet = Uint8Array.of(from.index, (still ? state : from.state) + 3 * state);
  if (cache.length < idleFrames && !still) cache.length = 0;
  let index = -transition;
  const intro = transition ? await pull(0, count, packet) : [];
  let due = 0;
  let pending = transition && !cache.length ? pull(transition, count).catch(() => null) : undefined;
  while (!signal.aborted) {
    if (index >= cache.length) {
      const loaded = await (pending ??
        pull(index + transition, count, transition ? undefined : packet));
      if (!loaded || signal.aborted) throw Error('Ruhebewegung unterbrochen');
      cache.push(...loaded);
      if (!still && cache.length < idleFrames)
        pending = pull(cache.length + transition, count).catch(() => null);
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
