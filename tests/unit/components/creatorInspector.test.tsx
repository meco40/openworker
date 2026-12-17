import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import { historyFor, Inspector } from '@/modules/creator/Inspector';
import { neutral } from '@/modules/master/avatar/corrections';

function Preview() {
  const [history, change] = useState(() =>
    historyFor({ ...neutral, yaw: 2, pitch: 1.5, jaw: 4, chest: -6 }),
  );
  return <Inspector history={history} change={change} notice="" apply={vi.fn<() => void>()} />;
}

it('resets one group atomically and preserves other corrections on undo and redo', () => {
  render(<Preview />);
  const head = screen.getByRole('button', { name: 'Kopf zurücksetzen' });
  fireEvent.click(head);
  expect(head).toBeDisabled();
  expect(screen.getByLabelText('Drehen Wert')).toHaveValue(0);
  expect(screen.getByLabelText('Nicken Wert')).toHaveValue(0);
  expect(screen.getByLabelText('Kiefer Wert')).toHaveValue(4);
  expect(screen.getByLabelText('Brust Wert')).toHaveValue(-6);
  fireEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
  expect(screen.getByLabelText('Drehen Wert')).toHaveValue(2);
  expect(screen.getByLabelText('Nicken Wert')).toHaveValue(1.5);
  fireEvent.click(screen.getByRole('button', { name: 'Wiederholen' }));
  expect(head).toBeDisabled();
});

it('previews typed adjustments, clamps on blur, groups edits, and honours Escape', () => {
  render(<Preview />);
  const field = screen.getByLabelText<HTMLInputElement>('Drehen Wert');
  const slider = screen.getByRole('slider', { name: 'Drehen' });
  const undo = screen.getByRole('button', { name: 'Rückgängig' });
  act(() => field.focus());
  fireEvent.change(field, { target: { value: '' } });
  expect(field).toHaveValue(null);
  fireEvent.change(field, { target: { value: '-1' } });
  fireEvent.change(field, { target: { value: '-10.34' } });
  expect(slider).toHaveValue('-10.3');
  fireEvent.keyDown(field, { key: 'Enter' });
  expect(field).toHaveValue(-10.3);
  fireEvent.click(undo);
  expect(field).toHaveValue(2);
  expect(undo).toBeDisabled();
  act(() => field.focus());
  fireEvent.change(field, { target: { value: '-27' } });
  expect(slider).toHaveValue('-12');
  fireEvent.keyDown(field, { key: 'Escape' });
  expect(field).toHaveValue(2);
  expect(undo).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Wiederholen' })).toBeEnabled();
  act(() => field.focus());
  fireEvent.change(field, { target: { value: '81' } });
  act(() => field.blur());
  expect(field).toHaveValue(12);
});
