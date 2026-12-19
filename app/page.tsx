'use client';

import { useEffect, useState } from 'react';
import AppShell from '@/modules/app-shell/AppShell';
import { loadConfigFromApi } from '@/components/config/apiClient';
import { CreatorPreview } from '@/modules/app-shell/navigation';
import { getGatewayClient } from '@/modules/gateway/ws-client';
import { resolveInitialNavigation } from '@/shared/config/uiRuntimeConfig';

export default function HomePage() {
  const [navigation, setNavigation] = useState<ReturnType<typeof resolveInitialNavigation>>();

  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get('view');
    let generation = 0;
    let needsRecheck = false;
    let expiry: number | undefined;

    function applyConfig(payload: unknown) {
      window.clearTimeout(expiry);
      expiry = undefined;
      const next = resolveInitialNavigation(requested, payload);
      setNavigation((previous) =>
        previous ? { ...previous, creatorPreview: next.creatorPreview } : next,
      );
    }

    async function refresh() {
      const current = generation;
      const result = await loadConfigFromApi().catch(() => null);
      if (current === generation) applyConfig(result?.response.ok ? result.payload : null);
    }

    void refresh();
    const unsubscribe =
      process.env.NODE_ENV === 'development' &&
      getGatewayClient().onStateChange((state) => {
        if (state === 'reconnecting' || state === 'disconnected') {
          generation++;
          needsRecheck = true;
          if (state === 'disconnected') applyConfig(null);
          // Keep the mounted Creator only briefly while the gateway revalidates access.
          else expiry ??= window.setTimeout(() => applyConfig(null), 5000);
        } else if (state === 'connected' && needsRecheck) {
          needsRecheck = false;
          void refresh();
        }
      });
    return () => {
      generation++;
      window.clearTimeout(expiry);
      if (unsubscribe) unsubscribe();
    };
  }, []);

  if (!navigation) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#0a0a0a] text-zinc-400">
        <div className="text-sm">Lade Konfiguration...</div>
      </div>
    );
  }

  return (
    <CreatorPreview.Provider value={navigation.creatorPreview}>
      <AppShell initialView={navigation.initialView} />
    </CreatorPreview.Provider>
  );
}
