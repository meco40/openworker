// Run against the local debug gateway. Record only the model canvas and the
// two synthetic fixtures. No microphone, camera, chat text or system audio.
import { chromium } from 'playwright';
import { createHash } from 'node:crypto';
import { mkdir, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const port = Number(process.argv[2] || 3002);
const reactions = process.argv.includes('--reactions');
const scan = process.argv.includes('--scan');
const chat = reactions || process.argv.includes('--chat');
const option = (key) =>
  process.argv.find((arg) => arg.startsWith(key + '='))?.slice(key.length + 1);
const fixtures = option('--fixtures');
const stopMs = Number(option('--stop-ms') ?? 825);
assert.ok(Number.isFinite(stopMs) && stopMs >= 0 && stopMs < 11000);
const out = join(
  option('--out') || '.local/lam-test/acceptance',
  reactions ? 'reactions' : chat ? 'chat' : '',
);
await mkdir(out, { recursive: true });
const browser = await chromium.launch({
  channel: 'chrome',
  args: [
    '--enable-gpu',
    '--disable-software-rasterizer',
    '--force_high_performance_gpu',
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
  ],
});
try {
  const page = await browser.newPage({
    viewport: { width: 1540, height: 940 },
    serviceWorkers: 'block',
  });
  const errors = [];
  // Use the same timestamped PCM and movement plan in both A/B runs.
  if (fixtures) {
    await page.route('**/__rust/master-preview/motion.json', (r) =>
      r.fulfill({
        path: join(fixtures, 'motion.json'),
        contentType: 'application/json',
      }),
    );
    for (const lang of ['de', 'en']) {
      await page.route('**/__rust/master-preview/voice-' + lang, (r) =>
        r.fulfill({
          path: join(fixtures, chat ? 'chat' : '', lang + '.bin'),
          contentType: 'application/octet-stream',
        }),
      );
    }
  }
  if (chat) {
    // Exercise read-aloud with a known reply, never record a stored conversation.
    const reply = 'Please put my blue bag by the piano. Meet me by the big maple tree.';
    const agentMessage = { role: 'agent', id: 'example', conversationId: 'sample', content: reply };
    if (reactions) {
      // Isolate both transport paths before loading the app. No microphone or model calls.
      await page.routeWebSocket(/\/ws(\?|$)/, (ws) => ws.close());
      await page.route('**/api/**', (r) =>
        r.request().method() === 'GET' ? r.fallback() : r.abort(),
      );
      await page.addInitScript(() => {
        navigator.mediaDevices.getUserMedia = () => Promise.reject(new Error('No capture'));
        window.SpeechRecognition = window.webkitSpeechRecognition = class {
          start() {
            window.finishDictation = () => {
              const result = {
                0: { transcript: 'What should I do next?' },
                length: 1,
                isFinal: true,
              };
              this.onresult({ resultIndex: 0, results: [result] });
              this.onend();
            };
          }
          abort() {
            this.onend?.();
          }
        };
      });
      await page.route('**/api/channels/messages', async (r) => {
        const { content, conversationId } = r.request().postDataJSON();
        if (conversationId !== 'sample' || content !== 'What should I do next?') return r.abort();
        await new Promise((resolve) => setTimeout(resolve, 2400));
        await r.fulfill({
          json: {
            ok: true,
            userMessage: { role: 'user', id: 'question', conversationId, content },
            agentMessage,
          },
        });
      });
    }
    await page.route('**/api/master/conversations', (r) =>
      r.fulfill({
        json: {
          ok: true,
          personaId: 'example',
          models: [],
          profileId: 'a',
          conversations: [{ id: 'sample', title: 'Sprachtest', modelOverride: null }],
        },
      }),
    );
    await page.route('**/api/channels/messages?conversationId=sample', (r) =>
      r.fulfill({
        json: {
          ok: true,
          messages: reactions ? [] : [agentMessage],
        },
      }),
    );
    await page.route('**/__rust/master-preview/voice-*', (r) =>
      r.request().postData() === reply ? r.fallback() : r.abort(),
    );
  }
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (m) => {
    if (/Shader Error|GL_INVALID|WebGL: INVALID/.test(m.text()))
      errors.push(m.text().slice(0, 1000));
  });
  await page.addInitScript(() => {
    window.blocks = [];
    const WorkerImpl = window.Worker;
    window.Worker = class extends WorkerImpl {
      constructor(...args) {
        super(...args);
        this.addEventListener('message', ({ data: d }) => {
          if (d?.values instanceof Float32Array)
            window.blocks.push({
              turn: d.id,
              start: d.start,
              ms: d.ms,
              values: Array.from(d.values),
            });
        });
      }
    };
  });
  const start = Date.now();
  await page.goto('http://betaclaw.localhost:' + port + '/?view=master' + (scan ? '&scan=1' : ''), {
    waitUntil: 'domcontentloaded',
  });
  const box = page.locator('[aria-label="LAM 3D Vorschau"]');
  const canvas = box.locator('canvas:visible');
  await canvas.waitFor({ timeout: 30000 });
  const ready = page.getByRole('button', { name: 'Deutsche Sprachprobe' });
  await page.waitForFunction(
    () => document.querySelector('[aria-label="Deutsche Sprachprobe"]')?.disabled === false,
    null,
    { timeout: 60000 },
  );
  const driver = await ready.getAttribute('title');
  const device = await canvas.evaluate((c) => {
    const gl = c.getContext('webgl2');
    return gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL);
  });
  const startup = Date.now() - start;
  console.log({ device, driver, startup });
  assert.match(device, /5060 Ti/);
  assert.match(driver, /WebGPU/);
  if (scan && !chat) {
    const smile = box.getByRole('button', { name: 'Lächeln' });
    await smile.click({ timeout: 5000 });
    await page.waitForTimeout(930);
    await canvas.screenshot({ path: join(out, 'smile.png') });
    await page.waitForTimeout(1200);
    await canvas.screenshot({ path: join(out, 'rest.png') });
    assert.deepEqual(errors, []);
  }
  const runs = [];
  page.on('response', async (response) => {
    const voice = response.url().match(/\/master-preview\/voice-(de|en)$/)?.[1];
    if (voice && response.ok()) await writeFile(join(out, voice + '.bin'), await response.body());
  });
  const scenes = chat ? ['en'] : fixtures ? ['de', 'en', 'stop'] : ['idle', 'de', 'en', 'stop'];
  for (const scene of scenes) {
    await canvas.evaluate(async (c, idle) => {
      const ac = new AudioContext();
      await ac.resume();
      const mixed = ac.createMediaStreamDestination();
      const silence = ac.createConstantSource();
      silence.offset.value = 0;
      silence.connect(mixed);
      silence.start();
      window.startedSample = false;
      const stream = c.captureStream(30);
      if (!idle) stream.addTrack(mixed.stream.getAudioTracks()[0]);
      const rec = new MediaRecorder(stream, {
        mimeType: idle ? 'video/webm;codecs=vp8' : 'video/webm;codecs=vp8,opus',
        videoBitsPerSecond: 5500000,
      });
      const chunks = [];
      rec.ondataavailable = (e) => chunks.push(e.data);
      const connect = AudioNode.prototype.connect;
      const draw = WebGL2RenderingContext.prototype.drawElementsInstanced;
      const stamps = [];
      const audible = [];
      const feeds = [];
      WebGL2RenderingContext.prototype.drawElementsInstanced = function (...args) {
        if (this.canvas === c) stamps.push(performance.now());
        return draw.apply(this, args);
      };
      AudioNode.prototype.connect = function (node, ...args) {
        if (node === this.context.destination && this instanceof AudioBufferSourceNode) {
          const tap = this.context.createMediaStreamDestination();
          connect.call(this, tap);
          const input = ac.createMediaStreamSource(tap.stream);
          connect.call(input, mixed);
          feeds.push(input);
          audible.push(this.buffer.duration);
          window.startedSample = true;
        }
        return connect.call(this, node, ...args);
      };
      const start = performance.now();
      const label = c.closest('figure').querySelector('output');
      const states = [];
      const observe = () => {
        if (states.at(-1)?.label !== label.textContent)
          states.push({ label: label.textContent, ms: Math.round(performance.now() - start) });
      };
      observe();
      const observer = new MutationObserver(observe);
      observer.observe(label, { childList: true, characterData: true, subtree: true });
      let stoppedAt;
      const onClick = (e) => {
        if (e.target.closest('button')?.textContent.includes('Stopp'))
          stoppedAt = performance.now() - start;
      };
      document.addEventListener('click', onClick, true);
      window.finish = async () => {
        observer.disconnect();
        document.removeEventListener('click', onClick, true);
        const elapsed = performance.now() - start;
        AudioNode.prototype.connect = connect;
        WebGL2RenderingContext.prototype.drawElementsInstanced = draw;
        const ended = new Promise((resolve) => {
          rec.onstop = resolve;
        });
        rec.stop();
        await ended;
        for (const t of stream.getTracks()) t.stop();
        for (const f of feeds) f.disconnect();
        await ac.close();
        const url = URL.createObjectURL(new Blob(chunks, { type: 'video/webm' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = 'motion.webm';
        a.click();
        const intervals = stamps
          .slice(1)
          .map((t, i) => t - stamps[i])
          .sort((a, b) => a - b);
        return {
          elapsed,
          states,
          stoppedAt,
          frames: stamps.length,
          fps: (1000 * stamps.length) / elapsed,
          p95: intervals[Math.floor(intervals.length * 0.95)],
          max: intervals.at(-1),
          audible,
          blocks: window.blocks.splice(0),
        };
      };
      rec.start();
    }, scene === 'idle');
    // Let Chrome's encoder start before an instantaneous fixture response.
    // Real synthesis already provides this lead time.
    if (fixtures) await page.waitForTimeout(1500);
    if (scene === 'idle') await page.waitForTimeout(60000);
    else if (chat) {
      await page.locator('select:has(option[value=en])').selectOption(scene);
      if (reactions) {
        await page.getByRole('button', { name: 'Diktieren', exact: true }).click({ timeout: 5000 });
        await box.getByText('Hört zu').waitFor({ timeout: 3000 });
        await page.waitForTimeout(2100);
        await page.evaluate(() => window.finishDictation());
        await page.getByRole('button', { name: 'Senden', exact: true }).click({ timeout: 5000 });
        await box.getByText('Denkt nach').waitFor({ timeout: 3000 });
      }
      const read = page.getByRole('button', { name: 'Letzte Antwort vorlesen' });
      // A freshly submitted question must speak automatically. Loading an
      // existing transcript still requires the explicit read-aloud button.
      if (!reactions) await read.click();
      await page.waitForFunction(() => window.startedSample, null, { timeout: 10000 });
      await read.waitFor({ timeout: 18000 });
      await page.waitForTimeout(400);
    } else {
      const language = scene === 'en' ? 'Englische' : 'Deutsche';
      const button = page.getByRole('button', { name: language + ' Sprachprobe' });
      await button.click();
      const stop = page.getByRole('button', { name: /Stopp ·/ });
      await stop.waitFor({ timeout: 3000 });
      await page.waitForFunction(() => window.startedSample, null, { timeout: 10000 });
      if (scene === 'stop') {
        await page.waitForTimeout(stopMs);
        await stop.click();
      }
      await button.waitFor({ timeout: 18000 });
      await page.waitForTimeout(400);
    }
    const downloading = page.waitForEvent('download');
    const result = await page.evaluate(() => window.finish());
    if (reactions) {
      console.log(result.states);
      assert.deepEqual(
        result.states.map((s) => s.label).filter((s) => s !== 'Bereit'),
        ['Hört zu', 'Denkt nach', 'Spricht'],
      );
      assert.equal(result.states.at(-1).label, 'Bereit');
    }
    const hash = createHash('sha256');
    for (const block of result.blocks) {
      hash.update(new Float32Array(block.values));
      delete block.values;
    }
    result.trackHash = hash.digest('hex');
    await (await downloading).saveAs(join(out, scene + '.webm'));
    assert.ok((await stat(join(out, scene + '.webm'))).size > 10000);
    console.log(scene, result.fps, result.p95, result.max, result.audible, result.blocks.length);
    assert.equal(result.audible.length, scene === 'idle' ? 0 : 1);
    if (scene !== 'idle') assert.ok(result.blocks.length);
    runs.push({ scene, ...result });
    await writeFile(
      join(out, 'gpu.json'),
      JSON.stringify({ device, driver, startup, runs, errors }, null, 2),
    );
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
