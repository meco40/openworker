// Validate the recorded output, not the renderer's input weights. A small gap
// at SAPI contact centres does not establish independent phoneme timing.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { assetFile, mediaInput, trackerRoute } from './asset-safety.mjs';
import assert from 'node:assert/strict';

const root = resolve(process.argv[2] || '.local/lam-test/acceptance');
const clips = ['de', 'en', 'chat/en'];
function levels(bytes) {
  const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
  // 5 ms RMS windows at 24 kHz.
  const result = [];
  for (let i = 0; i + 120 <= pcm.length; i += 120) {
    let power = 0;
    for (let j = i; j < i + 120; j++) power += pcm[j] ** 2;
    result.push(Math.sqrt(power / 120));
  }
  return result;
}
function align(clip, source) {
  const data = execFileSync('ffmpeg', [
    '-v',
    'error',
    ...mediaInput(resolve(root, clip + '.webm')),
    '-vn',
    '-af',
    'aresample=24000:first_pts=0',
    '-ac',
    '1',
    '-f',
    's16le',
    '-',
  ]);
  const recorded = levels(data);
  let score = 0,
    offset = 0;
  for (let i = 0; i <= recorded.length - source.length; i++) {
    let dot = 0,
      a = 0,
      b = 0;
    for (let j = 0; j < source.length; j++) {
      const x = source[j],
        y = recorded[j + i];
      dot += x * y;
      a += x * x;
      b += y * y;
    }
    const corr = dot / Math.sqrt(a * b);
    if (corr > score) {
      score = corr;
      offset = i * 5;
    }
  }
  assert.ok(score > 0.9, 'Audio does not match the saved speech data for ' + clip);
  return { score, offset };
}
async function scan(clip) {
  const video = document.createElement('video');
  video.muted = true;
  video.src = '/' + clip + '.webm';
  document.body.append(video);
  const rows = [];
  return new Promise((done, fail) => {
    video.onended = () => {
      video.remove();
      done(rows);
    };
    video.onerror = () => fail(new Error(video.error.message));
    function frame(_, meta) {
      try {
        const face = window.model.detectForVideo(video, performance.now()).faceLandmarks[0];
        if (face) {
          const a = face[13],
            b = face[14];
          rows.push({
            ms: Math.round(meta.mediaTime * 1000),
            gap: Math.hypot((a.x - b.x) * video.videoWidth, (a.y - b.y) * video.videoHeight),
            width: Math.hypot(
              (face[61].x - face[291].x) * video.videoWidth,
              (face[61].y - face[291].y) * video.videoHeight,
            ),
            eyes: Math.hypot(
              (face[33].x - face[263].x) * video.videoWidth,
              (face[33].y - face[263].y) * video.videoHeight,
            ),
          });
        }
        if (!video.ended) video.requestVideoFrameCallback(frame);
      } catch (e) {
        fail(e);
      }
    }
    video.requestVideoFrameCallback(frame);
    video.play().catch(fail);
  });
}
const browser = await chromium.launch({
  channel: 'chrome',
  args: ['--enable-gpu', '--force_high_performance_gpu', '--mute-audio'],
});
try {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  await page.route(
    '**/*',
    trackerRoute((r, url) => {
      const name = url.pathname.slice(1);
      if (!url.search && (name === 'stop.webm' || clips.some((c) => name === c + '.webm')))
        return r.fulfill({ path: assetFile(root, name), contentType: 'video/webm' });
    }),
  );
  await page.goto('http://127.0.0.1/');
  await page.evaluate(async () => {
    const { FilesetResolver, FaceLandmarker } =
      await import('/vendor/master-tracking/vision-local.mjs');
    const files = await FilesetResolver.forVisionTasks('/vendor/master-tracking/wasm');
    window.model = await FaceLandmarker.createFromOptions(files, {
      baseOptions: {
        modelAssetPath: '/vendor/master-tracking/face_landmarker.task',
        delegate: 'GPU',
      },
      runningMode: 'VIDEO',
    });
  });
  // GPU graph compilation can block frame callbacks during the first playback.
  await page.evaluate(scan, clips[0]);
  const report = [];
  for (const clip of clips) {
    const data = await readFile(resolve(root, clip + '.bin'));
    const end = 4 + data.readUInt32LE() * 4;
    const { offset, score } = align(clip, levels(data.subarray(end)));
    const rows = await page.evaluate(scan, clip);
    const contacts = [];
    for (let i = 4; i < end; i += 12) {
      if (data.readUInt32LE(i + 8) !== 21) continue;
      const ms = offset + (data.readUInt32LE(i) + data.readUInt32LE(i + 4) / 2) / 24;
      const samples = rows.filter((row) => Math.abs(row.ms - ms) <= 35);
      const minGap = samples.length ? Math.min(...samples.map((s) => s.gap)) : null;
      contacts.push({ ms, minGap, samples });
    }
    const closed = contacts.filter((c) => c.minGap !== null && c.minGap < 1).length;
    console.log(clip, { offset, score, frames: rows.length, closed, total: contacts.length });
    report.push({ clip, offset, score, closed, contacts, rows });
  }
  await writeFile(resolve(root, 'contacts.json'), JSON.stringify(report, null, 2));
  const { runs } = JSON.parse(await readFile(resolve(root, 'gpu.json'), 'utf8'));
  const stoppedAt = runs.find((r) => r.scene === 'stop')?.stoppedAt;
  if (stoppedAt !== undefined) {
    const rows = await page.evaluate(scan, 'stop');
    const priorGap = rows.findLast((r) => r.ms < stoppedAt)?.gap;
    const after = rows.filter((r) => r.ms >= stoppedAt);
    const lastOpen = after.findLastIndex((r) => r.gap >= 1);
    const settled = after[lastOpen + 1];
    const delay = settled ? settled.ms - stoppedAt : null;
    await writeFile(
      resolve(root, 'stop.json'),
      JSON.stringify({ stoppedAt, priorGap, delay, rows }),
    );
    console.log('stop', { stoppedAt, priorGap, delay });
    assert.ok(
      delay !== null && delay <= 150 && after.length - lastOpen > 3,
      'Lip release after stop',
    );
  }
  for (const run of report) {
    assert.ok(run.contacts.length > 0);
    assert.equal(run.closed, run.contacts.length, run.clip + ' missing contacts');
  }
} finally {
  await browser.close();
}
