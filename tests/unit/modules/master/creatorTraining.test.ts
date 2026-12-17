import { describe, it, expect, vi } from 'vitest';
import { project, restore } from '@/modules/creator/project';
import { neutral } from '@/modules/master/avatar/corrections';
import type { Frame } from '@/modules/creator/scan';
import {
  analyzeVoice,
  datasetSummary,
  defaultTrainingSettings,
  fit,
  isTrainingSettings,
  inspectDataset,
  prepare,
  tuningMode,
  type Example,
  type Source,
  type TrainingSettings,
} from '@/modules/creator/training';
import { articulationSampler, createArticulationTrack } from '@/modules/master/avatar/hybrid';
import {
  acousticReader,
  featureCount,
  driveSpeech,
  validModel,
} from '@/modules/master/avatar/speechModel';

function examples(): Example[] {
  return Array.from({ length: 96 }, (_, i) => {
    const v = i % 2;
    const x = Array<number>(featureCount).fill(0);
    x[0] = 1;
    x[1] = v * 2;
    return {
      feature: { x, gate: 1 },
      target: [v * 0.7, v * 0.55, v * 0.72, 0.12, 0.1 + v * 0.45, 0],
      baseline: [v * 0.35, 0, 0, 0.12, 0, 0],
    };
  });
}
function clip(hash: string, rows = examples()) {
  return { hash, rows, valid: rows.length };
}

