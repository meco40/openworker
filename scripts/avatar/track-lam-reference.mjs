// Offline landmark extraction for the portrait references. Only
// the calibrated face crop is decoded. Nothing reaches the gateway or app.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { localPath, mediaInput, trackerRoute } from './asset-safety.mjs';
import assert from 'node:assert/strict';

const [video, out, crop] = process.argv.slice(2);
const scan = process.argv.includes('--scan');
const render = process.argv.includes('--render');
const flashHead = render && process.argv.includes('--flashhead');
if (!crop) throw Error('track-lam-reference.mjs <video.mp4> <output> <size:x:y>');
const [size, x, y] = crop.split(':').map(Number);
assert.ok(
  /^\d+:\d+:\d+$/.test(crop) &&
    size >= 288 &&
    x + size <= (render ? 448 : 720) &&
    y + size <= (render ? 540 : 1280),
  'Expected a square face crop inside the frame',
);
const input = mediaInput(video);
const {
  streams: [info],
  frames,
} = JSON.parse(
  execFileSync('ffprobe', [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=width,height,nb_frames,avg_frame_rate:frame=best_effort_timestamp_time',
    '-of',
    'json',
    ...input,
  ]),
);
const count = Number(info.nb_frames);
assert.ok(
  info.width === (render ? 448 : 720) &&
    info.height === (render ? 540 : 1280) &&
    Number.isInteger(count) &&
    count >= (flashHead ? 1 : 96) &&
    count <= 480 &&
    info.avg_frame_rate === (flashHead ? '25/1' : '24/1'),
  'Recalibrate crop and timing before training with a different video',
);
const pts = frames.map((f) => Math.round(Number(f.best_effort_timestamp_time) * 1e6));
assert.ok(
  pts.length === count && pts.every((v, i) => Number.isSafeInteger(v) && (!i || v > pts[i - 1])),
  'Invalid frame timestamps',
);
const rgb = execFileSync(
  'ffmpeg',
  [
    '-v',
    'error',
    ...input,
    '-vf',
    `crop=${size}:${size}:${x}:${y},scale=288:288:flags=area`,
    '-pix_fmt',
    'rgb24',
    '-f',
    'rawvideo',
    '-',
  ],
  { maxBuffer: (count + 1) * 288 * 288 * 3 },
);
assert.equal(rgb.length, count * 288 * 288 * 3);
// Keep each Playwright response small even for a 480-frame recording.
const chunkFrames = 48;
const browser = await chromium.launch({
  channel: 'chrome',
  args: ['--enable-gpu', '--force_high_performance_gpu'],
});
try {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const origin = 'http://127.0.0.1';
  await page.route(
    '**/*',
    trackerRoute((r, url) => {
      if (url.pathname === '/frames' && /^\?start=\d{1,3}$/.test(url.search)) {
        const index = Number(url.searchParams.get('start'));
        if (index >= count || index % chunkFrames) return r.abort();
        const start = index * 288 * 288 * 3;
        return r.fulfill({
          contentType: 'application/octet-stream',
          body: rgb.subarray(start, start + chunkFrames * 288 * 288 * 3),
        });
      }
    }),
  );
  await page.goto(origin);
  const rows = await page.evaluate(
    async ({ count, chunkFrames, pts, scan, flashHead }) => {
      const { FilesetResolver, FaceLandmarker } =
        await import('/vendor/master-tracking/vision-local.mjs');
      const model = await FaceLandmarker.createFromOptions(
        await FilesetResolver.forVisionTasks('/vendor/master-tracking/wasm'),
        {
          baseOptions: {
            modelAssetPath: '/vendor/master-tracking/face_landmarker.task',
            delegate: flashHead ? 'CPU' : 'GPU',
          },
          runningMode: 'VIDEO',
          outputFaceBlendshapes: true,
          outputFacialTransformationMatrixes: true,
          numFaces: 2,
        },
      );
      const image = new ImageData(288, 288);
      const result = [];
      let bytes;
      let k = 0;
      for (let i = 0; i < count; i++) {
        if (i % chunkFrames === 0) {
          const response = await fetch('/frames?start=' + i);
          bytes = new Uint8Array(await response.arrayBuffer());
          if (bytes.length !== Math.min(chunkFrames, count - i) * 288 * 288 * 3)
            throw Error('Incomplete frame batch at ' + i);
          k = 0;
        }
        for (let j = 0; j < image.data.length; j += 4) {
          image.data[j] = bytes[k++];
          image.data[j + 1] = bytes[k++];
          image.data[j + 2] = bytes[k++];
          image.data[j + 3] = 255;
        }
        const sample = model.detectForVideo(image, (pts[i] - pts[0]) / 1000);
        if (sample.faceLandmarks.length !== 1) throw Error('Expected one face at frame ' + i);
        const face = sample.faceLandmarks[0];
        const m = sample.facialTransformationMatrixes[0].data;
        const xy = (id) => [Math.round(face[id].x * 288), Math.round(face[id].y * 288)];
        const [x, y] = xy(33),
          [u, v] = xy(263);
        const weights = Object.fromEntries(
          sample.faceBlendshapes[0].categories.map((c) => [c.categoryName, +c.score.toFixed(5)]),
        );
        result.push({
          i,
          ...(scan
            ? {
                ptsUs: pts[i],
                xyz: face.flatMap(({ x, y, z }) => [x, y, z]),
                transform: Array.from(m),
              }
            : {}),
          eyes: [xy(468), xy(473)],
          mouth: [xy(61), xy(291)],
          gap: xy(14)[1] - xy(13)[1],
          roll: Math.atan2(v - y, u - x),
          yaw: Math.atan2(m[8], m[10]),
          pitch: Math.atan2(-m[9], Math.hypot(m[8], m[10])),
          weights,
        });
      }
      model.close();
      return result;
    },
    { count, chunkFrames, pts, scan, flashHead },
  );
  for (const row of rows) {
    if (scan) {
      assert.equal(row.xyz.length, 478 * 3);
      assert.equal(row.transform.length, 16);
      assert.equal(Object.keys(row.weights).length, 52);
      assert.ok(
        [...row.xyz, ...row.transform, ...Object.values(row.weights)].every(Number.isFinite),
      );
    }
    for (const [x, y] of row.eyes)
      assert.ok(x >= 38 && x <= 250 && y >= 25 && y <= 145, 'Eye outside crop at ' + row.i);
    const [left, right] = row.mouth;
    const cx = (left[0] + right[0]) / 2,
      cy = (left[1] + right[1]) / 2;
    assert.ok(cx >= 56 && cx <= 232 && cy >= 145 && cy <= 258, 'Mouth outside crop at ' + row.i);
  }
  const marks = localPath(resolve(out, 'landmarks.json'), true);
  const pixels = localPath(resolve(out, 'face.rgb'), true);
  await mkdir(out, { recursive: true });
  await writeFile(marks, JSON.stringify(rows));
  await writeFile(pixels, rgb);
  console.log(
    rows.length,
    'frames',
    'gap',
    Math.min(...rows.map((r) => r.gap)),
    Math.max(...rows.map((r) => r.gap)),
  );
} finally {
  await browser.close();
}
