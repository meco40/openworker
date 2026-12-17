// HYB1 and HYB2 are fixed-format assets for the local developer preview.
export { articulationSampler, createArticulationTrack } from './speechArticulation';

export const hybridEndpoint =
  process.env.NODE_ENV === 'production' ? undefined : '/__rust/master-preview/hybrid.bin';
const clamp = (x: number) => Math.min(1, Math.max(0, x));
function smooth(x: number) {
  const u = clamp(x);
  return u * u * (3 - 2 * u);
}

// The corners can hold a smile through a vowel. Only the texture mixer
// needs the restricted set of combinations seen during training.
export function texturePose([jaw, round, teeth, smile, spread, upper]: number[]) {
  if (spread !== undefined) {
    // HYB2 also saw open vowels with visible incisors. A rounded lip
    // still hides the smile, while the cheeks can keep lifting.
    const grin = smile * (1 - round);
    return [jaw, round, teeth, grin, Math.max(spread, grin * jaw), upper];
  }
  // Half-spread vowels still expose the upper incisors on the open
  // reference. Mixing in clenched teeth there would create a second row.
  const exposed = smooth((teeth - 0.66 * jaw) / (0.77 - 0.52 * jaw));
  const support = Math.max(clamp(1.3 * exposed), clamp(1 - 3.5 * jaw));
  return [Math.min(jaw, 1 - 0.46 * exposed), round, exposed, smile * (1 - round) * support];
}

const hidden = 64;
const grid = 44;
const paramCount = (inputs: number, count: number) =>
  (inputs + 1) * hidden + count * 5 * (hidden + 1);

// Same linear / SiLU / linear, then softmax and tanh as train-hybrid.py.
// Only coefficients are evaluated here. The material samples the spatial
// bases and warps the references in the same UV space as the head.
export function createMixer(data: Float32Array, wide = false) {
  const inputs = wide ? 6 : 4;
  const count = wide ? 12 : 6;
  const outputs = count * 5;
  const params = paramCount(inputs, count);
  const h = new Float32Array(hidden);
  const weight = new Float32Array(count);
  const flow = new Float32Array(count * 4);
  return {
    weight,
    flow,
    predict(pose: number[]) {
      for (let i = 0; i < hidden; i++) {
        let v = data[inputs * hidden + i];
        for (let j = 0; j < inputs; j++) v += pose[j] * data[inputs * i + j];
        h[i] = v / (1 + Math.exp(-v));
      }
      for (let i = 0; i < outputs; i++) {
        let v = data[params - outputs + i];
        for (let j = 0; j < hidden; j++) v += h[j] * data[(inputs + 1 + i) * hidden + j];
        const ref = Math.floor(i / 5);
        if (i % 5 === 0) weight[ref] = v;
        else flow[i - ref - 1] = Math.tanh(v);
      }
      const top = Math.max(...weight);
      let sum = 0;
      for (let i = 0; i < count; i++) {
        weight[i] = Math.exp(weight[i] - top);
        sum += weight[i];
      }
      for (let i = 0; i < count; i++) weight[i] /= sum;
    },
  };
}

const invalid = () => new Error('Ungültiges Hybridmodell');

export function parseHybrid(buffer: ArrayBuffer) {
  const view = new DataView(buffer);
  if (buffer.byteLength < 4) throw invalid();
  const wide = view.getUint32(0) === 0x48594232;
  if (!wide && view.getUint32(0) !== 0x48594231) throw invalid();
  const count = wide ? 12 : 6;
  const params = paramCount(wide ? 6 : 4, count);
  const vectors = count * 2 * grid * grid * 4;
  let offset = 4 + 4 * (params + vectors);
  if (offset >= buffer.byteLength) throw invalid();
  const data = new Float32Array(buffer, 4, params + vectors);
  if (!data.every(Number.isFinite)) throw invalid();
  const bases = new Uint8Array(vectors);
  for (let i = 0; i < vectors; i++) {
    bases[i] = Math.round(255 * clamp(0.5 + data[params + i] / 0.4));
  }
  const images: Blob[] = [];
  for (let i = 0; i < (wide ? 6 : 5); i++) {
    if (offset + 4 > view.byteLength) throw invalid();
    const length = view.getUint32(offset, true);
    offset += 4;
    if (!length || offset + length > view.byteLength) throw invalid();
    images.push(new Blob([new Uint8Array(buffer, offset, length)]));
    offset += length;
  }
  if (offset !== view.byteLength) throw invalid();
  return { images, bases, mixer: createMixer(data.slice(0, params), wide) };
}

async function fetchHybrid(signal: AbortSignal) {
  if (!hybridEndpoint) throw Error('Entwicklervorschau nicht verfügbar.');
  const response = await fetch(hybridEndpoint, { signal, cache: 'no-store', redirect: 'error' });
  if (!response.ok) throw Error('Hybridmodell fehlt');
  return response.arrayBuffer();
}

// Keep only the encoded developer preview. Each renderer owns its bitmaps and mixer.
const maxCachedBytes = 16 * 1024 * 1024;
let preview: ((signal: AbortSignal) => Promise<ArrayBuffer>) | undefined;

function startPreview() {
  const controller = new AbortController();
  const bytes = fetchHybrid(controller.signal);
  let waiting = 0;
  let downloaded = false;
  return function read(signal: AbortSignal) {
    if (downloaded) return bytes;
    return new Promise<ArrayBuffer>((resolve, reject) => {
      waiting++;
      const abort = () => {
        if (--waiting === 0 && preview === read) {
          preview = undefined;
          controller.abort();
        }
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      void bytes.then(
        (buffer) => {
          signal.removeEventListener('abort', abort);
          downloaded = true;
          if (buffer.byteLength > maxCachedBytes && preview === read) preview = undefined;
          resolve(buffer);
        },
        (error) => {
          signal.removeEventListener('abort', abort);
          if (preview === read) preview = undefined;
          reject(error);
        },
      );
    });
  };
}

export async function loadHybrid(signal: AbortSignal) {
  signal.throwIfAborted();
  const source = (preview ??= startPreview());
  const frames: ImageBitmap[] = [];
  try {
    const buffer = await source(signal);
    signal.throwIfAborted();
    const { images, bases, mixer } = parseHybrid(buffer);
    for (const image of images) {
      signal.throwIfAborted();
      frames.push(await createImageBitmap(image));
    }
    signal.throwIfAborted();
    const atlas = frames[4];
    if (
      atlas.width !== 176 ||
      atlas.height !== 176 * mixer.weight.length ||
      (frames[5] && (frames[5].width !== 1484 || frames[5].height !== 1842)) ||
      frames.slice(0, 4).some((f) => f.width !== 1024 || f.height !== 1024)
    )
      throw Error('Falsche Porträtgröße');
    return {
      frames: frames.slice(0, 4),
      atlas,
      bases,
      mixer,
      fullPhoto: frames[5] as ImageBitmap | undefined,
    };
  } catch (error) {
    if (!signal.aborted && preview === source) preview = undefined;
    frames.forEach((frame) => frame.close());
    throw error;
  }
}

export type HybridModel = Awaited<ReturnType<typeof loadHybrid>>;
