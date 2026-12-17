import fs from 'node:fs';
import assert from 'node:assert/strict';

export async function checkSubject({
  page,
  creator,
  source,
  btn,
  stage,
  chooseFrame,
  inspect,
  mode,
  artifact,
}) {
  const isTwo = artifact.includes('two-subject');
  const strict = mode === 'adversarial-strict';
  const baseline = mode === 'adversarial-red';
  const ready = async () => {
    await btn('Vergleich').click();
    await chooseFrame(0);
    await creator.locator('[data-status="indexed"]').waitFor();
    await creator.getByText('Messnetz & Spiegelung', { exact: true }).click();
    await creator
      .getByRole('combobox', { name: 'Gesichtsdetails', exact: true })
      .selectOption('points');
  };
  const toggleGuard = () => {
    return creator.getByLabel('Bei mehreren Gesichtern stoppen', { exact: true });
  };
  const content = () =>
    source.evaluate((v) => ({ media: v.currentTime, src: v.currentSrc, duration: v.duration }));
  const timeAt = (t) =>
    page.waitForFunction(
      (t) => document.querySelector('video[aria-label="Referenzvideo"]')?.currentTime >= t,
      t,
      { timeout: (t + 10) * 1000 },
    );
  const current = await content();
  const waitStatus = (k, options = {}) =>
    creator.locator('[data-status="' + k + '"]').waitFor({ timeout: 8000, ...options });
  const round = (n) => Math.round(n * 1000) / 1000;
  const index = await inspect(page, mode + '-preflight');
  const indexed = index.workers.reduce(
    (main, w) => (w.received.length > (main?.received.length ?? 0) ? w : main),
    null,
  );
  assert.ok(indexed?.received.length > 100, 'real indexed worker present');
  await ready();
  if (strict) await toggleGuard().check();
  else if (await toggleGuard().count()) await toggleGuard().uncheck();
  const began = await page.evaluate(() => performance.now());
  await btn('Abspielen').click();
  await waitStatus('tracking');
  await timeAt(current.duration - 0.16);
  await btn('Abspielen').waitFor();
  const trace = await stage('natural');
  const paints = trace.paints.filter((p) => p.source === current.src && p.at >= began && !p.paused);
  const transitions = trace.transitions.filter(
    (p) => p.source === current.src && p.at >= began && !p.paused,
  );
  const accepted = paints.filter((p) => p.status === 'tracking' && p.arc >= 478 && p.nose);
  const ranges = isTwo
    ? [
        ['aOnly', 0.65, 1.42],
        ['both', 1.72, 3.13],
        ['bDuringCover', 3.35, 4.22],
        ['bothReturn', 4.52, 7.12],
        ['explicitCut', 7.4, 9.78],
      ]
    : [
        ['start', 0.65, 2.0],
        ['moderateMove', 2.24, 3.71],
        ['largeMove', 4.05, 5.97],
        ['return', 6.25, 8.12],
      ];
  const active = trace.workers.filter(
    (w) => w.opened >= began && w.posted[0]?.clip === 'displayed',
  );
  const out = {
    mode,
    artifact,
    duration: current.duration,
    nativeCalls: active.reduce((a, w) => a + w.received.filter((r) => r.request?.img).length, 0),
    painted: accepted.length,
  };
  for (const [name, from, to] of ranges) {
    const frames = accepted.filter((r) => r.media >= from && r.media <= to);
    const localPaint = paints.filter((r) => r.media >= from && r.media <= to);
    const activeStatuses = [
      ...transitions.filter((r) => r.media <= from).slice(-1),
      ...transitions.filter((r) => r.media > from && r.media <= to),
    ];
    const data = active
      .flatMap((w) => w.received)
      .filter((r) => r.request?.time >= from * 1000 && r.request?.time <= to * 1000);
    const x = frames.map((p) => p.nose[0]).sort((a, b) => a - b);
    const rawX = data.flatMap((r) => r.nose?.[0] ?? []).sort((a, b) => a - b);
    out[name] = {
      painted: frames.length,
      x50: round(x[Math.floor(x.length * 0.5)]),
      min: round(x[0]),
      max: round(x.at(-1)),
      rawX50: round(rawX[Math.floor(rawX.length * 0.5)]),
      rawFound: data.filter((r) => r.n === 478).length,
      hitA: x.filter((v) => v < 0.38).length,
      hitB: x.filter((v) => v > 0.425).length,
      faces: [...new Set(data.map((r) => r.candidateCount).filter((v) => v !== null))],
      status: [...new Set([...localPaint, ...activeStatuses].map((r) => r.status))],
    };
  }
  console.log('adversarial subject flow', JSON.stringify(out));
  assert.ok(out.nativeCalls > 100, 'real worker ran across the adversarial clip');
  assert.ok(out.painted > 10, 'foreground control proved positive');
  if (isTwo) {
    assert.ok(out.aOnly.hitA >= 10, 'initial tracked control is spatial region A');
    if (baseline)
      assert.equal(
        out.bDuringCover.hitB,
        0,
        'must not quietly draw a different visible face when original target is temporarily occluded',
      );
    if (strict) {
      assert.ok(out.both.status.includes('ambiguous'), 'new two-face ambiguity status');
      assert.equal(
        out.both.painted,
        0,
        'strict mode will not show either face while both are present',
      );
      assert.equal(
        out.bDuringCover.painted,
        0,
        'strict mode latches; B alone does not silently take over',
      );
      assert.equal(out.bothReturn.painted, 0, 'strict mode remains hidden when A and B return');
      assert.ok(
        out.explicitCut.hitB >= 12,
        'a confirmed new shot can acquire without old tracking state',
      );

      // Re-run to deliberately grant permission to acquire the sole visible face.
      await chooseFrame(0);
      await creator.getByLabel('Wiedergabegeschwindigkeit', { exact: true }).selectOption('0.5');
      await btn('Abspielen').click();
      await waitStatus('tracking');
      await waitStatus('ambiguous');
      await waitStatus('interrupted');
      const before = await content();
      assert.ok(
        before.media >= 3.2 && before.media < 4.2,
        'manual re-arm exercised during A cover and B only',
      );
      const rearm = btn('Neu erfassen');
      await rearm.press('Enter');
      await waitStatus('tracking', { timeout: 2500 });
      await page.waitForFunction(() => window.__meshQA.paints.at(-1)?.nose?.[0] > 0.425);
      const after = await content();
      assert.ok(
        after.media >= before.media && after.media < 4.3,
        're-arm acquires B continuously without timeline seek',
      );
      await waitStatus('ambiguous', { timeout: 4500 });
      await btn('Pause').click();
      console.log('strict manual re-arm by Enter, no seek, ambiguity returns', {
        before: round(before.media),
        after: round(after.media),
      });
    } else if (!baseline) {
      assert.equal(out.bDuringCover.hitB, 0, 'default guard blocks gross displacement to B');
      assert.ok(out.explicitCut.hitB >= 12, 'default guard supports a confirmed new shot');
    }
  } else {
    assert.ok(out.start.hitA >= 10, 'initial tracked control is spatial region A');
    assert.ok(
      out.moderateMove.painted >= 10 && out.moderateMove.x50 - out.start.x50 > 0.03,
      'legitimate approximately quarter-face-width shift is followed',
    );
    assert.equal(out.largeMove.painted, 0, 'gross same-shot jump requires confirmed new tracking');
  }
}

