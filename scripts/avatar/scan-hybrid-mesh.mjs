// Run from the repository root. Read only the supplied file and local tracker assets.
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { localPath, mediaInput, trackerRoute } from './asset-safety.mjs';
import { chromium } from 'playwright';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const portrait = args[0] === '--portrait';
if (portrait) args.shift();
const [input, target] = args;
if (!input || !target) throw new Error('scan-hybrid-mesh.mjs [--portrait] input output.json');
const source = portrait ? localPath(input) : mediaInput(input);
const output = localPath(target, true);
const browser = await chromium.launch({ channel: 'chrome', args: ['--enable-gpu'] });
try {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  let bytes;
  await page.route(
    '**/*',
    trackerRoute((route, url) => {
      if (url.pathname === '/pixels' && !url.search && bytes) return route.fulfill({ body: bytes });
    }),
  );
  await page.goto('http://127.0.0.1/');
  if (portrait) {
    const b = readFileSync(source);
    if (b.toString('ascii', 0, 4) !== 'HYB2') throw new Error('Expected HYB2');
    const offset = 4 + 4 * (7 * 64 + 60 * 65 + 12 * 2 * 44 * 44 * 4);
    bytes = b.subarray(offset + 4, offset + 4 + b.readUInt32LE(offset));
    const xyz = await page.evaluate(async () => {
      const { FilesetResolver, FaceLandmarker } =
        await import('/vendor/master-tracking/vision-local.mjs');
      const model = await FaceLandmarker.createFromOptions(
        await FilesetResolver.forVisionTasks('/vendor/master-tracking/wasm'),
        { baseOptions: { modelAssetPath: '/vendor/master-tracking/face_landmarker.task' } },
      );
      const image = await createImageBitmap(await (await fetch('/pixels')).blob());
      if (image.width !== 1024 || image.height !== 1024)
        throw new Error('Expected square portrait');
      const points = model.detect(image).faceLandmarks[0];
      model.close();
      image.close();
      if (points?.length !== 478) throw new Error('Missing face');
      return points.flatMap(({ x, y, z }) => [x, y, z].map((v) => Math.round(v * 10240) / 10));
    });
    const tri = require('@mediapipe/tasks-vision').FaceLandmarker.FACE_LANDMARKS_TESSELATION.map(
      (e) => e.start,
    );
    // Farthest point sampling, starting with all native points. Give small
    // triangles around the eyes and mouth extra weight so they retain detail.
    const candidates = [];
    for (let i = 0; i < tri.length; i += 3) {
      const center = [0, 1, 2].map((d) =>
        tri.slice(i, i + 3).reduce((s, k) => s + xyz[3 * k + d] / 3, 0),
      );
      const [x, y] = center;
      const priority =
        (Math.abs(x - 505) < 120 && Math.abs(y - 425) < 27) ||
        (Math.abs(x - 505) < 78 && Math.abs(y - 575) < 32)
          ? 3
          : 1;
      candidates.push({ i, center, priority, dist: Infinity });
    }
    function insert(p) {
      for (const c of candidates)
        c.dist = Math.min(
          c.dist,
          c.priority * c.center.reduce((s, v, d) => s + (v - p[d]) ** 2, 0),
        );
    }
    for (let i = 0; i < xyz.length; i += 3) insert(xyz.slice(i, i + 3));
    const patches = [];
    // Reserve three rows between the native forehead boundary and hairline.
    const forehead = [54, 103, 67, 109, 10, 338, 297, 332, 284];
    for (let i = 0; i < 478 - forehead.length * 3; i++) {
      const next = candidates.reduce((a, b) => (a.dist > b.dist ? a : b));
      patches.push(next.i / 3);
      insert(next.center);
    }
    writeFileSync(
      output,
      JSON.stringify({ xyz, tri, forehead, patches: patches.sort((a, b) => a - b) }),
    );
  } else {
    const { buildSync } = createRequire(require.resolve('tsx'))('esbuild');
    const bundle = buildSync({
      entryPoints: ['src/modules/master/training/localTracker.ts'],
      bundle: true,
      format: 'iife',
      globalName: 'tracking',
      write: false,
    });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const info = JSON.parse(
      execFileSync('ffprobe', [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=width,height:frame=best_effort_timestamp_time',
        '-of',
        'json',
        ...source,
      ]),
    );
    const { width, height } = info.streams[0];
    const times = info.frames.map((f) =>
      Math.round(1000 * (f.best_effort_timestamp_time - info.frames[0].best_effort_timestamp_time)),
    );
    if (
      !times.length ||
      times.length > 2000 ||
      times.at(-1) > 31000 ||
      width * height > 4096 * 2160
    )
      throw new Error('Use a short clip of up to 31 seconds');
    await page.evaluate(
      async ({ width, height }) => {
        window.detector = await window.tracking.localTracker({
          accelerated: true,
          compensate: false,
          withAudio: false,
          detailed: true,
        });
        window.ctx = new OffscreenCanvas(width, height).getContext('2d');
      },
      { width, height },
    );
    const frames = [];
    const ff = spawn(
      'ffmpeg',
      [
        '-v',
        'error',
        '-noautorotate',
        ...source,
        '-map',
        '0:v:0',
        '-fps_mode',
        'passthrough',
        '-pix_fmt',
        'rgba',
        '-f',
        'rawvideo',
        '-',
      ],
      { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true },
    );
    const done = new Promise((resolve) => ff.on('close', resolve));
    const size = width * height * 4;
    let n = 0,
      used = 0;
    const chunk = Buffer.alloc(size * Math.min(8, Math.ceil(8388608 / size)));
    try {
      for await (const part of ff.stdout) {
        let start = 0;
        while (start < part.length) {
          const length = Math.min(chunk.length - used, part.length - start);
          part.copy(chunk, used, start, start + length);
          start += length;
          used += length;
          if (used === chunk.length || n + used / size === times.length) {
            bytes = chunk.subarray(0, used);
            const rows = await page.evaluate(
              async ({ stamps, width, height, size }) => {
                const pixels = await (await fetch('/pixels', { cache: 'no-store' })).arrayBuffer();
                const out = [];
                for (const [i, t] of stamps.entries()) {
                  const ctx = window.ctx;
                  ctx.putImageData(
                    new ImageData(new Uint8ClampedArray(pixels, i * size, size), width, height),
                    0,
                    0,
                  );
                  const image = ctx.canvas.transferToImageBitmap();
                  const { points, detail } = window.detector.detect(image, t);
                  image.close();
                  if (points?.length === 478 && detail)
                    out.push({
                      sample: t * 16,
                      xyz: points.flatMap(({ x, y, z }) => [x, y, z]),
                      detail,
                    });
                }
                return out;
              },
              { stamps: times.slice(n, n + used / size), width, height, size },
            );
            frames.push(...rows);
            n += used / size;
            used = 0;
          }
        }
      }
      if ((await done) !== 0 || n !== times.length || frames.length < 2)
        throw new Error('Incomplete decode or missing face');
    } finally {
      ff.kill();
    }
    writeFileSync(
      output,
      JSON.stringify({
        version: 2,
        topology: 'mediapipe-face-landmarker-478',
        camera: { width, height },
        sampleRate: 16000,
        frames,
      }),
    );
    console.log({ decoded: n, detected: frames.length });
  }
} finally {
  await browser.close();
}
