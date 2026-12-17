import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { RunFeedbackPanel } from '@/modules/master/components/RunFeedbackPanel';

function selectRating(stars: number) {
  const button = screen.getByRole('button', {
    name: `${stars} ${stars === 1 ? 'Stern' : 'Sterne'}`,
  });
  fireEvent.click(button);
  expect(button).toHaveAttribute('aria-pressed', 'true');
}

function createDeferred<T>() {
  let resolveValue: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    resolveValue = resolve;
  });
  return {
    promise,
    resolve: (value: T) => {
      if (!resolveValue) throw new Error('Deferred resolve missing');
      resolveValue(value);
    },
  };
}

describe('RunFeedbackPanel submit behavior', () => {
  it('uses German accessible names and preserves policy values', async () => {
    const onSubmit = vi.fn<() => Promise<{ ok: true }>>(async () => ({ ok: true as const }));
    render(<RunFeedbackPanel runId="run-de" loading={false} onSubmit={onSubmit} />);

    expect(screen.getByRole('heading', { name: 'Auftrag bewerten' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Bewertung in Sternen' })).toBeInTheDocument();
    const submit = screen.getByRole('button', { name: 'Bewertung abgeben' });
    expect(submit).toBeDisabled();
    selectRating(1);
    expect(submit).toBeEnabled();
    const policy = screen.getByRole('combobox', { name: 'Bevorzugte Arbeitsweise' });
    expect(policy).toHaveValue('balanced');
    expect(screen.getByRole('option', { name: /Vorsichtig/ })).toHaveValue('safe');
    expect(screen.getByRole('option', { name: /Ausgewogen/ })).toHaveValue('balanced');
    expect(screen.getByRole('option', { name: /Schnell/ })).toHaveValue('fast');
    fireEvent.change(policy, { target: { value: 'safe' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Kommentar (optional)' }), {
      target: { value: '  Bitte genauer prüfen.  ' },
    });
    fireEvent.click(submit);
    expect(await screen.findByText('Bewertung gespeichert')).toBeInTheDocument();
    expect(onSubmit).toHaveBeenCalledWith({
      runId: 'run-de',
      rating: 1,
      policy: 'safe',
      comment: 'Bitte genauer prüfen.',
    });
  });

  it('shows success only after server-confirmed submit', async () => {
    const onSubmit = vi.fn<() => Promise<{ ok: true }>>(async () => ({ ok: true as const }));
    render(<RunFeedbackPanel runId="run-1" loading={false} onSubmit={onSubmit} />);

    selectRating(5);
    fireEvent.click(screen.getByRole('button', { name: 'Bewertung abgeben' }));

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText('Bewertung gespeichert')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Bewertung gespeichert');
    expect(onSubmit).toHaveBeenCalledWith({
      runId: 'run-1',
      rating: 5,
      policy: 'balanced',
      comment: undefined,
    });
  });

  it('keeps form visible and shows inline error on failed submit', async () => {
    const onSubmit = vi.fn<() => Promise<{ ok: false; error: string }>>(async () => ({
      ok: false as const,
      error: 'Server down',
    }));
    render(<RunFeedbackPanel runId="run-2" loading={false} onSubmit={onSubmit} />);

    selectRating(4);
    fireEvent.click(screen.getByRole('button', { name: 'Bewertung abgeben' }));

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByText('Bewertung gespeichert')).not.toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('Server down');
    expect(screen.getByRole('button', { name: 'Bewertung abgeben' })).toBeEnabled();
  });

  it('prevents duplicate submits while one request is in flight', async () => {
    const deferred = createDeferred<{ ok: true }>();
    const onSubmit = vi.fn<() => Promise<{ ok: true }>>(() => deferred.promise);
    render(<RunFeedbackPanel runId="run-3" loading={false} onSubmit={onSubmit} />);

    selectRating(3);
    const submit = screen.getByRole('button', { name: 'Bewertung abgeben' });
    fireEvent.click(submit);
    fireEvent.click(submit);

    expect(onSubmit).toHaveBeenCalledTimes(1);

    deferred.resolve({ ok: true });
    await waitFor(() => {
      expect(screen.getByText('Bewertung gespeichert')).toBeInTheDocument();
    });
  });
});
