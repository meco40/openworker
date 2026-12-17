import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  excludeReviewedFrames,
  frameSelection,
  normalizeMotion,
  presentationTimes,
  timeSample,
  validateDataset,
  videoClock,
} from './creator-renderer-prep.mjs';

import { datasetTarget, datasetVersion } from '../../src/modules/creator/avatarDatasetFormat.ts';

const original = (kind = 'appearance') => ({
  format: 'betaclaw.creator.avatar-dataset',
  version: datasetVersion,
  targetId: datasetTarget,
  kind,
  clips: Array.from({ length: 2 }, (_, index) => ({
    file: `clip-0${index + 1}.webm`,
    relationship: kind === 'appearance' ? 'target' : 'other',
    role: (kind === 'appearance' ? ['target', 'target-eval'] : ['motion-train', 'motion-eval'])[
      index
    ],
    mime: 'video/webm',
    bytes: 42,
    sha256: index ? 'a'.repeat(64) : 'b'.repeat(64),
    audioSha256: null,
    evidence: null,
  })),
});

test('native preparation cannot use a donor dataset or unassigned clip for fitting RGB pixels', () => {
  assert.equal(validateDataset(original(), 'appearance').length, 2);
  assert.throws(() => validateDataset(original('motion'), 'appearance'), /lane/);
  const dataset = original();
  dataset.clips[0].relationship = 'other';
  assert.throws(() => validateDataset(dataset, 'appearance'));
  dataset.clips[0].relationship = 'target';
  dataset.clips[0].role = 'motion-train';
  assert.throws(() => validateDataset(dataset, 'appearance'));
});

test('preparation rejects duplicate data, ambiguous roles and an external file path', () => {
  const dataset = original('motion');
  assert.equal(validateDataset(dataset, 'motion').length, 2);
  dataset.clips[1].sha256 = dataset.clips[0].sha256;
  assert.throws(() => validateDataset(dataset, 'motion'));
  dataset.clips[1].sha256 = 'f'.repeat(64);
  dataset.clips[1].role = 'motion-train';
  assert.throws(() => validateDataset(dataset, 'motion'));
  dataset.clips[1].role = 'motion-eval';
  dataset.clips[1].file = '../clip-02.webm';
  assert.throws(() => validateDataset(dataset, 'motion'));
});

test('keeps real variable timestamps and decoder indices across duplicate PTS', () => {
  const source = Array.from({ length: 18 }, (_, i) => ({
    best_effort_timestamp_time: ((i <= 1 ? i : i - 1) * (i < 9 ? 0.03 : 0.047) - 0.4).toFixed(6),
  }));
  const stamps = presentationTimes(source);
  assert.equal(stamps.length, 17);
  assert.deepEqual(stamps[0], { ptsUs: 0, frameIndex: 0 });
  assert.deepEqual(stamps[2], { ptsUs: 60000, frameIndex: 3 });
  assert.deepEqual(stamps[8], { ptsUs: 376000, frameIndex: 9 });
  source[5].best_effort_timestamp_time = 'N/A';
  assert.throws(() => presentationTimes(source), /timestamps/);
});

test('time sampling spreads accepted rows across the real timeline, not decoded frame count', () => {
  const rows = [100, 101, 102, 110, 150, 260, 310, 400].map((ptsUs, frameIndex) => ({
    ptsUs,
    frameIndex,
  }));
  assert.deepEqual(
    timeSample(rows, 4).map(({ ptsUs }) => ptsUs),
    [100, 150, 310, 400],
  );
  assert.deepEqual(timeSample(rows, 30), rows);
});

function irregularClock(containerStart = '2.800000') {
  const relative = [
    0, 33000, 80000, 113000, 151000, 203000, 241000, 289000, 318000, 360000, 413000, 451000, 490000,
    533000, 574000, 610000,
  ];
  return videoClock(
    relative.map((us) => ({
      best_effort_timestamp_time: ((2_800_000 + us) / 1e6).toFixed(6),
      duration_time: '0.040000',
    })),
    { duration: '0.650000' },
    { start_time: containerStart, duration: '0.900000' },
  );
}

