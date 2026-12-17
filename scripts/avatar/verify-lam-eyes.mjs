// Replay fixed simulation steps on the actual local LAM rig. No camera, microphone or chat data.
import { chromium } from 'playwright';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import tsCompiler from 'typescript-api';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createPerformance } from '../../src/modules/master/avatar/lamMotion.ts';
import { bustCrop } from '../../src/modules/master/avatar/lamBust.ts';
import { eyeMaterial } from '../../src/modules/master/avatar/lamEyes.ts';

const origin = 'http://betaclaw.localhost:' + Number(process.argv[2] || 3002);
const out = process.argv[3] || '.local/lam-test/acceptance/eyes';
await mkdir(out, { recursive: true });

function sequence(x, y, yaw, pitch, wait, speaking = false, secondWait = 3) {
  const motion = createPerformance({
    breaths: [{ inhale: 1.6, exhale: 2, rest: 0.4, depth: 0 }],
    blinks: [
      { wait, close: 0.09, open: 0.15 },
      { wait: secondWait, close: 0.09, open: 0.15 },
      { wait: 3, close: 0.09, open: 0.15 },
    ],
    targets: [{ hold: 5, x, y, yaw, pitch, roll: 0 }],
  });
  return (dt) => {
    const weights = { jawOpen: speaking ? 0.25 : 0 };
    motion.step(speaking ? 'speaking' : 'idle', speaking ? 0.55 : 0, dt, false, weights);
    return { weights, ...motion.pose };
  };
}
const groups = {};
const failures = [];
for (const speaking of [false, true])
  for (const yaw of [0, 3, -3]) {
    const frames = [];
    for (const y of [4, 0, -4]) {
      for (const x of [-6, 0, 6]) {
        const step = sequence(x, y, yaw, yaw / 2, 10, speaking);
        for (let i = 0; i < 120; i++) step(1 / 30);
        frames.push(step(1 / 30));
      }
    }
    groups[(speaking ? 'gazeSpeech' : 'gaze') + yaw] = frames;
  }
