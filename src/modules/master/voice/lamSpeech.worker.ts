import { audio16, channels, frameSamples } from './lamTimeline';

type Tensor = { data: Float32Array; dims: number[] };
interface Runtime {
  env: { wasm: { numThreads: number; wasmPaths: string; proxy: boolean } };
  Tensor: new (type: string, data: Float32Array, shape: number[]) => Tensor;
  InferenceSession: {
    create(
      model: ArrayBuffer,
      opts: object,
    ): Promise<{
      inputNames: string[];
      outputNames: string[];
      run(feeds: Record<string, Tensor>): Promise<Record<string, Tensor>>;
    }>;
  };
}

async function setup(root: string, gpu: boolean) {
  const base = new URL(root + '/', self.location.origin).href;
  const file = gpu ? 'ort.webgpu.min.mjs' : 'ort.wasm.min.mjs';
  async function load(name: string, hash: string) {
    const res = await fetch(base + name, { integrity: 'sha256-' + hash });
    if (!res.ok) throw new Error('Missing local model');
    return res.arrayBuffer();
  }
  const [ort, model, data]: [Runtime, ArrayBuffer, ArrayBuffer] = await Promise.all([
    import(/* turbopackIgnore: true */ /* webpackIgnore: true */ /* @vite-ignore */ base + file),
    load('wav2arkit_cpu.onnx', 'zey/rTkV3SCy8HGJQtC4iUsu4R7cxamp2kXSmkavLtk='),
    load('wav2arkit_cpu.onnx.data', 'wPA2RnPG5QvhJrGT4rVoCcFqxr7kgFrqm4JRzlNCm/g='),
  ]);
  Object.assign(ort.env.wasm, { numThreads: 1, wasmPaths: base, proxy: false });
  const session = await ort.InferenceSession.create(model, {
    executionProviders: gpu ? ['webgpu', 'wasm'] : ['wasm'],
    externalData: [{ path: 'wav2arkit_cpu.onnx.data', data }],
  });
  async function infer(audio: Float32Array) {
    const input = new ort.Tensor('float32', audio, [1, audio.length]);
    const result = await session.run({ [session.inputNames[0]]: input });
    const out = result[session.outputNames[0]];
    if (out.dims.at(-1) !== channels || !out.data.every(Number.isFinite))
      throw new Error('Invalid mouth frames');
    return out.data;
  }
  await infer(new Float32Array(8000));
  await infer(new Float32Array(22400));
  return infer;
}

type Task = { id: number; pcm: Int16Array | null };
let task: Task | null = null;
let infer: Awaited<ReturnType<typeof setup>> | undefined;
let running = false;
async function drain() {
  if (!infer || running) return;
  running = true;
  try {
    while (task?.pcm) {
      const work: Task = task;
      const pcm = task.pcm;
      task = null;
      // Context on both sides, a short initial block for first sound.
      const total = Math.ceil(pcm.length / frameSamples);
      for (let start = 0; start < total && !task;) {
        const n = start === 0 ? 9 : 30;
        const padding = start === 0 ? 3 : 6;
        const audio = audio16(
          pcm,
          (start - padding) * frameSamples,
          ((n + 2 * padding) * 16000) / 30,
        );
        const t = performance.now();
        const raw = await infer(audio);
        const values = raw.slice(padding * channels, (padding + n) * channels);
        if (values.length !== n * channels) throw new Error('Short mouth sequence');
        if (!task) self.postMessage({ id: work.id, start, values, ms: performance.now() - t });
        start += n;
        // Allow a stop or a newer utterance to supersede the queue.
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
  } finally {
    running = false;
  }
}
self.onmessage = async ({ data }: MessageEvent<{ root: string } | Task>) => {
  try {
    if ('root' in data) {
      let gpu = 'gpu' in navigator;
      try {
        infer = await setup(data.root, gpu);
      } catch (e) {
        if (!gpu) throw e;
        gpu = false;
        infer = await setup(data.root, false);
      }
      self.postMessage({ ready: true, gpu });
    } else task = data;
    await drain();
  } catch (e) {
    self.postMessage({ error: e instanceof Error ? e.message : 'analysis failed' });
  }
};