test('masks actual VFR picture times half-open without shifting a nonzero stream origin', () => {
  const clock = irregularClock();
  assert.equal(clock.firstPtsUs, 2_800_000);
  assert.equal(clock.endUs, 650000);
  const clip = {
    role: 'target',
    exclusions: {
      version: 1,
      ranges: [
        { startUs: 80000, endUs: 151000 },
        { startUs: 280000, endUs: 300000 },
      ],
    },
  };
  const result = excludeReviewedFrames(clock, clip);
  assert.equal(result.excludedPts, 3);
  assert.deepEqual(
    result.rows.slice(0, 6),
    [0, 1, 4, 5, 6, 8].map((i) => clock.rows[i]),
  );
  assert.equal(result.rows.find((row) => row.ptsUs === 151000).frameIndex, 4);
  assert.deepEqual(excludeReviewedFrames(clock, { role: 'target-eval' }).rows, clock.rows);
  assert.throws(() => excludeReviewedFrames(clock, { ...clip, role: 'target-eval' }), /evaluation/);
});

test('rejects reversed bounds, unsorted ranges and corrections beyond the picture end', () => {
  const clock = irregularClock();
  const correct = (ranges) =>
    excludeReviewedFrames(clock, { role: 'motion-train', exclusions: { version: 1, ranges } });
  for (const ranges of [
    [{ startUs: 151000, endUs: 80000 }],
    [
      { startUs: 80000, endUs: 151000 },
      { startUs: 33000, endUs: 79999 },
    ],
    [{ startUs: 620000, endUs: 800000 }],
  ])
    assert.throws(() => correct(ranges), /decoded video duration/);
  const almostAll = correct([{ startUs: 0, endUs: 620000 }]);
  assert.equal(almostAll.rows.length, 0);
});

test('fails closed on offset playback clocks unless native evidence matches decoded PTS', () => {
  const clock = irregularClock('2.700000');
  const clip = {
    role: 'motion-train',
    exclusions: { version: 1, ranges: [{ startUs: 80000, endUs: 151000 }] },
  };
  const sampled = [0, 80000, 203000].map((ptsUs) => ({ ptsUs }));
  assert.throws(
    () =>
      excludeReviewedFrames(clock, {
        ...clip,
        evidence: { timing: 'seek-request', samples: sampled },
      }),
    /timestamp origin/,
  );
  assert.throws(
    () =>
      excludeReviewedFrames(clock, {
        ...clip,
        evidence: {
          timing: 'presented-pts',
          samples: [{ ptsUs: 0 }, { ptsUs: 80400 }, { ptsUs: 203000 }],
        },
      }),
    /timestamp origin/,
  );
  assert.throws(
    () =>
      excludeReviewedFrames(clock, {
        ...clip,
        evidence: { timing: 'presented-pts', samples: [{ ptsUs: 0 }, { ptsUs: 0 }, { ptsUs: 0 }] },
      }),
    /timestamp origin/,
  );
  const matches = excludeReviewedFrames(clock, {
    ...clip,
    evidence: { timing: 'presented-pts', samples: sampled },
  });
  assert.equal(matches.excludedPts, 2);
});

test('a full 720-frame FFmpeg selection has logarithmic expression depth', () => {
  const frames = Array.from({ length: 720 }, (_, frameIndex) => ({ frameIndex }));
  const select = frameSelection(frames);
  let depth = 0;
  let max = 0;
  for (const token of select) {
    if (token === '(') max = Math.max(max, ++depth);
    if (token === ')') depth--;
  }
  assert.equal(depth, 0);
  assert.equal(max, 11);
  assert.equal([...select.matchAll(/eq\(n\\,\d+\)/g)].length, 720);
});

test('motion normalization emits only rounded controls and timestamps, no donor geometry', () => {
  const rows = [
    [0.8, 2, -2],
    [1, 0, 0],
    [1.2, -2, 2],
  ].map((angles, index) => ({
    ptsUs: index * 41700,
    index,
    xy: [[0.1, 0.2]],
    rgb: 'never-emitted',
    values: [0.2, 0.4, 0.5, 0, 1, ...angles],
  }));
  const positions = normalizeMotion(rows);
  assert.deepEqual(Object.keys(positions[0]), ['ptsUs', 'values']);
  assert.deepEqual(positions[1].values, [0.2, 0.4, 0.5, 0, 1, 0, 0, 0]);
  assert.equal(positions[0].values[6], 1);
  assert.equal(positions[0].values[7], -1);
});