for (const hz of [30, 60, 120, 0]) {
  const step = sequence(0, 0, 0, 0, 0.06);
  const frames = [];
  let t = 0;
  while (t < 0.4) {
    const dt = hz ? 1 / hz : t > 0.11 && t < 0.14 ? 0.08 : 1 / 30;
    t += dt;
    frames.push({ ...step(dt), t });
  }
  groups[hz ? 'blink' + hz : 'stall'] = frames;
}
// Isolated comparisons, never scheduled by the live assistant.
const twice = sequence(0, 0, 0, 0, 0.06, false, 0.085);
groups.double = Array.from({ length: 23 }, (_, i) => ({ ...twice(1 / 30), t: (i + 1) / 30 }));
groups.partial = groups.blink30.map((frame) => {
  const weights = { ...frame.weights };
  weights.eyeBlinkLeft *= 0.58;
  weights.eyeBlinkRight *= 0.58;
  return { ...frame, weights };
});
// For this portrait only. Compare direction, not absolute gaze angles:
// the visible area of the blue-grey iris changes with lid position.
function checkGrid(points) {
  for (const side of [0, 1]) {
    for (let i = 0; i < 3; i++) {
      const [left, centre, right] = [0, 1, 2].map((j) => points[3 * i + j][side].x);
      const [top, middle, bottom] = [0, 1, 2].map((j) => points[3 * j + i][side].y);
      if (!(left < centre && centre < right && top < middle && middle < bottom)) return false;
    }
  }
  return true;
}
const measurements = {};
const browser = await chromium.launch({
  channel: 'chrome',
  args: ['--enable-gpu', '--disable-software-rasterizer', '--force_high_performance_gpu'],
});
try {
  const page = await browser.newPage({
    viewport: { width: 800, height: 900 },
    serviceWorkers: 'block',
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (/Shader Error|GL_INVALID|WebGL: INVALID/.test(m.text()))
      errors.push(m.text().slice(0, 1000));
  });
  for (const name of [
    'lamDetail.ts',
    'lamDetailWeights.ts',
    'lamBust.ts',
    'lamEyes.ts',
    'lamScan.ts',
    'lamScanWeights.ts',
    'lamRetarget.ts',
  ]) {
    const ts = await readFile(
      new URL('../../src/modules/master/avatar/' + name, import.meta.url),
      'utf8',
    );
    const body = tsCompiler
      .transpileModule(ts, {
        compilerOptions: {
          target: tsCompiler.ScriptTarget.ESNext,
          module: tsCompiler.ModuleKind.ESNext,
        },
      })
      .outputText.replace(/['"]three['"]/, "'./three.module.js'");
    await page.route(origin + '/' + name, (r) =>
      r.fulfill({ contentType: 'text/javascript', body }),
    );
  }
  for (const name of ['three.module.js', 'three.core.js']) {
    await page.route(origin + '/' + name, (r) =>
      r.fulfill({ contentType: 'text/javascript', path: 'node_modules/three/build/' + name }),
    );
  }
  await page.route(origin + '/', (r) =>
    r.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><style>body{margin:0}main{position:relative;width:800px;height:900px}</style><main><canvas></canvas></main>',
    }),
  );
  await page.goto(origin);
  const gpu = await page.evaluate(async (bust) => {
    const root = '/__rust/master-preview/';
    const { SplatRenderer } = await import(root + 'avatarz.js');
    const avatar = new SplatRenderer({ finish: false, bust, backgroundColor: '0x858789' });
    avatar.mount(document.querySelector('canvas'));
    await avatar.setAvatar(root + 'Master.zip');
    avatar.life.level = 0;
    window.avatar = avatar;
    const gl = avatar.renderer.viewer.renderer.domElement.getContext('webgl2');
    return gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL);
  }, bustCrop);
  console.log(gpu);
  const reference = process.argv.find((arg) => arg.startsWith('--reference='));
  if (reference) {
    const poses = JSON.parse(await readFile(reference.slice('--reference='.length), 'utf8'));
    await replayReference(page, poses);
  }
  const shaders = await page.evaluate(() => {
    const material = window.avatar.renderer.viewer.splatMesh.material;
    return [material.vertexShader, material.fragmentShader];
  });
  const eyes = eyeMaterial(...shaders);
  assert.notEqual(eyes.fragment, shaders[1], 'Missing Master iris shader');
  await page.evaluate(({ vertex, fragment }) => {
    const material = window.avatar.renderer.viewer.splatMesh.material;
    material.vertexShader = vertex;
    material.fragmentShader = fragment;
    material.needsUpdate = true;
  }, eyes);
  await page.waitForFunction(
    () => window.avatar.renderer.viewer.splatMesh.material.uniforms.fadeInComplete.value === 1,
  );
  const detail = await page.evaluate(async () => {
    const { mountDetail } = await import('/lamDetail.ts');
    const avatar = window.avatar;
    const viewer = avatar.renderer.viewer;
    const sheet = document.createElement('canvas');
    sheet.width = 512;
    sheet.height = 3 * 222;
    const ctx = sheet.getContext('2d', { willReadFrequently: true });
    const original = viewer.render;
    const changes = [];
    for (const [i, jaw] of [0, 0.18, 0.31].entries()) {
      avatar.weights.jawOpen = jaw;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      // Capture the exact same frame either side of the neural pass.
      viewer.render = function () {
        original.call(viewer);
        ctx.drawImage(viewer.renderer.domElement, 272, 192, 256, 222, 0, 222 * i, 256, 222);
      };
      const release = mountDetail(viewer);
      viewer.render();
      ctx.drawImage(viewer.renderer.domElement, 272, 192, 256, 222, 256, 222 * i, 256, 222);
      release();
      viewer.render = original;
      const areas = {};
      for (const [name, x, y, w, h] of [
        ['eye', 50, 50, 154, 38],
        ['lip', 83, 150, 90, 54],
        ['incisors', 116, 170, 23, 8],
        ['cavity', 100, 169, 10, 7],
        ['outside', 0, 0, 256, 8],
      ]) {
        const pixels = (off) => ctx.getImageData(x + off, y + 222 * i, w, h).data;
        const a = pixels(0),
          b = pixels(256);
        let total = 0,
          peak = 0;
        for (let k = 0; k < a.length; k++) {
          if (k % 4 === 3) continue;
          const d = Math.abs(a[k] - b[k]);
          total += d;
          peak = Math.max(peak, d);
        }
        areas[name] = { mean: total / (w * h * 3), peak };
      }
      changes.push(areas);
    }
    mountDetail(viewer);
    return { image: sheet.toDataURL().split(',')[1], changes };
  });
  console.log('detail', detail.changes);
  await writeFile(join(out, 'detail.png'), Buffer.from(detail.image, 'base64'));
  assert.deepEqual(errors, []);
  for (const sample of detail.changes) {
    assert.equal(sample.outside.peak, 0);
    for (const area of [sample.eye, sample.lip]) assert.ok(area.mean > 0.5 && area.peak <= 24);
  }
  const open = detail.changes[2];
  assert.ok(open.incisors.mean > 1 && open.cavity.mean > 1, 'Missing intraoral detail');
  for (const [name, frames] of Object.entries(groups)) {
    const result = await page.evaluate(
      async ({ frames, cols }) => {
        const avatar = window.avatar;
        const viewer = avatar.renderer.viewer;
        const sheet = document.createElement('canvas');
        const w = 256,
          h = 90;
        sheet.width = cols * w;
        sheet.height = Math.ceil(frames.length / cols) * h;
        const ctx = sheet.getContext('2d');
        const samples = [];
        const points = [];
        for (const [i, pose] of frames.entries()) {
          avatar.life.neckPose = (bones) =>
            Object.fromEntries(
              bones.map((b, k) => {
                const fraction = (2 * (k + 1)) / (bones.length * (bones.length + 1));
                return [b, [pose.pitch * fraction, pose.yaw * fraction, 0]];
              }),
            );
          Object.assign(avatar.weights, pose.weights);
          await new Promise(requestAnimationFrame);
          await new Promise(requestAnimationFrame);
          const uniforms = viewer.splatMesh.material.uniforms;
          samples.push([uniforms.eyeBlinkLeft.value, uniforms.eyeBlinkRight.value]);
          const left = (i % cols) * w,
            top = Math.floor(i / cols) * h;
          ctx.drawImage(viewer.renderer.domElement, 272, 216, w, h, left, top, w, h);
          if (cols === 3) {
            const offset = Math.round(((pose.yaw * 180) / Math.PI) * 2.7);
            points.push(
              [81, 177].map((cx) => {
                const data = ctx.getImageData(
                  left + cx + offset - 14,
                  top + 43 + Math.round(offset / 2) - 10,
                  29,
                  21,
                ).data;
                let mass = 0,
                  x = 0,
                  y = 0;
                for (let k = 0; k < data.length; k += 4) {
                  const weight =
                    Math.max(0, 146 - data[k]) *
                    Math.min(1, Math.max(0, (data[k + 2] - data[k] + 20) / 20));
                  mass += weight;
                  x += weight * ((k / 4) % 29);
                  y += weight * Math.floor(k / 4 / 29);
                }
                if (!mass) throw new Error('Empty iris sample');
                return { x: x / mass, y: y / mass };
              }),
            );
          }
        }
        return { samples, points, image: sheet.toDataURL().split(',')[1] };
      },
      { frames, cols: name.startsWith('gaze') ? 3 : 5 },
    );
    const peaks = [0, 1].map((side) => Math.max(...result.samples.map((pair) => pair[side])));
    console.log(name, peaks);
    await writeFile(join(out, name + '.png'), Buffer.from(result.image, 'base64'));
    measurements[name] = { samples: result.samples, points: result.points };
    if (name.startsWith('gaze')) {
      if (!checkGrid(result.points)) failures.push(name);
    } else if (name === 'partial') {
      if (!peaks.every((x) => Math.abs(x - 0.58) < 0.001)) failures.push(name);
    } else {
      const closed = result.samples.map((pair) => Math.min(...pair) >= 0.99);
      const contacts = closed.filter((shut, i) => shut && !closed[i - 1]).length;
      if (contacts !== (name === 'double' ? 2 : 1) || closed.at(-1)) failures.push(name);
    }
  }
  await writeFile(
    join(out, 'motion.json'),
    JSON.stringify({ gpu, bustCrop, groups, measurements, detail: detail.changes }),
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(failures, []);
} finally {
  await browser.close();
}

