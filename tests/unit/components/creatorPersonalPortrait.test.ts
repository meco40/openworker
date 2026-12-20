import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import * as storage from '@/modules/creator/creatorStorage';
import { neutral } from '@/modules/master/avatar/corrections';
import { portraitFeatures } from '@/modules/master/avatar/portraitRenderer';
import {
  activatePortrait,
  forgetPortrait,
  modeKey,
  preferAvatar,
  useActivePortrait,
  validPortrait,
  type PersonalPortrait,
} from '@/modules/master/avatar/personalPortrait';

function portrait(dx = 0): PersonalPortrait {
  const face = Array.from({ length: 478 }, () => ({ x: 0.5 + dx, y: 0.5, z: 0 }));
  for (const [i, x, y] of [
    [33, 0.3, 0.3],
    [263, 0.7, 0.4],
    [133, 0.45, 0.32],
    [362, 0.55, 0.35],
    [61, 0.42, 0.6],
    [291, 0.58, 0.64],
    [13, 0.5, 0.61],
    [14, 0.5, 0.63],
    [10, 0.5, 0.15],
    [152, 0.5, 0.9],
  ])
    face[i] = { x: x + dx, y, z: 0 };
  return {
    file: new File(['portrait'], 'photo.png', { type: 'image/png' }),
    sha256: '2a'.repeat(32),
    width: 640,
    height: 960,
    face,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem(modeKey('a'));
  localStorage.removeItem(modeKey('b'));
});

it('derives feature locations and rotation from each scan in image-width units', () => {
  const first = portrait();
  const second = portrait(0.1);
  expect(validPortrait(first)).toBe(true);
  expect(validPortrait(second)).toBe(true);
  const a = portraitFeatures(first);
  const b = portraitFeatures(second);
  expect(a.ratio).toBe(1.5);
  expect(a.mouth[0]).toBeCloseTo(0.5);
  expect(b.mouth[0]).toBeCloseTo(0.6);
  expect(b.mouth[1]).toBeCloseTo(0.93);
  expect(b.mouth[2]).toBeCloseTo(0.16);
  expect(b.mouth[3]).toBeCloseTo(0.06);
  expect(a.span).toBeCloseTo(Math.hypot(0.4, 0.15));
  expect(a.span).toBeCloseTo(b.span);
  expect(b.eyes[0][0] - a.eyes[0][0]).toBeCloseTo(0.1);
  expect(b.eyes[1][0] - a.eyes[1][0]).toBeCloseTo(0.1);
});

it('rejects degenerate or incomplete landmarks before writing the avatar', async () => {
  const save = vi.spyOn(storage, 'writeCreatorData').mockResolvedValue();
  const source = portrait();
  await expect(activatePortrait('', source, neutral)).rejects.toThrow(/Persona/);
  const broken = portrait();
  broken.face[61] = broken.face[291];
  const outside = portrait(0.31);
  const badDepth = portrait();
  badDepth.face[10].z = NaN;
  for (const item of [
    broken,
    outside,
    badDepth,
    { ...source, face: source.face.slice(0, 468) },
    { ...source, width: 65536 },
  ]) {
    expect(validPortrait(item)).toBe(false);
    await expect(activatePortrait('a', item, neutral)).rejects.toThrow(/Porträt/);
  }
  expect(save).not.toHaveBeenCalled();
  expect(localStorage.getItem(modeKey('a'))).toBeNull();
});

it('activates only after a successful save, keeps the Hybrid choice separate and forgets only the requested persona', async () => {
  const records = new Map<string, unknown>();
  vi.spyOn(storage, 'readCreatorData').mockImplementation(
    async <T>(scope: string) => records.get(scope) as T | undefined,
  );
  const write = vi
    .spyOn(storage, 'writeCreatorData')
    .mockImplementation(async (scope, _key, value) => {
      if (value === undefined) records.delete(scope);
      else records.set(scope, value);
    });
  const a = portrait();
  const b = { ...portrait(0.1), sha256: 'bc'.repeat(32) };
  write.mockRejectedValueOnce(Error('quota'));
  await expect(activatePortrait('a', a, neutral)).rejects.toThrow('quota');
  expect(localStorage.getItem(modeKey('a'))).toBeNull();
  await activatePortrait('a', a, { ...neutral, jaw: 100 });
  await activatePortrait('b', b, neutral);
  const { result, rerender } = renderHook((id: string) => useActivePortrait(id), {
    initialProps: 'a',
  });
  await waitFor(() => expect(result.current?.portrait?.profile.jaw).toBe(65));
  expect(result.current?.mode).toBe('portrait');
  act(() => preferAvatar('a', 'hybrid'));
  await waitFor(() => expect(result.current?.mode).toBe('hybrid'));
  expect(result.current?.portrait?.sha256).toBe(a.sha256);
  rerender('b');
  expect(result.current?.portrait?.sha256).not.toBe(a.sha256);
  await waitFor(() => expect(result.current?.portrait?.sha256).toBe(b.sha256));
  expect(result.current?.mode).toBe('portrait');
  await act(async () => forgetPortrait('b'));
  await waitFor(() => expect(result.current?.portrait).toBeUndefined());
  expect(records.has('a')).toBe(true);
  expect(localStorage.getItem(modeKey('b'))).toBeNull();
  expect(records.has('b')).toBe(false);
});
