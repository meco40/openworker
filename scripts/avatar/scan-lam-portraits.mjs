// Local calibration of the eleven ordered portraits. Paths stay in the private scan directory.
import { chromium } from 'playwright';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assetFile, localPath, trackerRoute } from './asset-safety.mjs';
const [dir] = process.argv.slice(2);
const paths = JSON.parse(await readFile(assetFile(dir, 'paths.json'), 'utf8'));
if (!Array.isArray(paths) || paths.length !== 11) throw Error('Expected eleven portrait paths');
const portraits = paths.map((name) => {
  if (typeof name !== 'string' || !/\.(png|jpe?g)$/i.test(name))
    throw Error('Expected a PNG or JPEG');
  return assetFile(dir, name);
});
const browser = await chromium.launch({
  channel: 'chrome',
  args: ['--enable-gpu', '--force_high_performance_gpu'],
});
try {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const origin = 'http://127.0.0.1';
  await page.route(
    '**/*',
    trackerRoute((route, url) => {
      const match = /^\/ref([0-9]|10)$/.exec(url.pathname);
      if (match && !url.search) return route.fulfill({ path: portraits[Number(match[1])] });
    }),
  );
  await page.goto(origin);
  await page.evaluate(async () => {
    const { FilesetResolver, FaceLandmarker } =
      await import('/vendor/master-tracking/vision-local.mjs');
    window.model = await FaceLandmarker.createFromOptions(
      await FilesetResolver.forVisionTasks('/vendor/master-tracking/wasm'),
      {
        baseOptions: {
          modelAssetPath: '/vendor/master-tracking/face_landmarker.task',
          delegate: 'GPU',
        },
        outputFaceBlendshapes: true,
        outputFacialTransformationMatrixes: true,
        numFaces: 1,
      },
    );
  });
  const rows = [];
  for (let i = 0; i < paths.length; i++) {
    const data = await page.evaluate(async (i) => {
      const img = new Image();
      img.src = '/ref' + i;
      await img.decode();
      const c = document.createElement('canvas'),
        ctx = c.getContext('2d', { willReadFrequently: true });
      c.width = c.height = 640;
      const scale = 640 / Math.max(img.width, img.height);
      const w = img.width * scale,
        h = img.height * scale;
      ctx.drawImage(img, (640 - w) / 2, (640 - h) / 2, w, h);
      const det = window.model.detect(c);
      if (det.faceLandmarks[0]?.length !== 478) throw Error('Invalid portrait ' + (i + 1));
      const points = det.faceLandmarks[0].map((p) => [p.x * 640, p.y * 640, p.z * 640]);
      const m = det.facialTransformationMatrixes[0].data;
      const [x, y] = points[468],
        [u, v] = points[473];
      const d = Math.hypot(u - x, v - y);
      const angle = Math.atan2(v - y, u - x);
      const mid = [(x + u) / 2, (y + v) / 2];
      const norm = points.map(([a, b, z]) => [
        (((a - mid[0]) * Math.cos(angle) + (b - mid[1]) * Math.sin(angle)) * 96) / d,
        (((b - mid[1]) * Math.cos(angle) - (a - mid[0]) * Math.sin(angle)) * 96) / d,
        (z * 96) / d,
      ]);

      return {
        norm,
        yaw: Math.atan2(m[8], m[10]),
        smile: det.faceBlendshapes[0].categories.find((c) => c.categoryName === 'mouthSmileLeft')
          .score,
      };
    }, i);
    rows.push(data);
  }
  await writeFile(localPath(join(dir, 'features.json'), true), JSON.stringify(rows));
} finally {
  await browser.close();
}
