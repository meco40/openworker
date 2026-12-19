import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View } from '@/shared/domain/types';
import { CreatorPreview } from '@/modules/app-shell/navigation';
import ConnectionStatus from '@/components/ConnectionStatus';
import type { ConnectionState } from '@/modules/gateway/ws-client';

interface SidebarProps {
  activeView: View;
  onViewChange: (view: View) => void;
  gatewayConnectionState?: ConnectionState;
}

interface SidebarItem {
  id: View;
  label: string;
  de?: string;
  icon: string;
}

export function shellLanguage(view: View): 'de' | 'en' {
  return view === View.CREATOR || view === View.MASTER ? 'de' : 'en';
}

const GERMAN_CONNECTION = {
  connected: { label: 'Verbunden', color: 'bg-emerald-500' },
  connecting: { label: 'Verbinde …', color: 'animate-pulse bg-amber-500' },
  reconnecting: { label: 'Verbinde erneut', color: 'animate-pulse bg-amber-500' },
  disconnected: { label: 'Getrennt', color: 'bg-red-500' },
};

const SIDEBAR_ITEMS: SidebarItem[] = [
  { id: View.DASHBOARD, label: 'Control Plane', de: 'Übersicht', icon: 'M4 6h16M4 12h16M4 18h16' },
  {
    id: View.MODELS,
    label: 'AI Model Hub',
    de: 'KI-Modelle',
    icon: 'M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z',
  },
  {
    id: View.CHANNELS,
    label: 'Messenger Coupling',
    de: 'Kanäle verbinden',
    icon: 'M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1',
  },
  {
    id: View.CHAT,
    label: 'Multi-Channel Inbox',
    de: 'Posteingang',
    icon: 'M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z',
  },
  {
    id: View.SKILLS,
    label: 'Skill Registry',
    de: 'Fähigkeiten',
    icon: 'M19.428 15.428a2 2 0 00-1.022-.547l-2.387-.477a6 6 0 00-3.86.517l-.673.337a4 4 0 01-1.909.408H9a1 1 0 011 1h3c1.33 0 2.427-.858 2.821-2.043l3.137-.891a1 1 0 011.237 1.213l-.367 1.467a2 2 0 01-2.034 1.492H15a2 2 0 00-2 2v1a2 2 0 01-2 2H8a2 2 0 01-2-2v-1a2 2 0 012-2h.586a1 1 0 01.707.293l.354.354A1 1 0 0010.354 13h1.293a1 1 0 00.707-.293l.354-.354a1 1 0 01.707-.293H15a2 2 0 012 2v.586a1 1 0 00.293.707l.354.354a1 1 0 001.414-1.414l-.354-.354a1 1 0 01-.293-.707V15a2 2 0 012-2h.586a1 1 0 00.707-.293l.354-.354a1 1 0 00-1.414-1.414l-.354.354z',
  },
  {
    id: View.PERSONAS,
    label: 'Agent Personas',
    de: 'Agentenprofile',
    icon: 'M15.75 6a3.75 3.75 0 1 1-7.5 0 3.75 3.75 0 0 1 7.5 0ZM4.501 20.118a7.5 7.5 0 0 1 14.998 0A17.933 17.933 0 0 1 12 21.75c-2.676 0-5.216-.584-7.499-1.632Z',
  },
  {
    id: View.MASTER,
    label: 'Master',
    icon: 'M12 3l7 4v6c0 5-3.5 9.7-7 11-3.5-1.3-7-6-7-11V7l7-4zm0 5v5m0 0l3 3m-3-3l-3 3',
  },
  {
    id: View.CREATOR,
    label: 'Creator',
    icon: 'M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10',
  },
  {
    id: View.MEMORY,
    label: 'Memory',
    de: 'Gedächtnis',
    icon: 'M9 7h6m-6 4h6m-8 8h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2Z',
  },
  {
    id: View.KNOWLEDGE,
    label: 'Graph',
    de: 'Wissensgraph',
    icon: 'M7 8h10M7 12h10M7 16h6M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z',
  },
  {
    id: View.TASKS,
    label: 'Task Monitor',
    de: 'Aufgaben',
    icon: 'M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z',
  },
  {
    id: View.CRON,
    label: 'Cron',
    de: 'Zeitpläne',
    icon: 'M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z',
  },
  {
    id: View.NODES,
    label: 'Nodes',
    de: 'Knoten',
    icon: 'M5 12h14M12 5v14M3 7h4v4H3V7zm14 0h4v4h-4V7zM3 13h4v4H3v-4zm14 0h4v4h-4v-4z',
  },
  {
    id: View.LOGS,
    label: 'System Logs',
    de: 'Systemprotokolle',
    icon: 'M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z',
  },
  {
    id: View.STATS,
    label: 'Usage Stats',
    de: 'Nutzung',
    icon: 'M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z',
  },
  {
    id: View.DEBUGGER,
    label: 'Debugger',
    de: 'Fehlersuche',
    icon: 'M10 20l4-16m4 4l4 4-4 4M6 16l-4-4 4-4',
  },
  {
    id: View.SECURITY,
    label: 'Security Panel',
    de: 'Sicherheit',
    icon: 'M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z',
  },
  {
    id: View.CONFIG,
    label: 'Gateway Config',
    de: 'Einstellungen',
    icon: 'M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z',
  },
];

