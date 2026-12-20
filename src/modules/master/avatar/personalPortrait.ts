import { useEffect, useState } from 'react';
import { readCreatorData, writeCreatorData } from '../../creator/creatorDraft';
import type { Point } from '../training/surface';
import { normalize, type Corrections } from './corrections';

export interface PersonalPortrait {
  file: File;
  sha256: string;
  width: number;
  height: number;
  face: Point[];
}
type ActivePortrait = PersonalPortrait & { profile: Corrections };
const record = 'active-portrait-v1';
const change = 'betaclaw.creator.avatar';
export const modeKey = (scope: string) => change + ':' + encodeURIComponent(scope);

export function validPortrait(value: PersonalPortrait) {
  const { file, face, sha256, width, height } = value;
  if (
    !(file instanceof File) ||
    !/^image\/(webp|jpeg|png)$/.test(file.type) ||
    !file.size ||
    file.size > 20 * 1024 * 1024 ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    Math.min(width, height) < 128 ||
    Math.max(width, height) > 8192 ||
    width * height > 32_000_000 ||
    !Array.isArray(face) ||
    face.length !== 478 ||
    !face.every(
      (p) =>
        p &&
        Number.isFinite(p.x) &&
        Number.isFinite(p.y) &&
        Number.isFinite(p.z) &&
        Math.abs(p.z!) <= 2 &&
        p.x >= 0 &&
        p.x <= 1 &&
        p.y >= 0 &&
        p.y <= 1,
    )
  )
    return false;
  const span = (a: number, b: number) =>
    Math.hypot((face[a].x - face[b].x) * width, (face[a].y - face[b].y) * height);
  return span(33, 263) >= 32 && span(61, 291) >= 12 && span(33, 133) >= 6 && span(362, 263) >= 6;
}

export function preferAvatar(scope: string, mode?: 'portrait' | 'gnm' | 'hybrid') {
  if (!scope) return;
  try {
    if (mode) localStorage.setItem(modeKey(scope), mode);
    else localStorage.removeItem(modeKey(scope));
  } catch {
    // A session can still use the locally saved portrait.
  }
  window.dispatchEvent(new Event(modeKey(scope)));
}

export async function activatePortrait(
  scope: string,
  portrait: PersonalPortrait,
  profile: Corrections,
) {
  if (!scope || !validPortrait(portrait))
    throw Error('Vollständiges Porträt und Master-Persona erforderlich.');
  await writeCreatorData<ActivePortrait>(scope, record, {
    ...portrait,
    profile: normalize(profile),
  });
  preferAvatar(scope, 'portrait');
}

export async function forgetPortrait(scope: string) {
  if (!scope) return;
  await writeCreatorData(scope, record);
  preferAvatar(scope);
}

export function useActivePortrait(scope?: string) {
  const [current, setCurrent] = useState<{
    scope: string;
    portrait?: ActivePortrait;
    mode?: string;
  }>();
  useEffect(() => {
    if (!scope) return;
    let version = 0;
    const key = modeKey(scope);
    const refresh = async (event?: Event) => {
      if (event instanceof StorageEvent && event.key && event.key !== key) return;
      const request = ++version;
      const loaded = await readCreatorData<ActivePortrait>(scope, record).catch(() => null);
      if (version !== request) return;
      let mode: string | undefined;
      try {
        mode = localStorage.getItem(key) ?? undefined;
      } catch {
        /* Optional preference */
      }
      setCurrent({
        scope,
        mode,
        portrait:
          loaded && validPortrait(loaded)
            ? { ...loaded, profile: normalize(loaded.profile) }
            : undefined,
      });
    };
    void refresh();
    window.addEventListener(key, refresh);
    window.addEventListener('storage', refresh);
    return () => {
      version++;
      window.removeEventListener(key, refresh);
      window.removeEventListener('storage', refresh);
    };
  }, [scope]);
  return current?.scope === scope ? current : undefined;
}
