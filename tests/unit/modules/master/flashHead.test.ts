import { describe, expect, it, vi } from 'vitest';
import { paint, smileLevel, type Expression } from '@/modules/master/avatar/flashHead';
import { createRestMotion } from '@/modules/master/avatar/flashHeadMotion';

const plan = {
  breaths: [{ inhale: 1.5, exhale: 2, rest: 0.3, depth: 0.9 }],
  blinks: [{ wait: 3.2, close: 0.09, open: 0.16 }],
  targets: [-1, 1].map((x) => ({ hold: 1.8, x, y: 0, yaw: x * 2, pitch: 0, roll: x })),
};

describe('FlashHead · Ruhebewegung', () => {
  it('still breathes, turns and closes both lids after 30 seconds', () => {
    const move = createRestMotion(plan);
    const late = Array.from({ length: 42 * 30 }, () => move('idle', 1 / 30, false, false)).slice(
      30 * 30,
    );
    expect(Math.max(...late.map((p) => p.lift))).toBeGreaterThan(0.7);
    expect(Math.min(...late.map((p) => p.lift))).toBeLessThan(0.1);
    expect(late.some((p) => p.angles[0] > 0.02)).toBe(true);
    expect(late.some((p) => p.angles[0] < -0.02)).toBe(true);
    expect(new Set(late.map((p) => p.lid))).toEqual(new Set([0, 1, 2, 3]));
  });

  it('settles before the first live frame and resumes smoothly on stop', () => {
    const move = createRestMotion(plan);
    for (let i = 0; i < 90; i++) move('listening', 1 / 30, false, false);
    for (let i = 0; i < 10; i++) move('idle', 1 / 30, false, true);
    const start = move('idle', 0, false, false);
    expect(start.lid).toBe(0);
    expect(start.angles.every((angle) => !angle)).toBe(true);
    expect(start.lift).toBe(0);
    for (let i = 0; i < 20; i++) move('idle', 1 / 30, false, false);
    expect(move('idle', 1 / 30, false, false).angles.some(Boolean)).toBe(true);
    const reduced = move('idle', 1 / 30, true, false);
    expect(reduced.angles.every((angle) => !angle)).toBe(true);
    expect(reduced.lift).toBe(0);
  });
});

const block = 23040;
const levels = (mode: Expression, text: string) =>
  Array.from({ length: 6 }, (_, index) => smileLevel(mode, text, block * index, block * 5));

describe('FlashHead · Bildgröße', () => {
  it.each([1024, 512])(
    'draws the complete %i px portrait and releases it on stop',
    async (size) => {
      const canvas = { width: 512, height: 512 };
      const drawImage = vi.fn<() => number[]>(() => [canvas.width, canvas.height]);
      const ctx = { canvas, drawImage } as unknown as CanvasRenderingContext2D;
      const frame: ImageBitmap = { width: size, height: size, close: vi.fn<() => void>() };
      const stop = new AbortController();
      vi.stubGlobal('requestAnimationFrame', () => 1);
      vi.stubGlobal('cancelAnimationFrame', vi.fn<(id: number) => void>());
      try {
        const done = paint(ctx, [frame], () => 0, stop.signal);
        stop.abort();
        await done;
        expect(drawImage).toHaveReturnedWith([size, size]);
        expect(drawImage).toHaveBeenCalledWith(frame, 0, 0);
        expect(frame.close).toHaveBeenCalledTimes(1);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
});

describe('FlashHead · Mimik', () => {
  it('respects manual control and releases the smile in the silent tail', () => {
    expect(levels('neutral', 'Prima!')).toEqual([0, 0, 0, 0, 0, 0]);
    expect(levels('smile', 'Hier ist der Termin.')).toEqual([7, 10, 10, 10, 2, 0]);
  });

  it('limits automatic smiles to positive openings of local replies', () => {
    for (const text of ['Prima, das hat geklappt!', 'Ich freue mich!', 'Congratulations!']) {
      expect(levels('auto', text)).toEqual([7, 8, 8, 2, 0, 0]);
    }
    for (const text of [
      '',
      'Ich freue mich nicht.',
      'Super, aber leider zu spät',
      'Zitat: Prima!',
    ]) {
      expect(levels('auto', text)).toEqual([0, 0, 0, 0, 0, 0]);
    }
  });
});
