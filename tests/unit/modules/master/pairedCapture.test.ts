import { describe, it, expect } from 'vitest';
import { PairedSamples } from '@/modules/master/training/pairedCapture';

const mesh = Array.from({ length: 478 }, () => ({ x: 0.1, y: 0.2, z: 0.3 }));

describe('Lokale Audio- und Gesichtsaufnahme', () => {
  it('verknüpft Audio und Landmarken auf derselben Zeitachse und trennt ungültige Frames aus', async () => {
    const take = new PairedSamples();
    take.append(10000, new Int16Array(128));
    take.append(16000, new Int16Array(1600).fill(22));
    take.append(17600, new Int16Array(1600).fill(-11));
    take.frame(0.9, mesh);
    take.frame(1.05, mesh);
    take.frame(1.09, mesh.slice(1));
    take.frame(1.15, mesh);
    take.frame(1.14, mesh);
    take.frame(1.2, mesh);
    const file = take.finish(true);
    const data = JSON.parse(await file!.text());
    expect(data.frames.map((f: { sample: number }) => f.sample)).toEqual([800, 2400]);
    expect(data.frames[1].xyz).toHaveLength(1434);
    expect(data.pcm[1600]).toBe(-11);
    expect(take.finish(true)).toBeUndefined();
  });

  it('verwirft abgebrochene und unterbrochene Aufnahmen', () => {
    for (const keep of [false, true]) {
      const take = new PairedSamples();
      take.append(0, new Int16Array(8000));
      take.frame(0.1, mesh);
      take.frame(0.3, mesh);
      if (keep) take.append(16000, new Int16Array(8000));
      expect(take.finish(keep)).toBeUndefined();
    }
  });
});
