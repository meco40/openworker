import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ToolPolicyPanel } from '@/modules/master/components/ToolPolicyPanel';
import type { MockProcedure } from '../../../helpers/mockProcedure';

describe('ToolPolicyPanel', () => {
  it('renders current values and saves edited policy', () => {
    const onSave = vi.fn<MockProcedure>();
    render(
      <ToolPolicyPanel
        policy={{
          security: 'allowlist',
          ask: 'on_miss',
          allowlist: ['shell.exec:D:/web/clawtest:*'],
        }}
        loading={false}
        onSave={onSave}
      />,
    );

    const security = screen.getByRole('combobox', { name: 'Sicherheitsmodus' });
    expect(security).toHaveValue('allowlist');
    expect(screen.getByRole('option', { name: 'Alle Werkzeuge sperren' })).toHaveValue('deny');
    expect(screen.getByRole('option', { name: 'Nur freigegebene Werkzeuge zulassen' })).toHaveValue(
      'allowlist',
    );
    expect(screen.getByRole('option', { name: 'Alle Werkzeuge zulassen' })).toHaveValue('full');
    fireEvent.change(security, { target: { value: 'full' } });
    const ask = screen.getByRole('combobox', { name: 'Freigabe anfordern' });
    expect(ask).toHaveValue('on_miss');
    expect(screen.getByRole('option', { name: 'Nie' })).toHaveValue('off');
    expect(
      screen.getByRole('option', { name: 'Wenn keine passende Freigabe vorliegt' }),
    ).toHaveValue('on_miss');
    expect(screen.getByRole('option', { name: 'Immer' })).toHaveValue('always');
    fireEvent.change(ask, { target: { value: 'always' } });
    fireEvent.change(screen.getByLabelText('Dauerhafte Freigaben'), {
      target: { value: 'shell.exec:D:/web/clawtest:*\nnotes:create' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Werkzeugberechtigungen speichern' }));

    expect(onSave).toHaveBeenCalledWith({
      security: 'full',
      ask: 'always',
      allowlist: ['shell.exec:D:/web/clawtest:*', 'notes:create'],
    });
  });
});
