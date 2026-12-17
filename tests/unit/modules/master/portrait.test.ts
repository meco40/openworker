import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createBrowserVisemes } from '@/modules/master/voice/browserVisemes';
import { validateAvatar } from '@/modules/master/avatar/validateAvatar';
import { AVATAR_MODEL_URL } from '@/modules/master/components/master-face-three/constants';
import { portraitStrength } from '@/modules/master/components/master-face-three/portrait';

describe('Master portrait', () => {
  it('anchors German mouth shapes to browser word boundaries and stops on cancellation', () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const m = createBrowserVisemes();
      m.prepare('Bitte meine Aufgaben');
      expect(m.currentViseme()).toBe('viseme_sil');
      m.boundary(0);
      expect(m.currentViseme()).toBe('viseme_PP');
      clock.mockReturnValue(95);
      expect(m.currentViseme()).toBe('viseme_I');
      m.boundary(6);
      expect(m.currentViseme()).toBe('viseme_PP');
      m.clear();
      expect(m.currentViseme()).toBe('viseme_sil');
    } finally {
      clock.mockRestore();
    }
  });
  it('ships a rig with both matching expression atlases', () => {
    const bytes = readFileSync('public' + AVATAR_MODEL_URL);
    const info = validateAvatar(Uint8Array.from(bytes).buffer);
    expect(info.missingChannels).toEqual([]);
    expect(info.texturePixels).toBeGreaterThan(0);
    for (const part of ['eyes', 'lips']) {
      const webp = readFileSync('public/models/master-' + part + '.webp');
      expect(webp.toString('ascii', 8, 16)).toBe('WEBPVP8 ');
      expect(webp.readUInt16LE(26)).toBe(320 * 9);
      expect(webp.readUInt16LE(28)).toBe(192 * 9);
    }
  });
  it.each(['blink', 'jaw', 'smile'] as const)(
    'maps %s monotonically from rest to full expression',
    (key) => {
      const values = Array.from({ length: 101 }, (_, i) => portraitStrength(key, i / 100));
      expect(values[0]).toBe(0);
      expect(values.at(-1)).toBeCloseTo(1);
      expect(values).toEqual([...values].sort((a, b) => a - b));
    },
  );
});