describe('Creator fine-tuning protocol', () => {
  it('accepts only supported settings and never imports user-defined release gates', () => {
    expect(defaultTrainingSettings).toEqual({ regularization: 'auto', weighting: 'frames' });
    expect(Object.isFrozen(defaultTrainingSettings)).toBe(true);
    for (const regularization of ['auto', 0.25, 1, 4]) {
      for (const weighting of ['frames', 'clips']) {
        expect(isTrainingSettings({ regularization, weighting })).toBe(true);
      }
    }
    const invalid = [
      null,
      [],
      {},
      { regularization: 1 },
      { weighting: 'clips' },
      ...[0, NaN, -1, 0.5, '4', Infinity].map((regularization) => ({
        regularization,
        weighting: 'frames',
      })),
      { regularization: 'auto', weighting: 'test' },
      { ...defaultTrainingSettings, minimumGain: 0 },
      Object.create(defaultTrainingSettings),
    ];
    const batch = { train: examples(), test: examples() };
    for (const value of invalid) {
      expect(isTrainingSettings(value)).toBe(false);
      expect(() => fit(batch, value as TrainingSettings)).toThrow(/Trainingseinstellungen/);
    }
    expect(fit(batch)).toEqual(fit(batch, defaultTrainingSettings));
  });
  it('previews the actual split and distinguishes a fallback from a fixed scale', () => {
    const fixed: TrainingSettings = { regularization: 4, weighting: 'clips' };
    for (const ends of [[], [103], [47, 150]]) expect(tuningMode(ends)).toBe('fixed');
    expect(tuningMode([104])).toBe('blocks');
    expect(tuningMode([48, 96])).toBe('clips');
    expect(tuningMode([48, 96], fixed)).toBe('fixed');
    const batch = { train: examples(), test: examples() };
    expect(fit(batch)).toMatchObject({
      tuning: 'fixed',
      regularization: 1,
      trials: [],
      settings: defaultTrainingSettings,
    });
    const report = fit({ ...batch, trainEnds: [48, 96] }, fixed);
    fixed.regularization = 1;
    expect(report).toMatchObject({
      tuning: 'fixed',
      regularization: 4,
      trials: [],
      settings: { regularization: 4, weighting: 'clips' },
    });
  });
  it('replays the automatic choice exactly and applies stronger shrinkage on request', () => {
    const batch = {
      train: [...examples(), ...examples().slice(0, 51)],
      trainEnds: [96, 147],
      test: examples(),
    };
    for (const weighting of ['frames', 'clips'] as const) {
      const auto = fit(batch, { regularization: 'auto', weighting });
      const replay = fit(batch, { regularization: auto.regularization, weighting });
      const strong = fit(batch, { regularization: 4, weighting });
      expect(auto.regularization).toBe(0.25);
      expect(auto.trials).toHaveLength(3);
      expect(replay.trials).toEqual([]);
      expect(replay.model).toEqual(auto.model);
      expect(replay.clipScores).toEqual(auto.clipScores);
      expect(strong.model.weights[1][1]).toBeLessThan(replay.model.weights[1][1]);
    }
  });
  it('uses the post-trim row counts and balances clips in the actual ridge fit', () => {
    const long = examples();
    const short = examples();
    for (const row of long) row.target![1] = row.feature.x[1] * 0.4;
    for (const row of short) row.target![1] = row.feature.x[1] * 0.1;
    const batch = prepare([
      { role: 'train', take: clip('long', long) },
      { role: 'off', take: clip('off') },
      { role: 'train', take: clip('short', short), segment: [0, 23] },
      { role: 'test', take: clip('test') },
    ]);
    if (typeof batch === 'string') throw Error(batch);
    const frames = fit(batch, { regularization: 1, weighting: 'frames' });
    const clips = fit(batch, { regularization: 1, weighting: 'clips' });
    expect(frames.trainShares).toEqual([0.8, 0.2]);
    expect(clips.trainShares).toEqual([0.5, 0.5]);
    // x is 0 or 2 in equal proportions, hence variance = 1. The target
    // slope is 0.4 or 0.1 and the ridge penalty is 4% of the row count.
    expect(frames.model.weights[1][1]).toBeCloseTo(0.34 / 1.04, 12);
    expect(clips.model.weights[1][1]).toBeCloseTo(0.25 / 1.04, 12);
  });
  it('reports all-channel out-of-fold RMSE, balancing whole clips rather than fold sizes', () => {
    function constant(count: number, value: number) {
      return examples()
        .slice(0, count)
        .map((row) => ({
          ...row,
          target: [0, value, 0, 0, 0, 0],
          baseline: [0, 0, 0, 0, 0, 0],
        }));
    }
    const batch = {
      train: [...constant(96, 0), ...constant(32, 1), ...constant(64, 0)],
      trainEnds: [96, 128, 192],
      test: examples(),
    };
    const frames = fit(batch);
    const settings: TrainingSettings = { regularization: 'auto', weighting: 'clips' };
    const clips = fit(batch, settings);
    // Fold A predicts 0. Fold B predicts 1/3 by frames or 1/2 by clips.
    // Only the second of four channels contributes to the prediction error.
    for (const trial of frames.trials)
      expect(trial.rmse).toBeCloseTo(Math.sqrt((1 / 3 + 1 / 9) / 8), 12);
    for (const trial of clips.trials)
      expect(trial.rmse).toBeCloseTo(Math.sqrt((1 + 0 + 1 / 4) / 12), 12);
    expect(clips.trials.map((trial) => trial.regularization).sort()).toEqual([0.25, 1, 4]);
    expect(clips.regularization).toBe(1);
    const changed = fit({ ...batch, test: constant(48, 1) }, settings);
    expect(changed.trials).toEqual(clips.trials);
    expect(changed.model.weights).toEqual(clips.model.weights);
    expect(changed.regularization).toEqual(clips.regularization);
    expect(changed.scores).not.toEqual(clips.scores);
  });
  it('enforces every check even in manual mode and explains concurrent failures', () => {
    const test = examples();
    for (const row of test) row.target![0] = row.baseline[0] = 0.3;
    const report = fit({ train: examples(), test }, { regularization: 0.25, weighting: 'clips' });
    expect(report.model.enabled[0]).toBe(false);
    const { reason, reasons } = report.scores[0];
    expect(reason).toBe(reasons[0]);
    expect(reasons).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/geschlossenen Lippen/),
        expect.stringMatching(/Zu wenig Bewegung/),
        expect.stringMatching(/bereits genau/),
        expect.stringMatching(/Prüfclip 1/),
      ]),
    );
    expect(report.clipScores[0].closure).toEqual({
      count: 0,
      before: 0,
      after: 0,
      regression: false,
    });
  });
  it('rejects invalid group boundaries, sparse rows and previously excluded measurements', () => {
    const train = examples();
    const test = examples();
    const gap = Array<number>(2);
    gap[1] = train.length;
    for (const trainEnds of [[], [0, 96], [12, 12, 96], [49.5, 96], [95], gap]) {
      expect(() => fit({ train, test, trainEnds })).toThrow(/Unvollständige/);
    }
    train[0].excluded = 'Mund zu klein';
    expect(() => fit({ train, test })).toThrow(/Unvollständige/);
    expect(datasetSummary([{ role: 'train', take: clip('excluded', train) }]).train).toBe(95);
    expect(() => fit({ train: Array<Example>(96), test })).toThrow(/Unvollständige/);
  });
});

