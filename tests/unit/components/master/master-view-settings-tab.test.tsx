import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import MasterView from '@/modules/master/components/MasterView';
import type { MockProcedure } from '../../../helpers/mockProcedure';

const mockView = {
  masterMode: 'system' as 'system' | 'legacy',
  masterPersona: {
    id: 'master-1',
    name: 'Master',
    slug: 'master',
    emoji: '🧭',
    systemPersonaKey: 'master',
  },
  masterSettings: {
    persona: {
      id: 'master-1',
      name: 'Master',
      slug: 'master',
      emoji: '🧭',
      systemPersonaKey: 'master',
    },
    runtimeSettings: {
      preferredModelId: 'gpt-4o-mini',
      modelHubProfileId: 'ops-team',
      isAutonomous: true,
      maxToolCalls: 120,
    },
    allowedToolFunctionNames: ['shell_execute', 'web_search'],
    toolPolicy: {
      security: 'allowlist' as const,
      ask: 'on_miss' as const,
      allowlist: [],
    },
    instructionFiles: {
      'SOUL.md': 'Master soul',
      'AGENTS.md': 'Master agents',
      'USER.md': 'Master user',
    },
  },
  availablePersonas: [
    {
      id: 'master-1',
      name: 'Master',
      slug: 'master',
      emoji: '🧭',
      systemPersonaKey: 'master',
    },
  ],
  workspaces: [{ id: 'main', name: 'Main', slug: 'main' }],
  runs: [],
  approvalRequests: [],
  subagentSessions: [],
  reminders: [],
  paginatedRuns: [],
  runsPage: 0,
  totalRunPages: 1,
  selectedRun: null,
  selectedRunDetail: null,
  metrics: null,
  exportBundle: null,
  eventsConnected: false,
  loading: false,
  loadingAction: null,
  statusMessage: null,
  hasActiveRuns: false,
  hasPendingApprovals: false,
  selectedPersonaId: 'master-1',
  workspaceId: 'main',
  runTitle: 'New Master Contract',
  runContract: '',
  selectedRunId: null,
  setSelectedPersonaId: vi.fn<MockProcedure>(),
  setWorkspaceId: vi.fn<MockProcedure>(),
  setRunTitle: vi.fn<MockProcedure>(),
  setRunContract: vi.fn<MockProcedure>(),
  setSelectedRunId: vi.fn<MockProcedure>(),
  setRunsPage: vi.fn<MockProcedure>(),
  dismissStatus: vi.fn<MockProcedure>(),
  createRun: vi.fn<() => Promise<boolean>>(async () => true),
  startRun: vi.fn<() => Promise<void>>(async () => {}),
  exportRun: vi.fn<() => Promise<void>>(async () => {}),
  cancelRun: vi.fn<() => Promise<void>>(async () => {}),
  submitDecision: vi.fn<() => Promise<void>>(async () => {}),
  decideApproval: vi.fn<() => Promise<void>>(async () => {}),
  submitFeedback: vi.fn<() => Promise<{ ok: true }>>(async () => ({ ok: true as const })),
  saveSettings: vi.fn<() => Promise<void>>(async () => {}),
  dismissExportBundle: vi.fn<MockProcedure>(),
  refreshAll: vi.fn<() => Promise<void>>(async () => {}),
};

vi.mock('@/modules/master/hooks/useMasterView', () => ({
  useMasterView: () => mockView,
}));

vi.mock('@/modules/master/api', () => ({
  fetchMasterModelEntries: async () => [],
}));

vi.mock('@/modules/master/components/MasterConversation', () => ({
  MasterConversation: ({ active, onTask }: { active: boolean; onTask: (text: string) => void }) => (
    <button hidden={!active} onClick={() => onTask('Eine Aufgabe')}>
      Entwurf übernehmen
    </button>
  ),
}));

describe('MasterView', () => {
  it('starts in the chat and keeps the fixed persona settings available', async () => {
    render(<MasterView />);
    expect(screen.getByRole('button', { name: 'Gespräch' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(screen.queryByText(/open dashboard/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Einstellungen' }));
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: /Modell für Planung/ })).toBeEnabled(),
    );
    expect(screen.getByDisplayValue('Master soul')).toBeInTheDocument();
  });

  it('opens a reviewable task without starting a run', () => {
    render(<MasterView />);
    fireEvent.click(screen.getByRole('button', { name: 'Entwurf übernehmen' }));
    expect(mockView.setRunContract).toHaveBeenCalledWith('Eine Aufgabe');
    expect(mockView.createRun).not.toHaveBeenCalled();
    expect(screen.getByText('Neue Aufgabe')).toBeInTheDocument();
  });

  it('only offers tasks and operations without a system persona', () => {
    mockView.masterMode = 'legacy';
    try {
      render(<MasterView />);
      expect(screen.queryByRole('button', { name: 'Einstellungen' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Gespräch' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Aufgaben' })).toHaveAttribute(
        'aria-current',
        'page',
      );
    } finally {
      mockView.masterMode = 'system';
    }
  });
});
