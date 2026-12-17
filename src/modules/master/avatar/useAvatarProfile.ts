'use client';

import { useCallback, useMemo, useSyncExternalStore } from 'react';
import {
  DEFAULT_AVATAR_PROFILE,
  getAvatarSnapshot,
  subscribeAvatar,
  type AvatarProfile,
} from './avatarProfile';

function serverSnapshot() {
  return DEFAULT_AVATAR_PROFILE;
}

export function useAvatarSnapshot(personaId?: string) {
  const subscribe = useCallback(
    (listener: () => void) => subscribeAvatar(personaId, listener),
    [personaId],
  );

  const snapshot = useCallback(() => getAvatarSnapshot(personaId), [personaId]);

  return useSyncExternalStore(subscribe, snapshot, serverSnapshot);
}

export function useAvatarProfile(personaId?: string): AvatarProfile {
  const { url, intensity, reducedMotion } = useAvatarSnapshot(personaId);

  return useMemo(() => ({ url, intensity, reducedMotion }), [url, intensity, reducedMotion]);
}
