import { describe, expect, it } from 'vitest';
import { fit } from '@/modules/creator/training';
import { articulationSampler } from '@/modules/master/avatar/hybrid';
import {
  acousticReader,
  driveSpeech,
  featureCount,
  outputs,
  type SpeechModel,
} from '@/modules/master/avatar/speechModel';

const pcm = new Int16Array(24000).fill(8000);
const frame = acousticReader(pcm)(0.5);
const model: SpeechModel = {
  version: 1,
  enabled: outputs.map(() => true),
  weights: [0.4, 0.3, 0.6, 0.2].map((bias) => [bias, ...Array(featureCount - 1).fill(0)]),
};

describe('Creator and Master speech parity', () => {
  it('uses the fitted jaw in pose units for tuning, holdout and marked playback', () => {
    const rows = Array.from({ length: 96 }, (_, i) => {
      const open = i % 2;
      const x = Array<number>(featureCount).fill(0);
      x[0] = 1;
      x[1] = open * 2;
      return {
        feature: { x, gate: 1 },
        baseline: [open * 0.2, 0, 0, 0, 0, 0],
        target: [open * 0.4, 0, 0, 0, 0, 0],
      };
    });
    const report = fit({ train: rows, trainEnds: [48, 96], test: rows.slice(0, 48) });
    expect(report.model.enabled[0]).toBe(true);
    expect(report.trials).toHaveLength(3);
    for (const { regularization, rmse } of report.trials) {
      const penalty = regularization * 4;
      // Ridge moves both classes toward the mean. Only sub-threshold
      // predictions at closure snap back to zero.
      const error = (0.2 * penalty) / (48 + penalty);
      expect(rmse).toBeCloseTo(Math.hypot(error, error < 0.012 ? 0 : error) / Math.sqrt(8), 12);
    }
    const error = rows.map(
      ({ baseline, feature, target }) =>
        (driveSpeech(baseline, report.model, feature, true)[0] - target[0]) ** 2,
    );
    expect(Math.sqrt(error.reduce((sum, e) => sum + e, 0) / rows.length)).toBeCloseTo(
      report.scores[0].after,
      12,
    );
  });

  it('can open a zero baseline jaw, unless the audio gate or a local seal closes it', () => {
    const rest = [0, 0, 0, 0, 0, 0];
    expect(driveSpeech(rest, model, frame, true)[0]).toBeCloseTo(0.4);
    expect(driveSpeech(rest, model, frame, false)[0]).toBeCloseTo(0.4);
    expect(driveSpeech(rest, model, frame, true, 0)).toEqual(rest);
    expect(driveSpeech(rest, model, { ...frame, gate: 0 }, true)).toEqual(rest);
  });

  it('does not switch predictors for a mark elsewhere in the utterance', () => {
    const raw = articulationSampler({ pcm });
    const marked = articulationSampler({ pcm, marks: [{ sample: 0, length: 2400, id: 21 }] });
    const predicted = raw(0.5, 'neutral', model);
    expect(predicted).toEqual([0.4, 0.3, 0.6, 0, 0.2, 0]);
    expect(marked(0.5, 'neutral', model)).toEqual(predicted);
  });

  it('retains phoneme shapes and closes on contacts and pauses even over loud PCM', () => {
    const pose = (id: number) =>
      articulationSampler({ pcm, marks: [{ sample: 7200, length: 9600, id }] })(
        0.5,
        'neutral',
        model,
      );
    for (const id of [21, 0]) expect(pose(id)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(pose(7)[1]).toBeGreaterThan(pose(6)[1]);
    expect(pose(6)[4]).toBeGreaterThan(pose(7)[4]);
    expect(pose(2)[1]).toBeCloseTo(0.3);
    const partial = driveSpeech([0.2, 0, 0, 0.1, 0, 0], model, frame, true, 0.5);
    expect(partial).toEqual([0.2, 0.15, 0.3, 0.1, 0.1, 0]);
  });
});
