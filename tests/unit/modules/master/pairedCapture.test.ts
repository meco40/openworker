import { describe, it, expect } from 'vitest';
import { PairedSamples } from '@/modules/master/training/pairedCapture';

const mesh = Array.from({ length: 478 }, () => ({ x: 0.1, y: 0.2, z: 0.3 }));

const camera = { width: 1280, height: 720 };
const detail = {
  matrix: Array(16).fill(0),
  scores: Object.fromEntries(Array.from({ length: 52 }, (_, i) => [i, 0])),
};

describe('Lokale Audio- und Gesichtsaufnahme', () => {
  it('verknüpft Audio und Landmarken auf derselben Zeitachse und trennt ungültige Frames aus', async () => {
    const take = new PairedSamples(camera);
    take.append(10000, new Int16Array(128));
    take.append(16000, new Int16Array(1600).fill(22));
    take.append(17600, new Int16Array(1600).fill(-11));
    take.frame(0.9, mesh, detail);
    take.frame(1.05, mesh, detail);
    take.frame(1.07, mesh);
    take.frame(1.09, mesh.slice(1), detail);
    take.frame(1.15, mesh, detail);
    take.frame(1.14, mesh, detail);
    take.frame(1.2, mesh, detail);
    const file = take.finish(true);
    const data = JSON.parse(await file!.text());
    expect(data).toMatchObject({ version: 2, camera });
    expect(data.frames.map((f: { sample: number }) => f.sample)).toEqual([800, 2400]);
    expect(data.frames[1].xyz).toHaveLength(1434);
    expect(data.pcm[1600]).toBe(-11);
    expect(take.finish(true)).toBeUndefined();
  });

  it('verwirft abgebrochene und unterbrochene Aufnahmen', () => {
    for (const keep of [false, true]) {
      const take = new PairedSamples(camera);
      take.append(0, new Int16Array(8000));
      take.frame(0.1, mesh, detail);
      take.frame(0.3, mesh, detail);
      if (keep) take.append(16000, new Int16Array(8000));
      expect(take.finish(keep)).toBeUndefined();
    }
  });
});
