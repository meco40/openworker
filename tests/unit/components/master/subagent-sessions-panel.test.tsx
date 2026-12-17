import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SubagentSessionsPanel } from '@/modules/master/components/SubagentSessionsPanel';
import { activityLabel, RunStatusBadge } from '@/modules/master/components/RunStatusBadge';
import { AutomationPanel } from '@/modules/master/components/AutomationPanel';
import type { MasterSubagentSession } from '@/modules/master/types';

function makeSession(overrides: Partial<MasterSubagentSession> = {}): MasterSubagentSession {
  return {
    id: 'session-1',
    runId: 'run-1',
    userId: 'u1',
    workspaceId: 'main',
    status: 'running',
    title: 'Research task',
    prompt: 'Investigate current API surface',
    assignedTools: ['web_search', 'fetch_url'],
    ownerId: 'worker-1',
    leaseExpiresAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    latestEventAt: new Date().toISOString(),
    resultSummary: 'Collected primary docs',
    lastError: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('Deutsche Statusanzeigen', () => {
  it.each([
    ['pending', 'Ausstehend'],
    ['running', 'Läuft'],
    ['done', 'Erledigt'],
    ['error', 'Fehler'],
    ['blocked', 'Blockiert'],
    ['scheduled', 'Geplant'],
    ['sent', 'Gesendet'],
    ['cancelled', 'Abgebrochen'],
    ['completed', 'Abgeschlossen'],
    ['failed', 'Fehlgeschlagen'],
    ['execute', 'Ausführung'],
    ['verify', 'Prüfung'],
    ['unknown_vendor_phase', 'unknown_vendor_phase'],
  ])('übersetzt %s ausschließlich für die Anzeige', (value, label) => {
    expect(activityLabel(value)).toBe(label);
  });

  it('zeigt alle Auftragszustände auf Deutsch an', () => {
    const states = [
      ['IDLE', 'Bereit'],
      ['ANALYZING', 'Analyse läuft'],
      ['PLANNING', 'Planung läuft'],
      ['DELEGATING', 'Aufgaben werden verteilt'],
      ['EXECUTING', 'In Bearbeitung'],
      ['VERIFYING', 'Wird geprüft'],
      ['REFINING', 'Wird überarbeitet'],
      ['AWAITING_APPROVAL', 'Wartet auf Freigabe'],
      ['COMPLETED', 'Abgeschlossen'],
      ['CANCELLED', 'Abgebrochen'],
      ['FAILED', 'Fehlgeschlagen'],
    ] as const;
    const { rerender } = render(<RunStatusBadge status="IDLE" />);
    for (const [status, label] of states) {
      rerender(<RunStatusBadge status={status} />);
      expect(screen.getByText(label)).toBeInTheDocument();
      expect(screen.queryByText(status)).not.toBeInTheDocument();
    }
  });

  it('zeigt den deutschen Leerzustand der Automationen', () => {
    render(<AutomationPanel reminders={[]} />);
    expect(screen.getByRole('heading', { name: 'Automationen' })).toBeInTheDocument();
    expect(screen.getByText('0 Erinnerungen')).toBeInTheDocument();
    expect(screen.getByText('Keine Erinnerungen geplant.')).toBeInTheDocument();
  });
});

describe('SubagentSessionsPanel', () => {
  it('renders sessions filtered by run id', () => {
    render(
      <SubagentSessionsPanel
        sessions={[makeSession(), makeSession({ id: 'session-2', runId: 'run-2', title: 'Other' })]}
        runId="run-1"
      />,
    );

    expect(screen.getByText('Research task')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Sitzungen der Unteragenten' })).toBeInTheDocument();
    expect(screen.getByText('1 Sitzung')).toBeInTheDocument();
    expect(screen.getByText('Läuft')).toBeInTheDocument();
    expect(screen.queryByText('running')).not.toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Zugewiesene Werkzeuge' })).toHaveTextContent(
      'web_search',
    );
    expect(screen.queryByText('Other')).not.toBeInTheDocument();
    expect(screen.getByText('Collected primary docs')).toBeInTheDocument();
  });

  it('renders empty state when no sessions exist', () => {
    render(<SubagentSessionsPanel sessions={[]} />);
    expect(screen.getByText('Noch keine Sitzungen von Unteragenten erfasst.')).toBeInTheDocument();
    expect(screen.getByText('0 Sitzungen')).toBeInTheDocument();
  });
});
