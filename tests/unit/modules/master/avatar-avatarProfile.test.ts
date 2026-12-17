import { afterEach, describe, expect, it, vi } from 'vitest';
import { AVATAR_MODEL_URL } from '@/modules/master/components/master-face-three/constants';
import {
  DEFAULT_AVATAR_PROFILE,
  getAvatarSnapshot,
  resetAvatar,
  saveAvatarSettings,
  subscribeAvatar,
} from '@/modules/master/avatar/avatarProfile';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Lokale Avatarprofile', () => {
  it('liefert ohne Persona den Standardavatar', () => {
    expect(getAvatarSnapshot()).toEqual({
      url: AVATAR_MODEL_URL,
      intensity: 1,
      reducedMotion: false,
      model: null,
      ready: false,
      error: null,
    });
  });

  it('verwendet für unbekannte Personas einen stabilen Snapshot', () => {
    expect(getAvatarSnapshot('persona-a')).toBe(DEFAULT_AVATAR_PROFILE);
    expect(getAvatarSnapshot('persona-b')).toBe(DEFAULT_AVATAR_PROFILE);
  });

  it('öffnet ohne Persona keinen Speicher', () => {
    const open = vi.fn<() => void>();
    vi.stubGlobal('indexedDB', { open });

    const unsubscribe = subscribeAvatar(undefined, vi.fn<() => void>());
    unsubscribe();

    expect(open).not.toHaveBeenCalled();
  });

  it.each([-1, 1.01, Number.NaN, Number.POSITIVE_INFINITY])(
    'verwirft eine ungültige Intensität von %s',
    async (intensity) => {
      await expect(
        saveAvatarSettings('persona-a', { intensity, reducedMotion: false }),
      ).rejects.toThrow('Bewegungseinstellungen');
    },
  );

  it('verwirft eine leere Persona beim Zurücksetzen', async () => {
    await expect(resetAvatar('   ')).rejects.toThrow('Master-Persona');
  });

  it('verwirft eine leere Persona beim Speichern', async () => {
    await expect(saveAvatarSettings('', { intensity: 0.5, reducedMotion: true })).rejects.toThrow(
      'Master-Persona',
    );
  });

  it('meldet fehlenden Browserspeicher ohne stillen Speichererfolg', async () => {
    vi.stubGlobal('indexedDB', null);

    await expect(
      saveAvatarSettings('persona-a', { intensity: 0.5, reducedMotion: true }),
    ).rejects.toThrow('Browserspeicher');
  });

  it('informiert nur die betroffene Persona bei einem Speicherfehler', async () => {
    vi.stubGlobal('indexedDB', null);
    vi.stubGlobal('BroadcastChannel', null);
    vi.stubGlobal('window', {
      addEventListener: vi.fn<() => void>(),
      removeEventListener: vi.fn<() => void>(),
    });

    const first = vi.fn<() => void>();
    const second = vi.fn<() => void>();

    const unsubscribeFirst = subscribeAvatar('persona-a', first);
    const unsubscribeSecond = subscribeAvatar('persona-a', second);

    try {
      await vi.waitFor(() => {
        expect(getAvatarSnapshot('persona-a').ready).toBe(true);
      });

      expect(first).toHaveBeenCalledOnce();
      expect(second).toHaveBeenCalledOnce();
      expect(getAvatarSnapshot('persona-a').error).toContain('Browserspeicher');
      expect(getAvatarSnapshot('persona-a').url).toBe(AVATAR_MODEL_URL);
      expect(getAvatarSnapshot('persona-b')).toBe(DEFAULT_AVATAR_PROFILE);
    } finally {
      unsubscribeFirst();
      unsubscribeSecond();
    }

    expect(getAvatarSnapshot('persona-a')).toBe(DEFAULT_AVATAR_PROFILE);
  });
});