describe('Creator speech training', () => {
  it('excludes duplicate soundtracks and keeps separate validation clips whole', () => {
    const take = { hash: 'first', valid: 96, rows: examples() };
    expect(
      prepare([
        { role: 'train', take },
        { role: 'test', take },
      ]),
    ).toMatch(/Gleiche Tonspur/);
    const test = { ...take, hash: 'other' };
    expect(
      prepare([
        { role: 'train', take, segment: [0, 28] },
        { role: 'test', take: test },
      ]),
    ).toMatch(/Training fehlen/);
    const batch = prepare([
      { role: 'train', take, segment: [4, 70] },
      { role: 'test', take: test, segment: [0, 28] },
      { role: 'off', take },
    ]);
    if (typeof batch === 'string') throw Error(batch);
    expect(batch.train).toHaveLength(67);
    expect(batch.test).toHaveLength(96);
  });
  it('counts valid rows, clips and closures only once and keeps duplicate source indices', () => {
    const rows = examples();
    rows[0].feature.x.pop();
    rows[1].feature.x[5] = NaN;
    rows[2].feature.gate = 0;
    rows[3].baseline[2] = Infinity;
    rows[4].target = undefined;
    const { issue, summary } = inspectDataset([
      { role: 'train', take: clip('one', rows), segment: [0, 63] },
      { role: 'off', take: clip('two') },
      { role: 'test', take: clip('two'), segment: [0, 0] },
      { role: 'test', take: clip('one') },
      { role: 'train', take: { ...clip('invalid'), reason: 'Ungeeignet.' } },
      { role: 'train', take: clip('two') },
    ]);
    expect(issue).toMatch(/Gleiche Tonspur/);
    expect(summary).toEqual({
      train: 59,
      test: 96,
      trainClosures: 29,
      testClosures: 48,
      trainClips: 1,
      testClips: 1,
      duplicates: [3, 5],
    });
    expect(() => fit({ train: rows, test: examples() })).toThrow(/Unvollständige/);
  });
  it('does not silently train on an empty or out-of-range trim', () => {
    const trimmed: Source = { role: 'train', take: clip('trimmed'), segment: [64, 190] };
    expect(datasetSummary([trimmed]).train).toBe(0);
    expect(
      prepare([
        { role: 'train', take: clip('enough') },
        { role: 'test', take: clip('other') },
        trimmed,
      ]),
    ).toMatch(/Lernbereich/);
  });
  it('tunes on whole learning clips and never selects a penalty from the test set', () => {
    const batch = prepare([
      { role: 'train', take: clip('left') },
      { role: 'train', take: clip('right') },
      { role: 'test', take: clip('holdout') },
    ]);
    if (typeof batch === 'string') throw Error(batch);
    const report = fit(batch);
    expect(report).toMatchObject({
      tuning: 'clips',
      trainClips: 2,
      testClips: 1,
      trainCount: 192,
      count: 96,
      regularization: 0.25,
    });
    for (const row of batch.test) row.target![1] = 0.55 - row.target![1];
    const changed = fit(batch);
    expect(changed.regularization).toBe(report.regularization);
    expect(changed.model.weights).toEqual(report.model.weights);
    expect(changed.model.enabled[1]).toBe(false);
  });
  it('leaves a gap between learning blocks, then fits on every learning measurement', () => {
    const train = [...examples(), ...examples().slice(0, 8)];
    const short = fit({ train: train.slice(0, 103), test: examples() });
    expect(short).toMatchObject({ tuning: 'fixed', regularization: 1 });
    const first = fit({ train, test: examples() });
    expect(first.tuning).toBe('blocks');
    train.slice(48, 56).forEach((row) => {
      row.target![1] = 1;
    });
    const second = fit({ train, test: examples() });
    expect(first.regularization).toBe(second.regularization);
    expect(first.model.weights[1]).not.toEqual(second.model.weights[1]);
  });
  it('protects an individual holdout clip from being masked by a longer, easier one', () => {
    const difficult = examples().slice(0, 8);
    for (const row of difficult) row.target![1] = 0.55 - row.target![1];
    const batch = prepare([
      { role: 'train', take: clip('train') },
      { role: 'test', take: clip('easy') },
      { role: 'test', take: clip('difficult', difficult) },
    ]);
    if (typeof batch === 'string') throw Error(batch);
    const pooled = fit({ train: batch.train, test: batch.test });
    const guarded = fit(batch);
    expect(pooled.model.enabled[1]).toBe(true);
    expect(guarded.testClips).toBe(2);
    const [easy, hard] = guarded.clipScores;
    expect([easy.count, hard.count]).toEqual([96, 8]);
    expect(easy.scores[1].regression).toBe(false);
    expect(hard.scores[1].regression).toBe(true);
    expect(hard.scores[1].before).toBeCloseTo(0.55 / Math.sqrt(2), 12);
    expect(guarded.scores[1].after ** 2).toBeCloseTo(
      (96 * easy.scores[1].after ** 2 + 8 * hard.scores[1].after ** 2) / 104,
      12,
    );
    expect(guarded.scores[1].gain).toBeGreaterThan(3);
    expect(guarded.scores[1].reason).toMatch(/Prüfclip 2/);
    expect(guarded.model.enabled).toEqual([true, false, true, true]);
  });
  it('protects lip seals on each clip even if the global jaw error improves', () => {
    const difficult = examples();
    const easy = examples();
    // Closed frames are quieter except for the deliberately misleading vowels.
    for (const row of [...easy, ...difficult]) {
      if (row.target![0] === 0) row.feature.gate = 0.5;
    }
    // Three false vowels add more than .02 error to the 48 seals of this
    // clip, but less than .02 when pooled across all 96 seals.
    for (let i = 0; i < 6; i += 2) {
      // The audio resembles a vowel, but the measured mouth stays closed.
      difficult[i].feature.gate = 1;
      difficult[i].feature.x[1] = 2;
      difficult[i].baseline[0] = 0.1;
    }
    const test = [...easy, ...difficult];
    const pooled = fit({ train: examples(), test });
    const guarded = fit({ train: examples(), test, testEnds: [96, 192] });
    expect(pooled.model.enabled[0]).toBe(true);
    expect(guarded.scores[0].gain).toBeGreaterThan(3);
    expect(guarded.clipScores[0].closure.regression).toBe(false);
    expect(guarded.clipScores[1].closure).toMatchObject({ count: 48, regression: true });
    expect(guarded.clipScores[1].closure.before).toBeCloseTo((3 * 0.1) / 48, 12);
    expect(guarded.closure.regression).toBe(2);
    expect(guarded.scores[0].reason).toMatch(/Lippenschluss.*Prüfclip 2/);
    expect(guarded.model.enabled[0]).toBe(false);
  });
  it('rejects repeated false vowels even when pooling both holdout clips', () => {
    const difficult = examples();
    for (let i = 0; i < 16; i += 2) {
      difficult[i].feature.x[1] = 2;
      difficult[i].baseline[0] = 0.1;
    }
    const report = fit({ train: examples(), test: [...examples(), ...difficult] });
    expect(report.scores[0].reason).toMatch(/Lippenschluss/);
    expect(report.model.enabled[0]).toBe(false);
  });
  it('shows a finite gain for an already perfect baseline and explains fallback', () => {
    const test = examples();
    test.forEach((row) => {
      row.baseline = row.target!.slice();
    });
    const report = fit({ train: examples(), test });
    expect(report.model.enabled.some(Boolean)).toBe(false);
    expect(report.scores.every((score) => score.gain === 0 && score.reason)).toBe(true);
  });
  it('learns on the training partition only and rejects a drifting test channel', () => {
    const train = examples(),
      test = examples();
    const good = fit({ train, test });
    expect(good.model.enabled).toEqual([true, true, true, true]);
    expect(validModel(good.model)).toBe(true);
    for (const row of test) row.target![1] = 0.55 - row.target![1];
    const drift = fit({ train, test });
    expect(drift.model.weights).toEqual(good.model.weights);
    expect(drift.model.enabled).toEqual([true, false, true, true]);
    expect(driveSpeech(test[1].baseline, drift.model, test[1].feature, false)[1]).toBe(0);
  });
  it('withholds jaw without closure examples and rejects invalid weights', () => {
    const test = examples();
    for (const row of test) row.target![0] += 0.1;
    const { model } = fit({ train: examples(), test });
    expect(model.enabled[0]).toBe(false);
    model.weights[0][1] = NaN;
    expect(validModel(model)).toBe(false);
    expect(validModel({ version: 1, weights: [], enabled: [true] })).toBe(false);
  });
  it('preserves phoneme seals during playback and silence outside the clip', () => {
    const { model } = fit({ train: examples(), test: examples() });
    const pcm = Int16Array.from({ length: 24000 }, (_, i) =>
      Math.round(25000 * Math.sin(i * 0.22)),
    );
    const audio = { currentTime: 0.44 } as AudioContext;
    const track = createArticulationTrack({
      pcm,
      origin: 0,
      audio,
      marks: [{ sample: 8300, id: 21, length: 5100 }],
    });
    expect(track('neutral', model)[0]).toBe(0);
    const standard = articulationSampler({ pcm });
    expect(standard(2, 'neutral', model)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(standard(0.32, 'neutral', model)).not.toEqual(standard(0.32, 'neutral'));
    expect(acousticReader(new Int16Array(24000))(0.5).gate).toBe(0);
    expect(articulationSampler({ pcm: new Int16Array(24000) })(0.5, 'neutral', model)).toEqual([
      0, 0, 0, 0, 0, 0,
    ]);
  });
  it('persists roles and trims in the local project and rejects corrupt ranges', async () => {
    const files = [new File(['test'], 'a.mp4', { type: 'video/mp4' })];
    const data = project(files, neutral, 0, 4, -1, ['train'], [[1, 33]]);
    expect(await restore(data)).toMatchObject({ roles: ['train'], segments: [[1, 33]] });
    await expect(restore(project(files, neutral, 0, 4, -1, ['train'], [[15, 1]]))).rejects.toThrow(
      'Ausschnitt',
    );
  });
});

describe('Creator clip analysis', () => {
  it('does not decode after cancellation during the file read', async () => {
    const controller = new AbortController();
    const file = new File(['x'], 'clip.mp4');
    const decode = vi.fn<OfflineAudioContext['decodeAudioData']>();
    vi.stubGlobal(
      'OfflineAudioContext',
      class {
        decodeAudioData = decode;
      },
    );
    vi.spyOn(file, 'arrayBuffer').mockImplementation(async () => {
      controller.abort();
      return new ArrayBuffer(4);
    });
    try {
      await expect(analyzeVoice(file, [], 640, 1, controller.signal)).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(decode).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('explains every discarded frame and preserves timeline alignment', async () => {
    const signal = new AbortController().signal;
    const channel = Float32Array.from({ length: 24000 }, (_, i) => 0.3 * Math.sin(i * 0.22));
    let channels = 1;
    vi.stubGlobal(
      'OfflineAudioContext',
      class {
        async decodeAudioData() {
          return {
            duration: 1,
            length: channel.length,
            numberOfChannels: channels,
            getChannelData: () => channel,
          };
        }
      },
    );
    const face = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5 }));
    face[61].x = 0.4;
    face[291].x = 0.6;
    const frame: Frame = {
      time: 0.25,
      face,
      yaw: 0,
      body: [],
      outline: [],
      extra: [],
      pose: {
        lips: [0.2, 0.4, 0, 0, 0, 0],
        gaze: [],
        mouth: [],
        angles: [],
        expression: [],
        lids: [],
        asymmetry: [],
        offset: [],
        surface: new Float32Array(),
        time: 0,
      },
    };
    const close = face.slice();
    close[61] = { x: 0.58, y: 0.5 };
    const frames = [
      frame,
      { ...frame, pose: undefined },
      { ...frame, yaw: 35 },
      { ...frame, face: [] },
      { ...frame, face: close },
      { ...frame, time: 0.999 },
    ];
    try {
      const result = await analyzeVoice(new File(['x'], 'clip.mp4'), frames, 640, 1, signal);
      expect(result.valid).toBe(1);
      expect(result.rows).toHaveLength(6);
      expect(result.rows[0].target).toEqual(frame.pose?.lips);
      expect(result.rows.slice(1).every((row) => !row.target)).toBe(true);
      expect(result.rows.map((row) => row.excluded)).toEqual([
        undefined,
        'Keine stabile Gesichtsmessung',
        'Kopf zu weit gedreht',
        'Augen oder Lippen am Bildrand',
        'Mund zu klein',
        'Zu leise oder ohne Ton',
      ]);
      expect(result.excluded?.map((item) => item.count)).toEqual([1, 1, 1, 1, 1]);
      expect(result.hash).toMatch(/^[a-f0-9]{64}$/);
      channels = 2;
      const stereo = await analyzeVoice(new File(['y'], 'other.mp4'), [frame], 640, 1, signal);
      expect(stereo.hash).toEqual(result.hash);
      expect(stereo.rows[0].feature).toEqual(result.rows[0].feature);
      const observed = await analyzeVoice(
        new File(['y'], 'other.mp4'),
        [
          { ...frame, time: 0.999, mediaTime: 0.958 },
          { ...frame, time: 0.958 },
          { ...frame, time: 0.999 },
        ],
        640,
        1,
        signal,
      );
      expect(observed.rows[0].feature).toEqual(observed.rows[1].feature);
      expect(observed.rows[0].baseline).toEqual(observed.rows[1].baseline);
      expect(observed.rows[0].target).toEqual(frame.pose?.lips);
      expect(observed.rows[2].excluded).toBe('Zu leise oder ohne Ton');
      const mismatched = await analyzeVoice(
        new File(['y'], 'other.mp4'),
        [frame],
        640,
        1.4,
        signal,
      );
      expect(mismatched.reason).toMatch(/400 ms.*250 ms/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
