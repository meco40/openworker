import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApprovalQueuePanel } from '@/modules/master/components/ApprovalQueuePanel';
import type { MasterApprovalRequest } from '@/modules/master/types';
import type { MockProcedure } from '../../../helpers/mockProcedure';

function makeApproval(overrides: Partial<MasterApprovalRequest> = {}): MasterApprovalRequest {
  return {
    id: 'approval-1',
    runId: 'run-1',
    stepId: 'step-1',
    userId: 'u1',
    workspaceId: 'main',
    toolName: 'shell_execute',
    actionType: 'shell.exec',
    summary: 'Shell command requires approval',
    prompt: 'Run npm test',
    host: 'gateway',
    cwd: 'D:/web/clawtest',
    resolvedPath: null,
    fingerprint: 'shell.exec:run:npm-test',
    riskLevel: 'medium',
    status: 'pending',
    expiresAt: new Date().toISOString(),
    decision: null,
    decisionReason: null,
    decidedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('ApprovalQueuePanel', () => {
  it('renders pending approvals and applies decisions', () => {
    const onDecide = vi.fn<MockProcedure>();
    render(<ApprovalQueuePanel approvals={[makeApproval()]} loading={false} onDecide={onDecide} />);

    expect(screen.getByText('Shell command requires approval')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Offene Freigaben' })).toBeInTheDocument();
    expect(screen.getByText('1 offen')).toBeInTheDocument();
    expect(screen.getByText(/Mittleres Risiko/)).toBeInTheDocument();
    expect(screen.getByText(/shell\.exec/)).toBeInTheDocument();
    expect(screen.getByText(/shell_execute/)).toBeInTheDocument();
    expect(
      screen.getByRole('group', { name: 'Freigabe für Shell command requires approval' }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Einmal erlauben' }));
    expect(onDecide).toHaveBeenNthCalledWith(1, 'approval-1', 'approve_once');
    fireEvent.click(screen.getByRole('button', { name: 'Immer erlauben' }));
    expect(onDecide).toHaveBeenNthCalledWith(2, 'approval-1', 'approve_always');
    fireEvent.click(screen.getByRole('button', { name: 'Ablehnen' }));
    expect(onDecide).toHaveBeenNthCalledWith(3, 'approval-1', 'deny');
  });

  it('disables every decision while loading', () => {
    const onDecide = vi.fn<MockProcedure>();
    render(<ApprovalQueuePanel approvals={[makeApproval()]} loading onDecide={onDecide} />);

    for (const name of ['Einmal erlauben', 'Immer erlauben', 'Ablehnen']) {
      const button = screen.getByRole('button', { name });
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(onDecide).not.toHaveBeenCalled();
  });

  it('renders empty state when no approvals are pending', () => {
    render(
      <ApprovalQueuePanel
        approvals={[makeApproval({ status: 'approved', decision: 'approve_once' })]}
        loading={false}
        onDecide={() => {}}
      />,
    );

    expect(screen.getByText('Keine offenen Freigaben.')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
