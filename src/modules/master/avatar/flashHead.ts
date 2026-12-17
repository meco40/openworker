// 24 frames at 25 Hz. The local voice and server PCM both use 24 kHz mono.
const samples = 24 * 960;
const seconds = samples / 24000;
const delay = 0.08; // Lite led the measured lip closures by two frames.
export const endpoint =
  process.env.NODE_ENV === 'production' ? undefined : '/__rust/master-preview/flashhead';
export type Expression = 'auto' | 'neutral' | 'smile';

// Keep ambiguous replies neutral. Automatic cues apply only to the opening,
// never to a later quote or to an entire long reply.
export function smileLevel(mode: Expression, text: string, offset: number, length: number) {
  if (mode === 'neutral' || offset >= length) return 0;
  const block = offset / samples;
  if (mode === 'auto') {
    const opening = text
      .trim()
      .split(/[.!?\n]/, 1)[0]
      .slice(0, 100);
    if (
      !/^(?:prima|klasse|wie schön|das freut mich|ich freue mich|herzlichen glückwunsch|super|toll|wunderbar|great|congratulations|i['’]m happy|wonderful)\b/iu.test(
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

export async function batch(
  token: Uint8Array,
  reset: boolean,
  pcm: Int16Array,
  signal: AbortSignal,
  smile = 0,
) {
  const body = new Uint8Array(17 + samples * 2);
  body.set(token);
  body[16] = Number(reset);
  body.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), 17);
  if (!endpoint) throw Error('Entwicklervorschau nicht verfügbar.');
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: smile ? { 'x-master-smile': String(smile) } : undefined,
    body,
    signal,
    cache: 'no-store',
    redirect: 'error',
  });
  if (!response.ok) throw Error('FlashHead nicht verfügbar');
  const data = await response.arrayBuffer();
  const view = new DataView(data);
  const frames: Blob[] = [];
  let at = 0;
  for (let i = 0; i < 24; i++) {
    const length = view.getUint32(at, true);
    at += 4;
    if (!length || at + length > data.byteLength) throw Error('Ungültiges Bild');
    frames.push(new Blob([new Uint8Array(data, at, length)], { type: 'image/jpeg' }));
    at += length;
  }
  if (at !== data.byteLength) throw Error('Ungültige Bildfolge');
  const decoded = await Promise.allSettled(frames.map((frame) => createImageBitmap(frame)));
  const images = decoded.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
  if (images.length !== 24 || signal.aborted) {
    for (const image of images) image.close();
    throw Error('Bildfolge unterbrochen');
  }
  return images;
}

export function paint(
  ctx: CanvasRenderingContext2D,
  frames: ImageBitmap[],
  clock: () => number,
  signal: AbortSignal,
  beforeFirstFrame?: () => void,
) {
  return new Promise<void>((resolve) => {
    let raf = 0;
    let last = -1;
    const finish = () => {
      cancelAnimationFrame(raf);
      signal.removeEventListener('abort', finish);
      for (const frame of frames) frame.close();
      resolve();
    };
    const tick = () => {
      const index = Math.floor(clock() * 25);
      if (signal.aborted || index >= frames.length) return finish();
      if (index >= 0 && last !== index) {
        if (last === -1) beforeFirstFrame?.();
        const frame = frames[index];
        // The worker can supply either the native frame or the HD portrait.
        if (ctx.canvas.width !== frame.width || ctx.canvas.height !== frame.height) {
          ctx.canvas.width = frame.width;
          ctx.canvas.height = frame.height;
        }
        ctx.drawImage(frame, 0, 0);
        last = index;
      }
      raf = requestAnimationFrame(tick);
    };
    signal.addEventListener('abort', finish, { once: true });
    tick();
  });
}

export async function speak(
  ctx: CanvasRenderingContext2D,
  pcm: Int16Array,
  audio: AudioContext,
  signal: AbortSignal,
  started: () => void,
  mode: Expression = 'neutral',
  text = '',
  beforeFirstFrame?: () => void,
) {
  const token = crypto.getRandomValues(new Uint8Array(16));
  const sources = new Set<AudioBufferSourceNode>();
  let next = 0;
  let latest = Promise.resolve();
  // A background tab can skip an entire batch before its first draw.
  let first = true;
  const takeCanvas = () => {
    if (first) beforeFirstFrame?.();
    first = false;
  };
  const cancel = () => {
    for (const source of sources) {
      source.stop();
      source.disconnect();
    }
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    // Pad the last syllable with silence, so the mouth can close before idle.
    for (let offset = 0; offset < pcm.length + 4800; offset += samples) {
      while (next - audio.currentTime > seconds * 1.65 && !signal.aborted)
        await new Promise((resolve) => setTimeout(resolve, 30));
      signal.throwIfAborted();
      const chunk = pcm.subarray(offset, offset + samples);
      const frames = await batch(
        token,
        offset === 0,
        chunk,
        signal,
        smileLevel(mode, text, offset, pcm.length),
      );
      // Allow half a block of headroom for HD compositing on multi-block replies.
      const prebuffer = pcm.length > samples ? seconds / 2 : 0.32;
      const start =
        offset === 0 ? audio.currentTime + prebuffer : Math.max(next, audio.currentTime + 0.015);
      latest = paint(ctx, frames, () => audio.currentTime - start - delay, signal, takeCanvas);
      if (chunk.length) {
        const buffer = audio.createBuffer(1, chunk.length, 24000);
        const channel = buffer.getChannelData(0);
        for (let i = 0; i < chunk.length; i++) channel[i] = chunk[i] / 32768;
        const source = audio.createBufferSource();
        source.buffer = buffer;
        source.connect(audio.destination);
        sources.add(source);
        source.onended = () => {
          sources.delete(source);
          source.disconnect();
        };
        source.start(start);
      }
      if (!offset) started();
      next = start + seconds;
    }
    await latest;
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}
