import { describe, expect, it } from 'vitest';
import { project, restore, sampleTimes, frameAt } from '@/modules/creator/project';
import { normalize, neutral } from '@/modules/master/avatar/corrections';
import { inFrame, visible } from '@/modules/creator/scan';

describe('Creator', () => {
  it('keeps 24 Hz on short videos, caps long recordings, and holds the last sample', () => {
    const times = sampleTimes(14).map((time) => ({ time }));
    expect(times).toHaveLength(336);
    expect(frameAt(times, 0)).toBe(0);
    expect(frameAt(times, 1)).toBe(24);
    expect(frameAt(times, 14)).toBe(335);
    expect(sampleTimes(180)).toHaveLength(720);
    expect(sampleTimes(180).at(-1)).toBeGreaterThan(179);
    expect(() => sampleTimes(Infinity)).toThrow('Keine gültige Videolänge.');
  });
  it('separates face coordinates from pose visibility', () => {
    const p = { x: 0.4, y: 0.3, visibility: 0 };
    expect(inFrame(p)).toBe(true);
    expect(visible(p)).toBe(false);
    expect(visible({ ...p, visibility: 0.99 })).toBe(true);
    expect(inFrame({ ...p, x: -0.02 })).toBe(false);
  });
  it('clamps imported values without carrying unknown fields into the shader', () => {
    expect(normalize({ yaw: 100, lids: -125, jaw: NaN, roll: '5', unknown: true })).toEqual({
      ...neutral,
      yaw: 12,
      lids: -75,
    });
  });
  it('preserves local source files, selection and profile through a project roundtrip', async () => {
    const files = [
      new File(['test-a'], 'Bild 6.jpg', { type: 'image/jpeg' }),
      new File(['test-b'], 'Blick.mp4', { type: 'video/mp4' }),
    ];
    const data = project(files, { ...neutral, yaw: -2 }, 1, 73, 0);
    const value = await restore(data);
    expect(value).toMatchObject({ base: 0, selected: 1, frame: 73, profile: { yaw: -2 } });
    expect(await Promise.all(value.files.map((file) => file.text()))).toEqual(['test-a', 'test-b']);
    expect(value.roles).toEqual([undefined, undefined]);
    expect(value.segments).toEqual([undefined, undefined]);
    await expect(restore(data.slice(0, data.size - 1))).rejects.toThrow('Material beschädigt.');
    await expect(
      restore(project([new File(['x'], 'x.html', { type: 'text/html' })], neutral, 0, 0)),
    ).rejects.toThrow('Material beschädigt.');
  });
  it('keeps exact binary sources and per-file metadata aligned, including excluded clips', async () => {
    const bytes = [
      [0, 0xff],
      [0xfe, 0, 0x80],
      [13, 10, 0, 1],
      [1, 2, 0xff],
    ];
    const names = ['Blick.png', 'Grüße.webm', 'Test.mp4', 'Aus.mov'];
    const types = ['image/png', 'video/webm', 'video/mp4', 'video/quicktime'];
    const files = bytes.map(
      (data, i) => new File([new Uint8Array(data)], names[i], { type: types[i] }),
    );
    const saved = project(
      files,
      neutral,
      2,
      719,
      0,
      [undefined, 'train', 'test', 'off'],
      [undefined, [3, 719], undefined, [2, 8]],
    );
    const opened = await restore(saved);
    expect(opened).toMatchObject({
      base: 0,
      selected: 2,
      frame: 719,
      roles: [undefined, 'train', 'test', 'off'],
      segments: [undefined, [3, 719], undefined, [2, 8]],
    });
    for (const [i, file] of opened.files.entries()) {
      expect(file.name).toBe(names[i]);
      expect(file.type).toBe(types[i]);
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array(bytes[i]));
    }
    await expect(restore(new Blob([saved, 'extra']))).rejects.toThrow('Projektgröße');
  });
  it('does not silently reassign clips from malformed training metadata', async () => {
    const video = { name: 'A.mp4', type: 'video/mp4', size: 2 };
    const image = { name: 'Bild.png', type: 'image/png', size: 2 };
    function fixture(extra: object) {
      // Handwritten BCA1 record, independent of the current writer.
      const payload = new TextEncoder().encode(
        JSON.stringify({
          files: [image, video],
          selected: 1,
          frame: 0,
          ...extra,
        }),
      );
      const header = new DataView(new ArrayBuffer(8));
      header.setUint32(0, 0x42434131);
      header.setUint32(4, payload.length);
      return new Blob([header, payload, 'abcd']);
    }
    expect(await restore(fixture({}))).toMatchObject({
      roles: [undefined, undefined],
      segments: [undefined, undefined],
      base: -1,
    });
    for (const roles of [[null, 'offf'], [null], ['train', 'test'], { 1: 'off' }]) {
      await expect(restore(fixture({ roles }))).rejects.toThrow('Rolle');
    }
    for (const segments of [[null], [[0, 1], null], { 1: [0, 1] }]) {
      await expect(restore(fixture({ segments }))).rejects.toThrow('Ausschnitt');
    }
    await expect(restore(fixture({ files: [image, null] }))).rejects.toThrow('Material');
  });
});
