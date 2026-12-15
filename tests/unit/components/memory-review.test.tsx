import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryReview } from '@/components/memory/components/MemoryReview';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('scopes goals and asks before archiving matching sources', async () => {
  const requests: { fcName: string; args: Record<string, unknown> }[] = [];
  const item = {
    id: 'memory-demo',
    content: 'Fiktives Ziel',
    kind: 'prospective',
    purpose: 'goal',
    decision: 'ready',
    sync: 'synced',
    revision: 'a'.repeat(64),
    support: 2,
  };
  vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
    requests.push(JSON.parse(String(options.body)));
    return Response.json({
      ok: true,
      result: { data: { summary: { ready: 1 }, items: [item], total: 1 } },
    });
  });
  const changed = vi.fn<() => void>();
  const stored = vi.fn<() => void>();
  const { container } = render(
    <MemoryReview personaId="fixture" onChanged={changed} onStored={stored} />,
  );
  expect(requests).toHaveLength(0);
  fireEvent.click(container.querySelector('summary')!);
  fireEvent.click(await screen.findByText('Archivieren'));
  expect(requests).toHaveLength(1);
  fireEvent.click(screen.getByText(/Archivieren bestätigen.*alle gleichen/));
  await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  expect(requests[1]).toEqual({
    fcName: 'core_memory_policy',
    args: { personaId: 'fixture', action: 'archive', id: item.id, revision: item.revision },
  });
  fireEvent.change(screen.getByLabelText('Neuer Eintrag'), { target: { value: ' Neues Ziel ' } });
  fireEvent.click(screen.getByText('Speichern'));
  await waitFor(() => expect(stored).toHaveBeenCalledTimes(1));
  expect(requests).toContainEqual({
    fcName: 'core_memory_store',
    args: {
      personaId: 'fixture',
      purpose: 'goal',
      type: 'fact',
      content: 'Neues Ziel',
      importance: 4,
    },
  });
  fireEvent.change(screen.getByLabelText('Wissen filtern'), { target: { value: 'personal' } });
  await waitFor(() => expect(requests.at(-1)?.args.filter).toBe('personal'));
});
