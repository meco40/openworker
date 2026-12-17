import { describe, expect, it } from 'vitest';
import {
  donorChannels,
  forecastDonorDelta,
  trainDonorDynamics,
} from '@/modules/creator/donorDynamics';

function clip(id: number, role: 'motion-train' | 'motion-eval', neutral: number, dropped = false) {
  const phase = id * 0.37;
  const rows = Array.from({ length: 100 }, (_, i) => ({
    ptsUs: i * 40000 + (dropped && i >= 44 ? 300000 : 0),
    values: [
      neutral + 0.11 * Math.sin(i * 0.65 + phase),
      neutral + 0.13 * Math.cos(i * 0.65 + phase),
      0.5,
      0.25 + 0.2 * Math.sin(i * 0.84 + phase),
      0.26 + 0.18 * Math.cos(i * 0.84 + phase),
      0.23 * Math.sin(i * 0.33 + phase),
      0.03 * Math.cos(i * 0.42 + phase),
      0.05 * Math.sin(i * 0.33 + phase),
    ],
  }));
  return {
    clip: 'clip-' + String(id).padStart(2, '0'),
    role,
    sourceSha256: id.toString(16).repeat(64),
    rows,
  };
}
function material() {
  return {
    format: 'betaclaw.creator.avatar-motion',
    version: 1,
    channels: [...donorChannels],
    clips: [
      clip(1, 'motion-train', 0.35, true),
      clip(2, 'motion-train', 0.45),
      clip(3, 'motion-eval', 0.56),
    ],
  };
}
describe('Creator · anonymous donor dynamics', () => {
  it('learns temporal changes from separate donors and beats persistence and velocity on the held-out synthetic cycles', () => {
    const source = material();
    const model = trainDonorDynamics(source);
    expect(model.clips).toMatchObject({ train: 2, evaluation: 1, nonContiguous: 3 });
    expect(model.channels[0].accepted).toBe(true);
    expect(model.channels[0].fitted).toBeLessThan(model.channels[0].constantVelocity * 0.25);
    expect(model.channels[0].fitted).toBeLessThan(model.channels[0].persistence * 0.25);
    expect(model.channels[2].accepted).toBe(false); // Flat mouth width: no gain to learn.
    expect(JSON.stringify(model)).not.toContain(source.clips[0].sourceSha256);
    expect(trainDonorDynamics(source)).toEqual(model);
    const held = source.clips[2].rows;
    const context = held.slice(6, 9);
    const prior = forecastDonorDelta(model, context, held[9].ptsUs)!;
    expect(Math.abs(prior[0] - (held[9].values[0] - held[8].values[0]))).toBeLessThan(0.02);
    expect(prior[2]).toBe(0);
  });

  it('never forms a motion window across a short explicit review exclusion', () => {
    const source = material();
    const [a, b, held] = source.clips;
    const startUs = b.rows[25].ptsUs;
    const sparse = { ...b, rows: b.rows.filter((row) => row.ptsUs !== startUs) };
    const sampledOnly = trainDonorDynamics({ ...source, clips: [a, sparse, held] });
    const exclusions = { version: 1, ranges: [{ startUs, endUs: startUs + 1 }] };
    const corrected = trainDonorDynamics({
      ...source,
      clips: [a, { ...sparse, exclusions }, held],
    });
    expect(corrected.clips.windows).toBe(sampledOnly.clips.windows - 3);
    expect(corrected.clips.nonContiguous).toBe(sampledOnly.clips.nonContiguous + 3);
    expect(corrected.clips.evaluationWindows).toBe(sampledOnly.clips.evaluationWindows);
    expect(JSON.stringify(corrected)).not.toContain('exclusions');
    expect(JSON.stringify(corrected)).not.toContain('startUs');
  });

  it('rejects exclusion metadata on evaluation and any leaked excluded source row', () => {
    const source = material();
    const [a, b, held] = source.clips;
    const startUs = held.rows[25].ptsUs;
    const exclusions = { version: 1, ranges: [{ startUs, endUs: startUs + 1 }] };
    expect(() => trainDonorDynamics({ ...source, clips: [a, b, { ...held, exclusions }] })).toThrow(
      /Prüfclips müssen vollständig bleiben/,
    );
    expect(() => trainDonorDynamics({ ...source, clips: [a, { ...b, exclusions }, held] })).toThrow(
      /ausgeschlossene Bewegungsmessung/,
    );
  });

  it('uses only deltas and never forecasts across unavailable or unordered source samples', () => {
    const source = material();
    const model = trainDonorDynamics(source);
    const original = source.clips[2].rows.slice(6, 9);
    const newNeutral = original.map((row) => ({
      ...row,
      values: row.values.map((v, i) => (i < 3 ? v + 0.12 : v)),
    }));
    const current = source.clips[2].rows[9].ptsUs;
    const a = forecastDonorDelta(model, original, current)!;
    const b = forecastDonorDelta(model, newNeutral, current)!;
    a.forEach((v, i) => expect(b[i]).toBeCloseTo(v, 12));
    expect(forecastDonorDelta(model, original, current + 400000)).toBeUndefined();
    expect(forecastDonorDelta(model, original.slice().reverse(), current)).toBeUndefined();
    expect(forecastDonorDelta(model, original.slice(0, 2), current)).toBeUndefined();
    expect(
      forecastDonorDelta(model, source.clips[0].rows.slice(43, 46), source.clips[0].rows[46].ptsUs),
    ).toBeUndefined();
  });

  it('rejects shared files, unknown channels and non-anonymous rows even when roles are different', () => {
    const source = material();
    const [a, b, c] = source.clips;
    expect(() =>
      trainDonorDynamics({ ...source, clips: [a, b, { ...c, sourceSha256: a.sourceSha256 }] }),
    ).toThrow(/bereits verwendet/);
    expect(() =>
      trainDonorDynamics({ ...source, clips: [a, b, { ...c, role: 'motion-train' }] }),
    ).toThrow(/separater Prüfclip/);
    expect(() =>
      trainDonorDynamics({ ...source, channels: [...source.channels].reverse() }),
    ).toThrow(/Bewegungsformat/);
    expect(() =>
      trainDonorDynamics({
        ...source,
        clips: [
          a,
          b,
          { ...c, rows: c.rows.map((v, i) => (i === 0 ? { ...v, rgb: 'unzulässig' } : v)) },
        ],
      }),
    ).toThrow(/Bewegungszeitstempel/);
    expect(() =>
      trainDonorDynamics({
        ...source,
        clips: [a, b, { ...c, rows: c.rows.map((v, i) => ({ ...v, ptsUs: i * 250000 })) }],
      }),
    ).toThrow(/zusammenhängende/);
  });

  it('keeps unchanged and unpredictable channels disabled instead of claiming generalization', () => {
    const source = material();
    const held = source.clips[2];
    held.rows = held.rows.map((row, i) => ({
      ...row,
      values: [0.5 + (i % 2 ? 0.02 : -0.02), 0.3, 0.5, 0.5, 0.5, 0, 0, 0],
    }));
    const model = trainDonorDynamics(source);
    expect(model.channels.every((v) => !v.accepted)).toBe(true);
    expect(forecastDonorDelta(model, held.rows.slice(3, 6), held.rows[6].ptsUs)).toEqual([
      0, 0, 0, 0, 0, 0, 0, 0,
    ]);
  });

  it('only extrapolates the explicitly trained mouth, eye or head control family', () => {
    const source = material();
    const model = trainDonorDynamics(source, 'eyes');
    expect(model.focus).toBe('eyes');
    expect(model.channels.filter((v) => v.requested).map((v) => v.name)).toEqual([
      'blinkL',
      'blinkR',
    ]);
    expect(model.channels.filter((v) => v.accepted).every((v) => v.name.startsWith('blink'))).toBe(
      true,
    );
    expect(model.channels[0].weights.every((v) => v === 0)).toBe(true);
  });

  it('refuses a model artifact forged to move a channel outside the selected skill', () => {
    const source = material();
    const model = trainDonorDynamics(source, 'eyes');
    const forged = {
      ...model,
      channels: model.channels.map((channel) =>
        channel.name === 'jaw'
          ? { ...channel, accepted: true, requested: true, weights: [1, 0, 0, 0, 0, 0] }
          : channel,
      ),
    };
    const observed = source.clips[2].rows.slice(5, 8);
    const next = source.clips[2].rows[8].ptsUs;
    expect(forecastDonorDelta(forged, observed, next)).toBeUndefined();
    expect(forecastDonorDelta({ ...model, focus: 'mouth' }, observed, next)).toBeUndefined();
    expect(forecastDonorDelta(model, observed, next)?.[0]).toBe(0);
  });

  it('rejects the exact nontrivial control replay across roles despite another file hash and PTS origin', () => {
    const source = material();
    source.clips[2].rows = source.clips[0].rows.map((row) => ({
      ptsUs: row.ptsUs + 83333,
      values: [...row.values],
    }));
    expect(() => trainDonorDynamics(source)).toThrow(/Bewegungswiederholung/);
  });

  it('does not infer duplicate identity from independent static recordings or a single constant frame', () => {
    const source = material();
    for (const clip of source.clips) {
      clip.rows = clip.rows.map((row) => ({
        ...row,
        values: [0.35, 0.2, 0.5, 0.26, 0.27, 0.04, -0.01, 0],
      }));
    }
    const model = trainDonorDynamics(source);
    expect(model.clips.train).toBe(2);
    expect(model.clips.evaluation).toBe(1);
    expect(model.channels.every((v) => !v.accepted)).toBe(true);
  });
});