const Sidebar: React.FC<SidebarProps> = ({
  activeView,
  onViewChange,
  gatewayConnectionState = 'disconnected',
}) => {
  const lang = shellLanguage(activeView);
  const creatorPreview = React.useContext(CreatorPreview);
  const german = lang === 'de';
  const [mobileNavigationOpen, setMobileNavigationOpen] = useState(false);
  const mobileTriggerRef = useRef<HTMLButtonElement>(null);
  const mobileCloseRef = useRef<HTMLButtonElement>(null);
  const mobileDrawerRef = useRef<HTMLDialogElement>(null);

  const closeMobileNavigation = useCallback(() => {
    setMobileNavigationOpen(false);
    window.requestAnimationFrame(() => mobileTriggerRef.current?.focus());
  }, []);

  useEffect(() => {
    if (!mobileNavigationOpen) {
      return;
    }

    mobileCloseRef.current?.focus();
    const handleKeyboardNavigation = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        closeMobileNavigation();
        return;
      }
      if (event.key !== 'Tab') {
        return;
      }

      const focusableElements = Array.from(
        mobileDrawerRef.current?.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ) ?? [],
      );
      const firstElement = focusableElements[0];
      const lastElement = focusableElements.at(-1);
      if (!firstElement || !lastElement) {
        return;
      }

      if (event.shiftKey && document.activeElement === firstElement) {
        event.preventDefault();
        lastElement.focus();
      } else if (!event.shiftKey && document.activeElement === lastElement) {
        event.preventDefault();
        firstElement.focus();
      }
    };
    window.addEventListener('keydown', handleKeyboardNavigation);
    return () => window.removeEventListener('keydown', handleKeyboardNavigation);
  }, [closeMobileNavigation, mobileNavigationOpen]);

  const handleViewChange = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      const nextView = event.currentTarget.dataset.view as View | undefined;
      if (nextView) {
        onViewChange(nextView);
        setMobileNavigationOpen(false);
        window.requestAnimationFrame(() => document.getElementById('main')?.focus());
      }
    },
    [onViewChange],
  );

  const status = GERMAN_CONNECTION[gatewayConnectionState];
  const connection = german ? (
    <output
      aria-live="polite"
      className="flex items-center justify-between rounded border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-xs text-zinc-400"
    >
      <span>Gateway</span>
      <span className="flex items-center gap-1.5">
        {status.label}
        <span aria-hidden="true" className={`h-2 w-2 rounded-full ${status.color}`} />
      </span>
    </output>
  ) : (
    <ConnectionStatus state={gatewayConnectionState} />
  );

  const navigation = (testId: string) => (
    <nav
      data-testid={testId}
      aria-label={german ? 'BetaClaw-Bereiche' : 'BetaClaw sections'}
      className="space-y-1"
    >
      {SIDEBAR_ITEMS.map((item) => {
        if (item.id === View.CREATOR && !creatorPreview) return null;
        const label = german && item.de ? item.de : item.label;
        return (
          <button
            type="button"
            key={item.id}
            data-view={item.id}
            aria-label={label}
            aria-current={activeView === item.id ? 'page' : undefined}
            title={label}
            onClick={handleViewChange}
            className={`flex min-h-11 w-full items-center space-x-3 rounded-md px-3 py-2.5 text-sm transition-colors duration-200 focus-visible:ring-2 focus-visible:ring-violet-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0c0c0c] ${
              activeView === item.id
                ? 'bg-zinc-800 text-white shadow-lg'
                : 'text-zinc-400 hover:bg-zinc-800/50 hover:text-white'
            }`}
          >
            <svg
              aria-hidden="true"
              className="h-5 w-5 shrink-0"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={item.icon} />
            </svg>
            <span className="font-medium">{label}</span>
          </button>
        );
      })}
    </nav>
  );

  return (
    <>
      <button
        ref={mobileTriggerRef}
        type="button"
        data-testid="mobile-navigation-trigger"
        lang={lang}
        aria-label={german ? 'Navigation öffnen' : 'Open navigation'}
        aria-controls="mobile-navigation"
        aria-expanded={mobileNavigationOpen}
        onClick={() => setMobileNavigationOpen(true)}
        className="fixed top-2 left-2 z-30 inline-flex min-h-12 min-w-12 items-center justify-center rounded-xl border border-zinc-800 bg-[#0c0c0c] text-zinc-200 shadow-lg transition-colors hover:border-zinc-700 hover:bg-zinc-900 focus-visible:ring-2 focus-visible:ring-violet-500 focus-visible:ring-offset-2 focus-visible:ring-offset-black md:hidden"
      >
        <svg
          aria-hidden="true"
          className="h-5 w-5"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M4 6h16M4 12h16M4 18h16"
          />
        </svg>
      </button>

      <aside
        data-testid="app-sidebar"
        lang={lang}
        aria-label={german ? 'Hauptnavigation' : 'Primary navigation'}
        className="z-20 hidden w-64 flex-col border-r border-zinc-800 bg-[#0c0c0c] md:flex"
      >
        <div className="flex flex-1 flex-col overflow-y-auto p-6">
          <div className="mb-8 flex items-center space-x-2">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded bg-gradient-to-br from-indigo-600 to-violet-700 text-xl font-black text-white">
              C
            </div>
            <span className="text-lg font-bold tracking-tight text-white">BetaClaw</span>
          </div>

          {navigation('app-navigation')}

          <div className="mt-8">
            <h4 className="mb-4 px-3 text-[10px] font-bold tracking-widest text-zinc-400 uppercase">
              {german ? 'Betrieb' : 'Runtime'}
            </h4>
            {connection}
          </div>
        </div>
      </aside>

      {mobileNavigationOpen && (
        <div className="fixed inset-0 z-40 md:hidden" data-testid="mobile-navigation-layer">
          <div
            aria-hidden="true"
            className="absolute inset-0 bg-black/75 backdrop-blur-sm"
            onClick={closeMobileNavigation}
          />
          <dialog
            ref={mobileDrawerRef}
            open
            id="mobile-navigation"
            lang={lang}
            data-testid="mobile-navigation-drawer"
            aria-modal="true"
            aria-labelledby="mobile-navigation-title"
            className="absolute inset-y-0 left-0 flex h-full w-[min(20rem,calc(100vw-3rem))] flex-col border-r border-zinc-800 bg-[#0c0c0c] text-inherit shadow-2xl"
          >
            <div className="flex min-h-16 items-center justify-between border-b border-zinc-800 px-4">
              <div className="flex items-center gap-3">
                <div className="flex h-8 w-8 items-center justify-center rounded bg-gradient-to-br from-indigo-600 to-violet-700 text-xl font-black text-white">
                  C
                </div>
                <span
                  id="mobile-navigation-title"
                  className="text-base font-bold tracking-tight text-white"
                >
                  {german ? 'BetaClaw-Menü' : 'BetaClaw navigation'}
                </span>
              </div>
              <button
                ref={mobileCloseRef}
                type="button"
                aria-label={german ? 'Navigation schließen' : 'Close navigation'}
                onClick={closeMobileNavigation}
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-white focus-visible:ring-2 focus-visible:ring-violet-500"
              >
                <svg
                  aria-hidden="true"
                  className="h-5 w-5"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M6 18 18 6M6 6l12 12"
                  />
                </svg>
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              {navigation('mobile-app-navigation')}
              <div className="mt-6 border-t border-zinc-800 pt-6">{connection}</div>
            </div>
          </dialog>
        </div>
      )}
    </>
  );
};

export default Sidebar;
