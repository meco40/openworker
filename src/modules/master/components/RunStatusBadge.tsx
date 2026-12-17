import React from 'react';
import type { MasterRunStatus } from '@/modules/master/types';

interface StatusConfig {
  label: string;
  className: string;
  pulse: boolean;
}

const STATUS_CONFIG: Record<MasterRunStatus, StatusConfig> = {
  IDLE: { label: 'Bereit', className: 'bg-zinc-800 text-zinc-400 border-zinc-700', pulse: false },
  ANALYZING: {
    label: 'Analyse läuft',
    className: 'bg-sky-500/15 text-sky-200 border-sky-500/30',
    pulse: true,
  },
  PLANNING: {
    label: 'Planung läuft',
    className: 'bg-violet-500/15 text-violet-200 border-violet-500/30',
    pulse: true,
  },
  DELEGATING: {
    label: 'Aufgaben werden verteilt',
    className: 'bg-cyan-500/15 text-cyan-200 border-cyan-500/30',
    pulse: true,
  },
  EXECUTING: {
    label: 'In Bearbeitung',
    className: 'bg-emerald-500/15 text-emerald-200 border-emerald-500/30',
    pulse: true,
  },
  VERIFYING: {
    label: 'Wird geprüft',
    className: 'bg-teal-500/15 text-teal-200 border-teal-500/30',
    pulse: true,
  },
  REFINING: {
    label: 'Wird überarbeitet',
    className: 'bg-blue-500/15 text-blue-200 border-blue-500/30',
    pulse: true,
  },
  AWAITING_APPROVAL: {
    label: 'Wartet auf Freigabe',
    className: 'bg-amber-500/15 text-amber-200 border-amber-500/30',
    pulse: true,
  },
  COMPLETED: {
    label: 'Abgeschlossen',
    className: 'bg-indigo-500/15 text-indigo-200 border-indigo-500/30',
    pulse: false,
  },
  CANCELLED: {
    label: 'Abgebrochen',
    className: 'bg-zinc-500/15 text-zinc-300 border-zinc-500/30',
    pulse: false,
  },
  FAILED: {
    label: 'Fehlgeschlagen',
    className: 'bg-rose-500/15 text-rose-200 border-rose-500/30',
    pulse: false,
  },
};

const ACTIVITY_LABELS = new Map<string, string>([
  ['pending', 'Ausstehend'],
  ['queued', 'In der Warteschlange'],
  ['scheduled', 'Geplant'],
  ['active', 'Aktiv'],
  ['inactive', 'Inaktiv'],
  ['enabled', 'Aktiviert'],
  ['disabled', 'Deaktiviert'],
  ['running', 'Läuft'],
  ['waiting', 'Wartet'],
  ['paused', 'Pausiert'],
  ['blocked', 'Blockiert'],
  ['done', 'Erledigt'],
  ['succeeded', 'Erfolgreich'],
  ['success', 'Erfolgreich'],
  ['error', 'Fehler'],
  ['expired', 'Abgelaufen'],
  ['triggered', 'Ausgelöst'],
  ['fired', 'Ausgelöst'],
  ['sent', 'Gesendet'],
  ['delivered', 'Zugestellt'],
  ['dismissed', 'Verworfen'],
  ['snoozed', 'Verschoben'],
  ['canceled', 'Abgebrochen'],
  ['created', 'Erstellt'],
  ['assigned', 'Zugewiesen'],
  ['leased', 'Übernommen'],
  ['recovering', 'Wird wiederhergestellt'],
  ['recovered', 'Wiederhergestellt'],
  ['retrying', 'Erneuter Versuch'],
  ['stale', 'Nicht mehr aktuell'],
  ['timed_out', 'Zeitüberschreitung'],
  ['aborted', 'Abgebrochen'],
  ['analyze', 'Analyse'],
  ['analysis', 'Analyse'],
  ['plan', 'Planung'],
  ['delegate', 'Aufgabenverteilung'],
  ['delegation', 'Aufgabenverteilung'],
  ['execute', 'Ausführung'],
  ['execution', 'Ausführung'],
  ['verify', 'Prüfung'],
  ['verification', 'Prüfung'],
  ['refine', 'Überarbeitung'],
  ['refinement', 'Überarbeitung'],
  ['approval', 'Freigabe'],
  ['finalize', 'Abschluss'],
  ['finalization', 'Abschluss'],
]);

export function activityLabel(value: string): string {
  const key = value.toUpperCase();
  if (Object.hasOwn(STATUS_CONFIG, key)) {
    return STATUS_CONFIG[key as MasterRunStatus].label;
  }
  return ACTIVITY_LABELS.get(value.toLowerCase()) ?? value;
}

interface RunStatusBadgeProps {
  status: MasterRunStatus;
  size?: 'sm' | 'xs';
}

export const RunStatusBadge: React.FC<RunStatusBadgeProps> = ({ status, size = 'xs' }) => {
  const cfg = STATUS_CONFIG[status] ?? { ...STATUS_CONFIG.IDLE, label: 'Unbekannt' };
  const textClass = size === 'sm' ? 'text-[11px]' : 'text-[9px]';

  return (
    <span
      className={`inline-flex max-w-full items-center gap-1.5 rounded-full border px-2 py-0.5 font-mono font-semibold tracking-wide uppercase ${textClass} ${cfg.className}`}
    >
      {cfg.pulse && (
        <span
          className="h-1.5 w-1.5 animate-pulse rounded-full bg-current opacity-80"
          aria-hidden="true"
        />
      )}
      {cfg.label}
    </span>
  );
};