export async function checkTraining({ page, creator, btn, stage, file, waitForSource }) {
  const choose = creator.getByLabel('Material importieren', { exact: true });
  const project = creator.getByLabel('Projektdatei', { exact: true });
  const nameA = 'learning-real-media.webm';
  const nameB = 'holdout-real-media.webm';
  const nameClone = 'same-audio.webm';
  const payload = (suffix, name) => ({
    name,
    mimeType: 'video/webm',
    buffer: file('training-fixtures/' + suffix),
  });
  const a = payload(nameA, nameA),
    b = payload(nameB, nameB),
    clone = payload(nameA, nameClone);
  const button = btn('Lokal trainieren');
  const summary = creator.locator('#creator-readiness');

  const missingHoldout = btn('Prüfvideo hinzufügen');
  page.on('dialog', (dialog) => (dialog.type() === 'confirm' ? dialog.accept() : dialog.dismiss()));
  const role = (name) => creator.getByLabel('Rolle für ' + name, { exact: true });
  async function exportProject() {
    const download = page.waitForEvent('download', { timeout: 15000 });
    assert.equal(
      await btn('Projekt speichern').isEnabled(),
      true,
      'project save independent of speech readiness',
    );
    await btn('Projekt speichern').click();
    const outcome = await download;
    assert.equal(await outcome.failure(), null, 'actual browser download completed');
    const bytes = fs.readFileSync(await outcome.path());

    const fallback = creator.getByRole('link', {
      name: 'Letzten Projektstand erneut herunterladen',
      exact: true,
    });
    await fallback.waitFor();
    const event = page.waitForEvent('download', { timeout: 15000 });
    await fallback.click();
    const repeated = await event;
    assert.equal(await repeated.failure(), null);
    assert.deepEqual(
      fs.readFileSync(await repeated.path()),
      bytes,
      'fallback link actually downloads the identical original project',
    );
    assert.equal(bytes.readUInt32BE(0), 0x42434131, 'BCA1 signature');
    const end = 8 + bytes.readUInt32BE(4);
    const header = JSON.parse(bytes.subarray(8, end));
    let offset = end;
    const samples = new Map();
    for (const entry of header.files) {
      samples.set(entry.name, bytes.subarray(offset, offset + entry.size));
      offset += entry.size;
    }
    assert.equal(offset, bytes.length, 'project original payload exact framing');
    return {
      header,
      samples,
      buffer: bytes,
      name: outcome.suggestedFilename(),
      mimeType: 'application/octet-stream',
    };
  }
  await choose.setInputFiles(a);
  await role(nameA).waitFor();
  const during = await exportProject();
  assert.deepEqual(
    during.samples.get(nameA),
    a.buffer,
    'original video and Opus kept in immediate pending project save',
  );
  assert.equal(
    during.header.roles[during.header.files.findIndex((f) => f.name === nameA)],
    'train',
  );
  await waitForSource();
  await creator
    .getByText(/Für die Prüfung fehlen.+anderen Video|unabhängiges Prüfvideo|separates Prüfvideo/)
    .first()
    .waitFor({ timeout: 15000 });
  assert.ok(!(await button.count()) || (await button.isDisabled()));
  await missingHoldout.waitFor();
  console.log('one-clip actual MediaPipe+Opus', (await summary.innerText()).replace(/\s+/g, ' '));
  const after = await exportProject();
  assert.deepEqual(
    after.samples.get(nameA),
    a.buffer,
    'original video+Opus preserved after qualification',
  );
  assert.equal(await role(nameA).inputValue(), 'train');
  // If the current build gains a standalone export, exercise its actual bytes too.
  const perClip = creator.getByRole('button', {
    name: /^(Originalvideo|Originaldatei|Quelldatei)(?: speichern| herunterladen)/,
  });
  if (await perClip.count()) {
    const saved = page.waitForEvent('download', { timeout: 15000 });
    await perClip.first().click();
    const download = await saved;
    assert.deepEqual(fs.readFileSync(await download.path()), a.buffer);
  }

  const pick = page.waitForEvent('filechooser');
  await missingHoldout.click();
  await (await pick).setFiles(clone);
  assert.equal(await role(nameClone).inputValue(), 'test', 'guided holdout adds correct role');
  await creator
    .getByText(/Gleiche Tonspur erkannt|Dieselbe Tonspur|Tonspur ist bereits vorhanden/)
    .first()
    .waitFor({ timeout: 90000 });
  assert.ok(!(await button.count()) || (await button.isDisabled()));
  console.log('duplicate actual fingerprint rejected without obstructing project download');
  await role(nameClone).selectOption('off');
  await choose.setInputFiles(b);
  await role(nameB).selectOption('test');
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('button')].some(
        (b) => b.textContent.trim() === 'Lokal trainieren' && !b.disabled,
      ),
    undefined,
    { timeout: 150000 },
  );
  assert.ok(await button.isEnabled());
  console.log(
    'two distinct qualifying native clips',
    (await summary.innerText()).replace(/\s+/g, ' '),
  );
  const both = await exportProject();
  assert.deepEqual(both.samples.get(nameA), a.buffer);
  assert.deepEqual(both.samples.get(nameB), b.buffer);
  assert.deepEqual(both.samples.get(nameClone), a.buffer);
  await button.click();
  await page.waitForFunction(
    () =>
      document.querySelector('[aria-label="Prüfergebnis"]') ||
      [...document.querySelectorAll('[role="alert"]')].some((e) =>
        e.textContent?.match(/Profil|Material|Auswertung/),
      ),
    undefined,
    { timeout: 45000 },
  );
  const fit = creator.getByRole('region', { name: 'Prüfergebnis', exact: true });
  if (await fit.count()) {
    await fit.waitFor();
    console.log(
      'fit reached actual holdout evaluation',
      (await fit.innerText()).slice(0, 600).replace(/\s+/g, ' '),
    );
  } else console.log('actual low-variation footage rejected by fit quality gate');
  const stored = await page.evaluate(() =>
    localStorage.getItem('betaclaw.master.hybrid.speech.v1'),
  );
  assert.equal(stored, null, 'fit or project save never auto-activates speech in Master');
  await project.setInputFiles({ name: both.name, mimeType: both.mimeType, buffer: both.buffer });
  await creator.getByText('Projekt geladen', { exact: true }).waitFor();
  assert.equal(await role(nameA).inputValue(), 'train');
  assert.equal(await role(nameB).inputValue(), 'test');
  assert.equal(await role(nameClone).inputValue(), 'off');
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('button')].some(
        (b) => b.textContent.trim() === 'Lokal trainieren' && !b.disabled,
      ),
    undefined,
    { timeout: 150000 },
  );
  assert.equal(
    await button.isEnabled(),
    true,
    'round-trip restores original training dataset without pretending cached reports',
  );
  await stage('project-reaudited');
}