// Optional local retargeting check. Only numerical poses reach the preview.
// The speech solver and idle controller stay out of this isolated recording.
async function replayReference(page, poses) {
  const folder = join(out, 'retarget');
  await mkdir(folder, { recursive: true });
  // Subtract the static camera angle. Keep the LAM head inside its frontal
  // range when the subject leans into the camera or turns away.
  const centre = (axis) =>
    poses.map((p) => p[axis] ?? 0).sort((a, b) => a - b)[Math.floor(poses.length / 2)];
  const pitch0 = centre('pitch'),
    yaw0 = centre('yaw');
  const distance = ([a, b]) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  await page.waitForFunction(
    () => window.avatar.renderer.viewer.splatMesh.material.uniforms.fadeInComplete.value === 1,
  );
  await page.evaluate(async (scan) => {
    const { mountBust } = await import('/lamBust.ts');
    window.retargetFace = (await import('/lamRetarget.ts')).retargetFace;
    window.useScan = scan;
    window.originalNeck = window.avatar.life.neckPose;
    window.originalWeights = { ...window.avatar.weights };
    const atlas = await fetch('/__rust/master-preview/bust.rgba');
    window.torso = mountBust(window.avatar.renderer.viewer, await atlas.arrayBuffer(), scan);
  }, process.argv.includes('--scan'));
  for (const [i, row] of poses.entries()) {
    const smooth = (key) =>
      0.6 * (row[key] ?? 0) +
      0.2 * (poses[i - 1]?.[key] ?? row[key] ?? 0) +
      0.2 * (poses[i + 1]?.[key] ?? row[key] ?? 0);
    const pitch = Math.min(0.08, Math.max(-0.08, (smooth('pitch') - pitch0) * 0.65));
    const yaw = Math.min(0.12, Math.max(-0.12, (smooth('yaw') - yaw0) * 0.62));
    const span = Math.max(50, distance(row.eyes));
    const width = distance(row.mouth) / span;
    // Suppress one-frame landmark spikes while retaining fast lid closures.
    const weights = {};
    for (const [key, value] of Object.entries(row.weights)) {
      const before = poses[i - 1]?.weights[key] ?? value;
      const after = poses[i + 1]?.weights[key] ?? value;
      weights[key] = key.startsWith('eyeBlink') ? value : 0.6 * value + 0.2 * (before + after);
    }
    const png = await page.evaluate(
      async ({ weights: w, roll, gap, pitch, yaw, width }) => {
        const avatar = window.avatar,
          viewer = avatar.renderer.viewer;
        avatar.life.neckPose = (bones) =>
          Object.fromEntries(
            bones.map((b, k) => [
              b,
              [pitch, yaw, -0.96 * roll].map(
                (angle) => (angle * 2 * (k + 1)) / (bones.length * (bones.length + 1)),
              ),
            ]),
          );
        Object.assign(
          avatar.weights,
          window.retargetFace(w, gap, width, pitch, yaw, window.useScan),
        );
        window.torso.move(0, 0, w);
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        const canvas = document.createElement('canvas');
        canvas.width = 448;
        canvas.height = 540;
        canvas
          .getContext('2d')
          .drawImage(viewer.renderer.domElement, 176, 56, 448, 540, 0, 0, 448, 540);
        return canvas.toDataURL().split(',')[1];
      },
      { weights, roll: smooth('roll'), gap: (row.gap * 86) / span, pitch, yaw, width },
    );
    await writeFile(join(folder, String(i).padStart(3, '0') + '.png'), Buffer.from(png, 'base64'));
  }
  await page.evaluate(async () => {
    window.torso.dispose();
    const avatar = window.avatar;
    for (const key of Object.keys(avatar.weights))
      avatar.weights[key] = window.originalWeights[key] ?? 0;
    avatar.life.neckPose = window.originalNeck;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
}
