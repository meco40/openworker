import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
export default async function checks({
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
}) {
  const status = creator.locator('[data-status][data-face]');
  const levels = creator.getByRole('combobox', { name: 'Gesichtsdetails', exact: true });
  const mirrored = creator.locator('[data-reference-mirrored]');
  const layers = creator.getByRole('group', { name: 'Ebenen des Messnetzes', exact: true });
  await btn('Vergleich').click();
  const outputOf = await status.count();
  const liveInstalled =
    outputOf > 0 || (await creator.getByText('Messnetz & Spiegelung', { exact: true }).count()) > 0;
  assert.ok(liveInstalled, 'new production Viewer is loaded');
  const lastPaint = () => page.evaluate(() => window.__meshQA.paints.at(-1));
  const waitStatus = (k, options = {}) =>
    creator.locator('[data-status="' + k + '"]').waitFor({ timeout: 10000, ...options });
  const seekWhilePlaying = (time) =>
    source.evaluate((node, t) => {
      node.currentTime = t;
    }, time);
  const content = () =>
    source.evaluate((v) => ({
      media: v.currentTime,
      src: v.currentSrc,
      duration: v.duration,
      paused: v.paused,
      ready: v.readyState,
    }));
  const watchPast = (t) =>
    page.waitForFunction(
      (t) => document.querySelector('video[aria-label="Referenzvideo"]')?.currentTime >= t,
      t,
      { timeout: (t + 10) * 1000 },
    );
  const mediaHasGeometry = (paint) => paint.lineTo > 0 || paint.arc > 0;
  const median = (values) => values.toSorted((a, b) => a - b)[Math.floor(values.length * 0.5)];
  const p95 = (values) =>
    values.toSorted((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * 0.95))];
  const n = (v) => Math.round(v * 1000) / 1000;
  await chooseFrame(indexAt(0.7));
  await waitStatus('indexed');
  assert.match(await status.innerText(), /Gespeicherte Messung · Gesicht im Bild/);
  await creator.getByText('Messnetz & Spiegelung', { exact: true }).click();
  for (const name of ['Zusatzanker', 'Halsnetz', 'Körper und Silhouette']) {
    const toggle = layers.getByRole('checkbox', { name, exact: true });
    if (await toggle.isChecked()) await toggle.uncheck();
  }
  await levels.selectOption('contour');
  await page.waitForFunction(() => window.__meshQA.paints.at(-1)?.lineTo > 0);
  const contour = await lastPaint();
  await levels.selectOption('mesh');
  await page.waitForFunction((n) => window.__meshQA.paints.at(-1)?.lineTo > n, contour.lineTo);
  const dense = await lastPaint();
  assert.ok(dense.lineTo > contour.lineTo * 2, 'triangle density real canvas calls');
  await levels.selectOption('points');
  await page.waitForFunction(() => window.__meshQA.paints.at(-1)?.arc >= 478);
  const points = await lastPaint();
  assert.ok(
    points.arc >= 478 && points.lineTo < dense.lineTo * 0.7,
    '478 point overlay distinct from dense triangles',
  );
  await creator.getByLabel('Referenz spiegeln', { exact: true }).check();
  const style = await mirrored.evaluate((el) => ({
    transform: getComputedStyle(el).transform,
    matched: [...el.children].filter((c) =>
      c.matches('video[aria-label="Referenzvideo"],canvas[aria-hidden="true"]'),
    ).length,
  }));
  assert.equal(style.matched, 2, 'video/canvas share mirrored transform');
  assert.match(style.transform, /matrix\(-1, 0, 0, 1, 0, 0\)/);
  await creator.getByLabel('Referenz spiegeln', { exact: true }).uncheck();
  console.log('actual paused canvas layer primitives', {
    contourLines: contour.lineTo,
    denseLines: dense.lineTo,
    landmarkDots: points.arc,
  });
  await chooseFrame(0);
  await waitStatus('indexed');
  const start = await content();
  const isLong = start.duration >= 35;
  if (isLong) assert.equal(Number(await timeline.getAttribute('max')), 719);
  const startWall = await page.evaluate(() => performance.now());
  await btn('Abspielen').click();
  await waitStatus('tracking', { timeout: 14000 });
  assert.ok(/Live-Tracking/.test(await status.innerText()));
  assert.equal(await layers.getAttribute('disabled'), '');
  // Leave all playback controls alone throughout this soak.
  await watchPast(start.duration - 0.15);
  await btn('Abspielen').waitFor({ timeout: 5000 });
  const afterEnd = await content();
  assert.ok(afterEnd.paused);
  const trace = await stage('soak');
  const endWall = await page.evaluate(() => performance.now());
  const callbacks = trace.callbacks.filter(
    (c) => c.src === start.src && c.at !== null && c.reg >= startWall && c.at <= endWall,
  );
  const workers = trace.workers.filter(
    (w) => w.posted[0]?.clip === 'displayed' && w.opened >= startWall && w.opened <= endWall,
  );
  const calls = workers.flatMap((w) => w.received.filter((r) => r.request?.img));
  const paints = trace.paints.filter(
    (p) => p.source === start.src && p.at >= startWall && p.at <= endWall && p.paused === false,
  );
  const accepted = paints.filter((p) => p.status === 'tracking' && mediaHasGeometry(p));
  const absences = calls.filter((r) => r.n === 0);
  const p = calls.filter((r) => r.n === 478);
  assert.ok(
    callbacks.length > (isLong ? 200 : 80),
    'actual presented frame callbacks persist throughout playback',
  );
  assert.ok(
    calls.length > (isLong ? 100 : 40),
    'actual background face detections throughout playback',
  );
  assert.ok(p.length > (isLong ? 100 : 32), 'actual MediaPipe returns enough 478-point results');
  assert.ok(absences.length > 3, 'actual worker reports no pose on blank intervals');
  assert.ok(
    accepted.length > (isLong ? 100 : 32) && accepted.length <= calls.length + 4,
    'real triangle/point frames, not synthetic proof',
  );
  assert.ok(
    Math.max(...accepted.map((r) => r.media)) >= start.duration - 0.7,
    'inference remains active near the end',
  );
  assert.ok(
    workers.every((w) =>
      w.posted.every((r, i) => {
        if (i < 2 || !r.img) return true;
        return w.received[i - 1]?.at <= r.ms;
      }),
    ),
    'no more than one detection pending per native worker',
  );
  const byFrame = new Set(callbacks.map((c) => Math.round(c.media * 1000)));
  assert.ok(
    calls.filter((r) => byFrame.has(Math.round(r.request.time - 1))).length >= calls.length - 2,
    'native detected timestamps correspond to actually presented frames',
  );

  const asymmetry = (from, to) =>
    median(
      p
        .filter((r) => r.request.time - 1 > from * 1000 && r.request.time - 1 < to * 1000)
        .map((r) => (r.nose[0] - (r.eyes[0] + r.eyes[2]) * 0.5) / (r.eyes[2] - r.eyes[0])),
    );
  const liveDirections = {
    front: asymmetry(0.75, 1.9),
    left: asymmetry(5.3, 6.6),
    right: asymmetry(7.05, 8.35),
  };
  assert.ok(
    liveDirections.left < -0.15 && liveDirections.right > 0.15,
    'native live geometry follows both opposing directions without stale prior yaw',
  );
  if (isLong) {
    const moving = p.filter((r) => r.request.time > 9500 && r.request.time < 37000);
    const noseCurve = moving.map((r) => r.nose[0]);
    const predicted = moving.map(
      (r) => -Math.sin((((r.request.time - 1) / 1000 - 8.6) * Math.PI) / 3),
    );
    const xc = median(noseCurve),
      yc = median(predicted);
    const covariance = noseCurve.reduce((acc, x, i) => acc + (x - xc) * (predicted[i] - yc), 0);
    const varianceX = noseCurve.reduce((acc, x) => acc + (x - xc) ** 2, 0);
    const varianceY = predicted.reduce((acc, y) => acc + (y - yc) ** 2, 0);
    const correlation = covariance / Math.sqrt(varianceX * varianceY);
    console.log('actual motion response', {
      samples: moving.length,
      signedCorrelation: n(correlation),
      noseExcursion: n(p95(noseCurve) - Math.min(...noseCurve)),
    });
    assert.ok(
      correlation > 0.8,
      'native landmark movement follows the deterministic horizontal framing pan',
    );
  }
  const briefPaint = paints.filter(
    (r) => r.media >= 2.06 && r.media <= 2.19 && !mediaHasGeometry(r),
  );
  const longFalse = accepted.filter((r) => r.media >= 4.22 && r.media <= 4.96);
  assert.ok(longFalse.length === 0, 'no stale live triangles within the one-second blank');
  const rescanned = (s) => accepted.find((r) => r.media >= s)?.media - s;
  const briefReturn = rescanned(2.2);
  const longReturn = rescanned(5);
  const examples = [
    ['brief', 2, 2.2, briefReturn],
    ['long', 4, 5, longReturn],
  ].map(([label, from, to, displayDelay]) => ({
    label,
    firstMissingAt: n(
      (absences.find((r) => r.request.time >= from * 1000 && r.request.time < to * 1000)?.request
        .time -
        1) /
        1000,
    ),
    displayDelay: n(displayDelay),
  }));
  console.log(
    'soak',
    JSON.stringify({
      duration: start.duration,
      resolution: '384x384',
      sourceFps: 30,
      watchWall: n((endWall - startWall) / 1000),
      deliveredCallbacks: callbacks.length,
      processedCalls: calls.length,
      positive: p.length,
      absent: absences.length,
      acceptedCanvasPaints: accepted.length,
      observedBriefClear: briefPaint.length,
      nativeWorkers: workers.map((w) => ({
        accelerated: w.posted[0].accelerated,
        ready: w.received.some((r) => r.tag === 'ready'),
        detections: w.received.filter((r) => r.request?.img).length,
      })),
      medianRoundTrip: n(median(calls.map((r) => r.at - r.request.ms))),
      p95RoundTrip: n(p95(calls.map((r) => r.at - r.request.ms))),
      examples,
      liveDirections,
    }),
  );
  assert.ok(
    briefPaint.length > 0 ||
      !absences.some((r) => r.request.time >= 2040 && r.request.time <= 2140),
    'clear during short occlusion when native worker confirms it',
  );
  assert.ok(
    briefReturn < 0.68 && longReturn < 0.68,
    'live mesh reacquires both visible returns without user action',
  );
  await waitStatus('between', { timeout: 2500 });
  assert.ok((await content()).media >= start.duration - 0.008, 'no rewind on end of file');
  await btn('Zur gespeicherten Messung').click();
  await waitStatus('indexed');
  console.log('EOF clear nonindexed status and explicit seek', await status.innerText());
  // Direct media seeks while playing exercise the underlying event controller
  // rather than the timeline's intentional pause.
  await chooseFrame(indexAt(0.95));
  await creator.getByLabel('Wiedergabegeschwindigkeit', { exact: true }).selectOption('0.5');
  await btn('Abspielen').click();
  await waitStatus('tracking');
  const beforeSeek = await page.evaluate(() => performance.now());
  await seekWhilePlaying(4.44);
  await page.waitForFunction(
    () =>
      ['missing', 'holding'].includes(
        document.querySelector('[data-status][data-face]')?.dataset.status,
      ),
    undefined,
    { timeout: 3200 },
  );
  await page.waitForFunction(
    () => window.__meshQA.paints.at(-1)?.lineTo === 0 && window.__meshQA.paints.at(-1)?.arc === 0,
  );
  const dropped = await lastPaint();
  assert.ok(
    dropped.media >= 4.44 && dropped.media <= 5,
    'blank target causes geometry clear immediately after seek',
  );
  await seekWhilePlaying(0.8);
  await waitStatus('tracking');
  const backward = await lastPaint();
  assert.ok(
    backward.media < 1.6,
    'backward seek reacquires the target, not a result from abandoned source time',
  );
  await btn('Pause').click();
  await creator.locator('[data-status="indexed"], [data-status="between"]').waitFor();
  const pausedAfter = await page.evaluate(() => performance.now());
  await page.waitForTimeout(300);
  const seekTrace = await stage('seeks');
  const afterPaused = seekTrace.paints.filter(
    (r) => r.at > pausedAfter && r.source === start.src && r.status === 'tracking',
  );
  assert.equal(afterPaused.length, 0, 'no live geometry accepted after pause');
  const restarts = seekTrace.workers
    .flatMap((w) => w.posted)
    .filter((r) => r.img && r.reset && r.ms >= beforeSeek);
  assert.ok(
    restarts.length >= 2,
    'actual worker received both reset boundaries following active seeks',
  );
  // Re-enable while already playing and start a blank-source switch. The prior
  // generation must disappear even if worker startup/detection was in flight.
  await chooseFrame(indexAt(0.85));
  await btn('Abspielen').click();
  await waitStatus('tracking');
  const selectedSource = (await content()).src;
  await creator.getByRole('switch', { name: 'Netz anzeigen', exact: true }).uncheck();
  await status.waitFor({ state: 'hidden', timeout: 2500 });
  assert.equal(await mirrored.locator('canvas[aria-hidden="true"]').count(), 0);
  await creator.getByRole('switch', { name: 'Netz anzeigen', exact: true }).check();
  await waitStatus('tracking');
  const beforeSwap = await page.evaluate(() => performance.now());
  await creator.getByLabel('Material importieren', { exact: true }).setInputFiles({
    name: 'empty-control.webm',
    mimeType: 'video/webm',
    buffer: fs.readFileSync(path.join(fixtureRoot, 'no-face.webm')),
  });
  await page.waitForFunction(
    (src) => {
      const v = document.querySelector('video[aria-label="Referenzvideo"]');
      return v?.currentSrc && v.currentSrc !== src && v.readyState >= 2;
    },
    selectedSource,
    { timeout: 60000 },
  );
  await waitForSource();
  await waitStatus('indexed');
  assert.match(await status.innerText(), /kein Gesicht erkannt/i);
  assert.ok(!mediaHasGeometry(await lastPaint()), 'blank source has no lingering face geometry');
  await btn('Abspielen').click();
  await page.waitForFunction(
    () =>
      ['missing', 'holding'].includes(
        document.querySelector('[data-status][data-face]')?.dataset.status,
      ),
    undefined,
    { timeout: 10000 },
  );
  const swapped = await stage('swapped');
  const differentSource = (await content()).src;
  assert.equal(
    swapped.paints.filter(
      (r) => r.at >= beforeSwap && r.source === differentSource && r.status === 'tracking',
    ).length,
    0,
  );
  assert.ok(
    swapped.workers
      .filter((w) => w.posted[0]?.clip === 'displayed' && w.opened < beforeSwap)
      .every((w) => w.closed !== null),
    'old displayed workers close during disable/source swap',
  );
  await btn('Pause').click();
  await creator.locator('[data-status="indexed"], [data-status="between"]').waitFor();
  console.log('seek-back, pause, abort/toggle, source swap passed', {
    droppedAt: n(dropped.media),
    backwardAt: n(backward.media),
    resetMessages: restarts.length,
  });
}
