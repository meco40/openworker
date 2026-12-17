import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import checks from './mesh-live-checks.mjs';
import { checkSubject, checkTraining } from './workflow-checks.mjs';
const origin = 'http://127.0.0.1:39761';
const exportDir = path.resolve(process.env.CREATOR_TEST_EXPORT ?? 'out');
const artifact = process.env.MESH_QA_VIDEO ?? 'synthetic-tracker-motion.webm';
const tracking = path.resolve('public/vendor/master-tracking');
const file = (name) => {
  const actual = fs.realpathSync.native(path.resolve(fixtureRoot, name));
  assert.ok(actual.startsWith(fixtureRoot + path.sep), 'fixture must be inside the test directory');
  return fs.readFileSync(actual);
};
const mime = {
  '.html': 'text/html;charset=utf-8',
  '.txt': 'text/plain;charset=utf-8',
  '.mjs': 'application/javascript;charset=utf-8',
  '.js': 'application/javascript;charset=utf-8',
  '.css': 'text/css;charset=utf-8',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.task': 'application/octet-stream',
};
const fixtureRoot = fs.realpathSync.native(
  path.resolve(process.env.CREATOR_QA_FIXTURES ?? '.local/creator-mesh-fixtures'),
);
const plan = {
  breaths: [{ inhale: 1.6, exhale: 2.1, rest: 0.2, depth: 0.25 }],
  blinks: [{ wait: 3, close: 0.1, open: 0.2 }],
  targets: [{ hold: 4, x: 0, y: 0, yaw: 0, pitch: 0, roll: 0 }],
};
function hybridFixture() {
  const payload = Buffer.alloc(4 + 4 * (7 * 64 + 12 * 5 * 65 + 12 * 2 * 44 * 44 * 4));
  payload.write('HYB2', 0, 'ascii');
  const parts = [payload];
  for (const ref of ['1024x1024', '1024x1024', '1024x1024', '1024x1024', '176x2112', '1484x1842']) {
    const blob = fs.readFileSync(path.join(fixtureRoot, ref + '.jpg'));
    const size = Buffer.alloc(4);
    size.writeUInt32LE(blob.length);
    parts.push(size, blob);
  }
  return Buffer.concat(parts);
}
const hybrid = hybridFixture();
function describe(s) {
  if (typeof s === 'string') return { tag: s };
  if (typeof s !== 'object' || !s) return { tag: typeof s };
  const d = s.detection ?? s.result ?? s;
  const points = d.points ?? d.face;
  const p = points?.[1];
  const m = d.detail?.matrix;
  return {
    tag: s.type ?? s.kind ?? 'detection',
    cut: !!d.cut,
    candidateCount: d.faceCount ?? null,
    n: points?.length ?? 0,
    body: d.body?.length ?? 0,
    nose: p ? [p.x, p.y] : null,
    eyes: points?.[263] ? [points[33].x, points[33].y, points[263].x, points[263].y] : null,
    yaw: m ? (Math.atan2(m[8], m[10]) * 180) / Math.PI : null,
    points: points?.length === 478 ? points : undefined,
  };
}
async function inspect(page, name) {
  const result = await page.evaluate(() => ({
    workers: window.__meshQA.workers,
    unexpected: window.__meshQA.unexpected,
    callbacks: window.__meshQA.videoFrameCallbacks,
    paints: window.__meshQA.paints,
    transitions: window.__meshQA.transitions,
    video: [...document.querySelectorAll('video')].map((v) => ({
      time: v.currentTime,
      duration: v.duration,
      paused: v.paused,
      src: v.currentSrc,
    })),
    overlays: [...document.querySelectorAll('canvas')]
      .filter((e) => e.clientHeight)
      .map((v) => ({ width: v.width, height: v.height, label: v.getAttribute('aria-label') })),
  }));
  fs.writeFileSync(path.join(fixtureRoot, name + '.json'), JSON.stringify(result, null, 2));
  return result;
}
async function main() {
  const mode = process.env.MESH_QA_MODE ?? 'integration';
  assert.ok(
    [
      'integration',
      'baseline',
      'boot',
      'adversarial-strict',
      'adversarial-default',
      'adversarial-red',
      'training-native',
    ].includes(mode),
    'known local QA mode',
  );
  const forceCPU = process.env.MESH_QA_DISABLE_WEBGL === '1';
  const executablePath = process.env.CREATOR_QA_CHROMIUM ?? chromium.executablePath();
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    chromiumSandbox: true,
    args: [
      '--enable-gpu',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--no-default-browser-check',
      ...(forceCPU ? ['--disable-webgl'] : []),
    ],
  });
  const cdp = await browser.newBrowserCDPSession();
  const system = await cdp.send('SystemInfo.getInfo').catch(() => undefined);
  console.log(
    'runtime',
    JSON.stringify({
      browser: browser.version(),
      webgl: system?.gpu?.auxAttributes?.glRenderer ?? null,
      forceCPU,
    }),
  );
  const ctx = await browser.newContext({
    locale: 'de-DE',
    serviceWorkers: 'block',
    acceptDownloads: true,
    viewport: { width: 1440, height: 940 },
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(20000);
  const served = new Map();
  const outside = new Set();
  const missing = new Set();
  const errors = [];
  const errConsole = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errConsole.push(msg.text().slice(0, 200));
  });
  await ctx.routeWebSocket('**/*', (ws) => {
    ws.onMessage(() => {});
  });
  await ctx.route('**/*', async (r) => {
    const u = new URL(r.request().url()),
      p = u.pathname;
    if (u.origin !== origin) {
      outside.add(u.origin + p);
      return r.abort();
    }
    served.set(p, (served.get(p) ?? 0) + 1);
    if (p === '/')
      return r.fulfill({ contentType: mime['.html'], path: path.join(exportDir, 'index.html') });
    if (p === '/__rust/master-preview/motion.json') return r.fulfill({ json: plan });
    if (p === '/__rust/master-preview/hybrid.bin')
      return r.fulfill({ contentType: 'application/octet-stream', body: hybrid });
    if (p === '/api/config') return r.fulfill({ json: { ok: true, config: {} } });
    if (p.startsWith('/api/'))
      return r.fulfill({
        json: { ok: true, personas: [], sessions: [], channels: [], messages: [], data: [] },
      });
    const base = p.startsWith('/vendor/master-tracking/') ? tracking : exportDir;
    const rel = base === tracking ? p.slice('/vendor/master-tracking'.length) : p;
    if (base === tracking || p.startsWith('/_next/') || p === '/icon.svg' || p.endsWith('.txt')) {
      const asset = path.resolve(base, '.' + rel);
      if (asset.startsWith(base + path.sep) && fs.existsSync(asset) && fs.statSync(asset).isFile())
        return r.fulfill({
          contentType: mime[path.extname(p)] ?? 'application/octet-stream',
          path: asset,
        });
    }
    if (p === '/favicon.ico') return r.fulfill({ status: 204 });
    missing.add(p);
    return r.fulfill({ status: 404 });
  });
  await page.addInitScript({
    content:
      '(' +
      function (describeResponse) {
        const NativeWorker = globalThis.Worker;
        const log = { workers: [], unexpected: [] };
        globalThis.__meshQA = log;

        log.paints = [];
        log.transitions = [];
        const media = () =>
          [...document.querySelectorAll('video')].find(
            (v) => v.getAttribute('aria-label') === 'Referenzvideo',
          );
        const status = () => document.querySelector('[data-status][data-face]');
        const frame = (partial) => ({
          at: performance.now(),
          media: media()?.currentTime ?? null,
          source: media()?.currentSrc ?? null,
          paused: media()?.paused ?? null,
          status: status()?.dataset.status,
          face: status()?.dataset.face,
          ...partial,
        });
        let previous;
        const observe = new MutationObserver(() => {
          const el = status();
          const key = el
            ? el.dataset.status + '/' + el.dataset.face + '/' + media()?.currentSrc
            : 'absent';
          if (previous === key) return;
          previous = key;
          log.transitions.push(frame({ text: el?.innerText ?? '' }));
        });
        observe.observe(document, {
          subtree: true,
          attributes: true,
          attributeFilter: ['data-status', 'data-face'],
          childList: true,
        });
        const nativeCtx = CanvasRenderingContext2D.prototype;
        const paints = new WeakMap();
        for (const name of ['clearRect', 'lineTo', 'arc', 'stroke', 'fill']) {
          const native = nativeCtx[name];
          nativeCtx[name] = function (...args) {
            if (name === 'clearRect') {
              if (this.canvas.matches('[data-reference-mirrored] > canvas[aria-hidden="true"]')) {
                const row = frame({ lineTo: 0, arc: 0, stroke: 0, fill: 0 });
                paints.set(this, row);
                log.paints.push(row);
              }
            } else {
              const row = paints.get(this);
              if (row) {
                if (name === 'arc' && row.arc === 1)
                  row.nose = [args[0] / this.canvas.width, args[1] / this.canvas.height];
                row[name]++;
              }
            }
            return native.apply(this, args);
          };
        }

        // Transparent tracing only: original workers, messages and transferable bitmap all stay native.
        globalThis.Worker = class ObservedWorker extends NativeWorker {
          constructor(url, options) {
            super(url, options);
            const rec = {
              url: String(url),
              options: options ?? {},
              opened: performance.now(),
              posted: [],
              received: [],
              closed: null,
            };
            const requestQueue = [];
            this.__track = rec;
            this.__pending = requestQueue;
            log.workers.push(rec);
            this.addEventListener('message', (e) => {
              const request = requestQueue.shift();
              const result = describeResponse(e.data);
              const time = request?.time;
              const sample =
                Number.isFinite(time) &&
                [
                  [170, 330],
                  [2150, 2290],
                  [4300, 4400],
                  [5340, 5500],
                  [7390, 7540],
                ].some(([a, b]) => time >= a && time <= b) &&
                request.clip !== 'displayed';
              if (!sample) delete result.points;
              rec.received.push({ ...result, at: performance.now(), request });
            });
            this.addEventListener('error', (e) =>
              log.unexpected.push({ worker: rec.url, error: e.message ?? 'native worker error' }),
            );
          }
          postMessage(msg, ...transfer) {
            const source = [...document.querySelectorAll('video')].find(
              (v) => v.getAttribute('aria-label') === 'Referenzvideo',
            );
            const req = {
              kind: msg?.type ?? msg?.kind ?? (msg?.image ? 'detect' : 'init'),
              time: msg?.time ?? msg?.timestamp ?? null,
              ms: performance.now(),
              media: source?.currentTime ?? null,
              paused: source?.paused ?? null,
              source: source?.currentSrc ?? null,
              img: msg?.image ? [msg.image.width, msg.image.height] : null,
              accelerated: msg?.accelerated,
              clip: msg?.clip,
              reset: !!msg?.reset,
              keys: msg && typeof msg === 'object' ? Object.keys(msg) : [],
            };
            this.__track.posted.push(req);
            this.__pending.push(req);
            return super.postMessage(msg, ...transfer);
          }
          terminate() {
            this.__track.closed = performance.now();
            return super.terminate();
          }
        };
        if (typeof HTMLVideoElement.prototype.requestVideoFrameCallback === 'function') {
          const native = HTMLVideoElement.prototype.requestVideoFrameCallback;
          const cancel = HTMLVideoElement.prototype.cancelVideoFrameCallback;
          const callbacks = (log.videoFrameCallbacks = []);
          HTMLVideoElement.prototype.requestVideoFrameCallback = function (cb) {
            const reservation = {
              reg: performance.now(),
              src: this.currentSrc,
              media: null,
              at: null,
            };
            callbacks.push(reservation);
            return native.call(this, (now, data) => {
              reservation.media = data.mediaTime;
              reservation.at = now;
              cb(now, data);
            });
          };
          HTMLVideoElement.prototype.cancelVideoFrameCallback = function (id) {
            return cancel.call(this, id);
          };
        }
      }.toString() +
      ')(' +
      describe.toString() +
      ')',
  });
  const creator = page.getByRole('region', { name: 'Avatar Creator', exact: true });
  const source = creator.getByLabel('Referenzvideo', { exact: true });
  const btn = (name) => creator.getByRole('button', { name, exact: typeof name === 'string' });
  const timeline = creator.getByLabel('Zeitleiste', { exact: true });
  async function stage(name) {
    const trace = await inspect(page, mode + '-' + name);
    console.log(
      name,
      JSON.stringify({
        workers: trace.workers.map((w) => ({
          url: w.url.replace(/^.*\//, ''),
          posted: w.posted.length,
          received: w.received.length,
          faces: w.received.filter((r) => r.n === 478).length,
          missing: w.received.filter((r) => r.tag === 'detection' && r.n === 0).length,
          tags: [...new Set(w.received.map((r) => r.tag))],
          closed: w.closed !== null,
        })),
        video: trace.video,
        overlays: trace.overlays,
        unexpected: trace.unexpected,
      }),
    );
    return trace;
  }
  async function waitForSource() {
    await source.waitFor({ timeout: 150000 });
    await timeline.waitFor({ timeout: 150000 });
    await page.waitForFunction(
      () => {
        let v = document.querySelector('video[aria-label="Referenzvideo"]');
        return v?.readyState >= 2;
      },
      undefined,
      { timeout: 60000 },
    );
  }
  async function chooseFrame(index) {
    const str = String(index);
    await timeline.fill(str);
    const target = await timeline.getAttribute('aria-valuetext');
    assert.match(target, new RegExp('Messung ' + (index + 1) + ' von '));
    await page.waitForFunction(() => {
      let v = document.querySelector('video[aria-label="Referenzvideo"]');
      return v?.readyState >= 2 && !v.seeking;
    });
  }
  try {
    await page.goto(origin + '/?view=creator');
    await creator.waitFor();
    await btn('Korrekturen').waitFor();
    await creator
      .getByLabel('Material importieren', { exact: true })
      .waitFor({ state: 'attached' });
    if (mode === 'training-native') {
      await checkTraining({ page, creator, btn, stage, file, waitForSource });
      assert.deepEqual(errors, [], 'no unhandled page errors');
      assert.deepEqual([...outside], [], 'no third-party requests');
      assert.deepEqual([...missing], [], 'no missing asset');
      console.log('PASS', mode);
      return;
    }
    if (mode === 'boot') {
      await creator.getByLabel('Material importieren', { exact: true }).setInputFiles({
        name: 'boot.webm',
        mimeType: 'video/webm',
        buffer: file('no-face.webm'),
      });
    } else {
      await creator.getByLabel('Material importieren', { exact: true }).setInputFiles({
        name: artifact,
        mimeType: 'video/webm',
        buffer: file(artifact),
      });
    }
    await waitForSource();
    const indexed = await stage('indexed');
    assert.ok(
      [...served.keys()].some((p) => p.endsWith('/face_landmarker.task')),
      'real FaceLandmarker model served',
    );
    assert.ok(
      [...served.keys()].some((p) => p.endsWith('.wasm')),
      'real WebAssembly inference runtime served',
    );
    assert.ok(
      indexed.workers.some((w) => w.received.length > 10),
      'native worker performed scan',
    );
    if (mode === 'boot') return;
    if (mode.startsWith('adversarial-')) {
      await checkSubject({
        page,
        creator,
        source,
        btn,
        stage,
        chooseFrame,
        inspect,
        mode,
        artifact,
      });
      assert.deepEqual(errors, [], 'no unhandled page errors');
      assert.deepEqual([...outside], [], 'no third-party requests');
      assert.deepEqual([...missing], [], 'no missing asset');
      console.log('PASS', mode);
      return;
    }
    const fit = indexed.workers.reduce(
      (main, w) => (w.received.length > (main?.received.length ?? 0) ? w : main),
      null,
    );
    const samples = fit.received.filter((r) => r.request?.img && r.request.time > 0);
    const range = (from, to) =>
      samples.filter((s) => s.request.time >= 1000 * from && s.request.time <= 1000 * to);
    const coverage = (from, to) =>
      range(from, to).filter((s) => s.n === 478).length / Math.max(1, range(from, to).length);
    for (const [name, from, to, min, max] of [
      ['frontal', 0.15, 1.85, 0.9, 1],
      ['brief covered', 2.04, 2.13, 0, 0],
      ['reacquisition', 2.42, 3.8, 0.85, 1],
      ['blank', 4.15, 4.75, 0, 0],
      ['left', 5.15, 6.65, 0.85, 1],
      ['right', 7.05, 8.35, 0.85, 1],
      ['frontal again', 8.9, 10.65, 0.85, 1],
    ]) {
      const actual = coverage(from, to);
      console.log('coverage', name, actual, 'frames', range(from, to).length);
      assert.ok(range(from, to).length > 0, 'nonempty interval ' + name);
      assert.ok(actual >= min && actual <= max, name + ' coverage ' + actual);
    }
    const median = (values) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
    const yaw = (from, to) =>
      median(
        range(from, to)
          .filter((s) => s.n === 478)
          .map((s) => s.yaw),
      );
    const angles = { front: yaw(0.4, 1.3), left: yaw(5.35, 6.55), right: yaw(7.25, 8.25) };
    console.log('yaw', angles);
    assert.ok(Math.abs(angles.front) < 11, 'frontal yaw near zero');
    assert.ok(
      angles.left * angles.right < 0 && Math.abs(angles.left) > 13 && Math.abs(angles.right) > 13,
      'both actual yaw signs obtained',
    );
    const frontal = range(0.5, 1.8).filter((s) => s.n === 478);
    const drift = frontal
      .slice(1)
      .map((s, i) => Math.hypot(s.nose[0] - frontal[i].nose[0], s.nose[1] - frontal[i].nose[1]));
    const center = median(drift);
    const peak = Math.max(...drift);
    console.log('frontal normalized landmark position drift', { median: center, max: peak });
    assert.ok(center < 0.008 && peak < 0.025, 'not jumping on steady frontal segment');
    const indexAt = (second) => samples.findIndex((s) => s.request.time >= 1000 * second);
    await btn('3D-Netz').click();
    await chooseFrame(indexAt(0.7));
    const mesh = creator.getByLabel('Gesichtsnetz mit geschätzter Tiefe', { exact: true });
    await mesh.waitFor();
    await chooseFrame(indexAt(4.4));
    await creator.getByText(/Kein (vollständiges )?Gesichtsnetz/).waitFor();
    assert.equal(await mesh.isVisible(), false, 'no stale 3D geometry while absent');
    await chooseFrame(indexAt(5.7));
    await mesh.waitFor();
    await chooseFrame(indexAt(0.7));
    await mesh.waitFor();
    await page.screenshot({ path: path.join(fixtureRoot, mode + '-3d.png') });
    if (mode === 'integration') {
      await checks({
        page,
        creator,
        source,
        btn,
        timeline,
        stage,
        chooseFrame,
        indexAt,
        waitForSource,
        fixtureRoot,
        mode,
      });
    }
    assert.deepEqual(errors, [], 'no unhandled page errors');
    assert.deepEqual([...outside], [], 'no third-party requests');
    assert.deepEqual([...missing], [], 'no missing asset');
    console.log('PASS', mode);
  } catch (e) {
    console.log('failure DOM', (await creator.innerText().catch(() => '')).slice(-4400));
    await page.screenshot({ path: path.join(fixtureRoot, mode + '-failure.png') }).catch(() => {});
    await stage('failure');
    throw e;
  } finally {
    console.log(
      'diagnostics',
      JSON.stringify({
        browser: browser.version(),
        served: [...served].filter(([p]) => !p.includes('/_next/')),
        outside: [...outside],
        missing: [...missing],
        errors,
        errConsole: [...new Set(errConsole)].slice(0, 10),
      }),
    );
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e.stack);
  process.exitCode = 1;
});
