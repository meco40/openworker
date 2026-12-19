import { createContext, useCallback, useContext, useState } from 'react';
import { View } from '@/shared/domain/types';

export const CreatorPreview = createContext(false);
export const NavigateView = createContext<((view: View, studio?: 'avatar') => void) | null>(null);

export function useMasterPreview() {
  return useContext(CreatorPreview) && process.env.NEXT_PUBLIC_MASTER_PREVIEW === 'lam';
}

export function useViewNavigation(initialView: View) {
  const creatorPreview = useContext(CreatorPreview);
  const [view, setView] = useState(initialView);
  const currentView = view === View.CREATOR && !creatorPreview ? View.DASHBOARD : view;
  const navigate = useCallback(
    (next: View, studio?: 'avatar') => {
      if (next === View.CREATOR && !creatorPreview) return;
      const url = new URL(window.location.href);
      url.searchParams.delete('avatar');
      url.searchParams.delete('studio');
      if (next === View.MASTER && studio) url.searchParams.set('studio', studio);
      if (next === View.CREATOR || next === View.MASTER) {
        url.searchParams.set('view', next);
      } else url.searchParams.delete('view');
      if (url.href !== window.location.href)
        window.history.replaceState(window.history.state, '', url);
      setView(next);
    },
    [creatorPreview],
  );
  return { currentView, navigate };
}
