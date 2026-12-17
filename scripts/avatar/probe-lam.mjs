// Local R2/R6 check. Only the AvatarZ browser bundle and the chosen ZIP reach the page.
import { chromium } from 'playwright';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { assetFile, localPath } from './asset-safety.mjs';
import { join } from 'node:path';

const [bundle, zip, output, height = '0.39', centerY = '0.45'] = process.argv.slice(2);
if (!output)
  throw new Error(
    'Aufruf: node scripts/avatar/probe-lam.mjs dist-browser avatar.zip Ausgabeordner [Höhe] [Mitte]',
  );
const bust = { height: Number(height), centerY: Number(centerY) };
if (!(bust.height > 0 && bust.height <= 1 && bust.centerY >= 0 && bust.centerY <= 1))
  throw new Error('Ungültiger Bildausschnitt');
const model = await readFile(localPath(zip));
await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  channel: process.env.AVATAR_BROWSER || 'chrome',
  args: ['--enable-gpu', '--disable-software-rasterizer', '--force_high_performance_gpu'],
});
try {
  const page = await browser.newPage({
    viewport: { width: 800, height: 900 },
    serviceWorkers: 'block',
  });
  page.on('pageerror', (error) => console.error(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') console.error(message.text().slice(0, 300));
  });
  const origin = 'http://127.0.0.1';
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/')
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><style>body{margin:0;background:#858789}main{position:relative;width:100vw;height:100vh;overflow:hidden}</style><main><canvas></canvas></main>',
      });
    if (url.pathname === '/portrait.zip')
      return route.fulfill({ contentType: 'application/zip', body: model });
    if (/^\/[\w.-]+\.js$/.test(url.pathname))
      return route.fulfill({
        contentType: 'application/javascript',
        path: assetFile(bundle, url.pathname.slice(1)),
      });
    return route.abort();
  });
  await page.goto(origin);
  const gpu = await page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (!gl) throw new Error('Kein WebGL2');
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  });
  console.log(gpu);
  await page.evaluate(async (crop) => {
    const { SplatRenderer } = await import('/avatarz.js');
    const renderer = new SplatRenderer({ finish: false, bust: crop, backgroundColor: '0x858789' });
    renderer.mount(document.querySelector('canvas'));
    await renderer.setAvatar('/portrait.zip');
    renderer.setState('listening');
    let prev = performance.now();
    const visemes = new Float32Array(15);
    window.pose = (weights) => {
      // Isolate facial controls after the live sequence, without changing the model.
      renderer.life.level = 0;
      window.fixedWeights = weights;
    };
    const frame = (t) => {
      renderer.frame(
        { t, visemes, jawOpen: 0, energy: 0, speaking: false },
        Math.min(0.05, (t - prev) / 1000),
      );
      if (window.fixedWeights) {
        for (const key of Object.keys(renderer.weights)) renderer.weights[key] = 0;
        Object.assign(renderer.weights, window.fixedWeights);
      }
      prev = t;
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    window.aim = (x, y) =>
      renderer.setAttention({
        present: true,
        x,
        y,
        near: 0,
        facing: 1,
        smile: 0,
        browUp: 0,
        talking: false,
        absentFor: 0,
      });
    window.aim(0, 0);
  }, bust);
  await page.waitForTimeout(1800);
  await page.screenshot({ path: join(output, 'front.png') });
  const stats = await page.evaluate(async () => {
    const canvas = document.querySelector('main canvas:last-of-type:not(main > canvas)');
    if (!canvas) throw new Error('Kein AvatarZ-Canvas');
    const stream = canvas.captureStream(60);
    const recorder = new MediaRecorder(stream, {
      mimeType: 'video/webm;codecs=vp9',
      videoBitsPerSecond: 10000000,
    });
    const chunks = [];
    recorder.ondataavailable = (e) => chunks.push(e.data);
    const finished = new Promise((resolve) => {
      recorder.onstop = resolve;
    });
    recorder.start();
    const deltas = [];
    let then = performance.now();
    const start = then;
    for (const [x, y] of [
      [0, 0],
      [-1, 0],
      [-1, -1],
      [0, -1],
      [1, -1],
      [1, 0],
      [1, 1],
      [0, 1],
      [-1, 1],
      [0, 0],
    ]) {
      window.aim(x * 0.32, y * 0.26);
      const end = then + 950;
      while (then < end) {
        await new Promise(requestAnimationFrame);
        const now = performance.now();
        deltas.push(now - then);
        then = now;
      }
    }
    recorder.stop();
    await finished;
    stream.getTracks().forEach((track) => track.stop());
    const blob = new Blob(chunks);
    const reader = new FileReader();
    const loaded = new Promise((resolve) => {
      reader.onload = () => resolve(reader.result);
    });
    reader.readAsDataURL(blob);
    window.clip = (await loaded).split(',')[1];
    return {
      width: canvas.width,
      height: canvas.height,
      seconds: (then - start) / 1000,
      animationCallbacksPerSecond: (1000 * deltas.length) / (then - start),
      p95ms: deltas.sort((a, b) => a - b)[Math.ceil(0.95 * deltas.length) - 1],
    };
  });
  const clip = Buffer.from(await page.evaluate(() => window.clip), 'base64');
  if (!clip.length) throw new Error('Leere Aufnahme');
  await writeFile(join(output, 'gaze.webm'), clip);
  const poses = {
    neutral: {},
    blink: { eyeBlinkLeft: 1, eyeBlinkRight: 1 },
    jaw: { jawOpen: 0.4 },
    gazeSide: { eyeLookInLeft: 0.6, eyeLookOutRight: 0.6 },
  };
  for (const [name, weights] of Object.entries(poses)) {
    await page.evaluate((pose) => window.pose(pose), weights);
    await page.waitForTimeout(350);
    await page.screenshot({ path: join(output, name + '.png') });
  }
  await writeFile(
    join(output, 'metrics.json'),
    JSON.stringify({ gpu, bust, poses, ...stats }, null, 2),
  );
  console.log(stats);
} finally {
  await browser.close();
}
