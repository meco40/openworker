import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import { historyFor, Inspector } from '@/modules/creator/Inspector';
import { limits, move, type Coupling } from '@/modules/creator/correctionTools';
import { neutral, type Corrections } from '@/modules/master/avatar/corrections';

const base = { ...neutral, yaw: 2.3, left: 3, right: -2, jaw: 4, chest: -7.5 };
function Fixture({
  start = base,
  apply = vi.fn<() => void>(),
}: {
  start?: Corrections;
  apply?: () => void;
}) {
  const [history, change] = useState(() => historyFor(start));
  return <Inspector history={history} change={change} notice="" apply={apply} />;
}

const field = (name: string) => screen.getByLabelText<HTMLInputElement>(name + ' Wert');
const slider = (name: string) => screen.getByRole('slider', { name });
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const mode = (value: Coupling) =>
  fireEvent.change(screen.getByRole('combobox', { name: 'Schultern' }), { target: { value } });
function pair(left: number, right: number) {
  expect(field('Schulter links')).toHaveValue(left);
  expect(field('Schulter rechts')).toHaveValue(right);
  expect(field('Brust')).toHaveValue(-7.5);
}

it('links shoulders only while editing and respects joint travel in a single undo step', () => {
  render(<Fixture />);
  mode('parallel');
  pair(3, -2);
  const left = slider('Schulter links');
  expect(left).toHaveAttribute('min', '-27');
  expect(slider('Schulter rechts')).toHaveAttribute('max', '27');
  fireEvent.pointerDown(left);
  fireEvent.change(left, { target: { value: '10.5' } });
  pair(10.5, 5.5);
  fireEvent.change(left, { target: { value: '-27' } });
  fireEvent.pointerUp(left);
  pair(-27, -32);
  click('Rückgängig');
  pair(3, -2);
  expect(screen.getByRole('button', { name: 'Rückgängig' })).toBeDisabled();
  click('Wiederholen');
  pair(-27, -32);
  mode('independent');
  fireEvent.change(left, { target: { value: '4' } });
  pair(4, -32);
});

it('preserves the midpoint in opposite mode; cancels number edits and interrupted drags', () => {
  render(<Fixture />);
  mode('opposite');
  const right = field('Schulter rechts');
  act(() => right.focus());
  fireEvent.change(right, { target: { value: '99' } });
  expect(slider('Schulter links')).toHaveValue('-31');
  expect(right).toHaveAttribute('aria-invalid', 'true');
  fireEvent.keyDown(right, { key: 'Escape' });
  pair(3, -2);
  const left = slider('Schulter links');
  fireEvent.pointerDown(left);
  fireEvent.change(left, { target: { value: '2.7' } });
  pair(2.7, -1.7);
  fireEvent.pointerCancel(left);
  pair(3, -2);
  expect(screen.getByRole('button', { name: 'Rückgängig' })).toBeDisabled();
});

it('can copy either side or swap without writing Master or losing the loaded profile', () => {
  const apply = vi.fn<() => void>();
  render(<Fixture apply={apply} />);
  click('Linke Schulter nach rechts kopieren');
  pair(3, 3);
  expect(screen.getByRole('button', { name: 'Schulterwerte tauschen' })).toBeDisabled();
  click('Rückgängig');
  click('Rechte Schulter nach links kopieren');
  pair(-2, -2);
  click('Rückgängig');
  click('Schulterwerte tauschen');
  pair(-2, 3);
  fireEvent.click(screen.getByText('Seit dem Laden · 2 von 12 geändert'));
  expect(screen.getByText('3 → -2 px')).toBeInTheDocument();
  click('Ausgangswerte wiederherstellen');
  pair(3, -2);
  click('Rückgängig');
  pair(-2, 3);
  expect(apply).not.toHaveBeenCalled();
});

it('changes real increments without rounding an existing value or a precise typed override', () => {
  render(<Fixture />);
  const yaw = slider('Drehen');
  click('Grob');
  expect(yaw).toHaveValue('2.3');
  fireEvent.keyDown(yaw, { key: 'ArrowRight' });
  expect(yaw).toHaveValue('3.3');
  fireEvent.keyDown(yaw, { key: 'ArrowLeft', shiftKey: true });
  expect(yaw).toHaveValue('3.2');
  fireEvent.change(yaw, { target: { value: '-3.7' } });
  expect(yaw).toHaveValue('-4');
  const input = field('Drehen');
  act(() => input.focus());
  fireEvent.change(input, { target: { value: '1.7' } });
  fireEvent.keyDown(input, { key: 'ArrowUp' });
  expect(input).toHaveValue(2.7);
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(yaw).toHaveValue('2.7');
  fireEvent.keyDown(yaw, { key: 'z', ctrlKey: true });
  expect(yaw).toHaveValue('-4');
  fireEvent.keyDown(yaw, { key: 'z', shiftKey: true, metaKey: true });
  expect(yaw).toHaveValue('2.7');
  click('Fein');
  click('Schritttasten');
  click('Drehen um 0,1 ° verringern');
  expect(yaw).toHaveValue('2.6');
  click('Drehen auf null setzen');
  expect(yaw).toHaveValue('0');
  click('Kiefer um 1 % erhöhen');
  expect(field('Kiefer')).toHaveValue(5);
  click('Grob');
  click('Kiefer um 5 % verringern');
  expect(field('Kiefer')).toHaveValue(0);
});

it('treats a native range double-click and its first click as one reversible edit', () => {
  render(<Fixture />);
  mode('parallel');
  const left = slider('Schulter links');
  fireEvent.pointerDown(left);
  fireEvent.mouseDown(left, { detail: 1 });
  fireEvent.change(left, { target: { value: '-10' } });
  fireEvent.pointerUp(left);
  pair(-10, -15);
  fireEvent.pointerDown(left);
  fireEvent.mouseDown(left, { detail: 2 });
  fireEvent.pointerUp(left);
  fireEvent.doubleClick(left);
  pair(0, -5);
  click('Rückgängig');
  pair(3, -2);
  expect(screen.getByRole('button', { name: 'Rückgängig' })).toBeDisabled();
});

it('shows how to unlock an immovable pair at both limits', () => {
  render(<Fixture start={{ ...base, left: 32, right: -32 }} />);
  mode('parallel');
  expect(slider('Schulter links')).toBeDisabled();
  expect(field('Schulter rechts')).toBeDisabled();
  expect(screen.getByText(/Beide am Anschlag/)).toBeInTheDocument();
  mode('independent');
  expect(slider('Schulter links')).toBeEnabled();
  expect(field('Schulter rechts')).toBeEnabled();
});

it.each(['parallel', 'opposite'] as const)(
  'honours both stops and never drifts in %s mode',
  (direction) => {
    for (const left of [-32, -31.9, -1.4, 0, 3.2, 32]) {
      for (const right of [-32, -30.4, 0, 1.8, 32]) {
        const start = { ...base, left, right };
        for (const key of ['left', 'right'] as const) {
          const { min, max } = limits(start, key, direction);
          expect(min).toBeLessThanOrEqual(start[key]);
          expect(max).toBeGreaterThanOrEqual(start[key]);
          for (const target of [-100, 0, 100]) {
            const next = move(start, key, target, direction);
            expect(Math.max(Math.abs(next.left), Math.abs(next.right))).toBeLessThanOrEqual(32);
            const sign = direction === 'parallel' ? -1 : 1;
            expect(next.left + sign * next.right).toBeCloseTo(left + sign * right, 8);
            expect(move(next, key, start[key], direction)).toEqual(start);
          }
        }
      }
    }
  },
);
