import { act, renderHook, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as context from '@/modules/creator/creatorContext';
import * as storage from '@/modules/creator/creatorStorage';
import { useCreatorDraft } from '@/modules/creator/creatorDraft';

let scope = 'a';
const read = vi.fn<() => Promise<string | undefined>>();
const write = vi.fn<typeof storage.writeCreatorData>();

beforeEach(() => {
  scope = 'a';
  vi.stubGlobal('indexedDB', {});
  vi.spyOn(context, 'useCreatorScope').mockImplementation(() => scope);
  vi.spyOn(storage, 'readCreatorData').mockImplementation(read as typeof storage.readCreatorData);
  vi.spyOn(storage, 'writeCreatorData').mockImplementation(write);
  read.mockReset();
  write.mockReset().mockImplementation(async () => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function warned() {
  return !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
}

function mount() {
  return renderHook(
    ({ busy }) => {
      const [value, edit] = useState('');
      const draft = useCreatorDraft('clip', value, edit, { empty: !value, busy });
      return { ...draft, value, edit };
    },
    { initialProps: { busy: false } },
  );
}

it.each(['scope', 'indexedDB'])('ist ohne %s sofort bereit und schreibt nichts', (missing) => {
  if (missing === 'scope') scope = '';
  else vi.stubGlobal('indexedDB', null);
  const { result } = mount();
  expect(result.current.ready).toBe(true);
  expect(warned()).toBe(false);
  act(() => result.current.edit('neu'));
  expect(warned()).toBe(true);
  expect(result.current.saved).toBe(false);
  expect(read).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

it('wartet auf die komplette Wiederherstellung und löscht erst nach bewusstem Leeren', async () => {
  read.mockResolvedValue('alt');
  let finish!: () => void;
  const delay = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const { result } = renderHook(
    () => {
      const [value, edit] = useState('');
      const draft = useCreatorDraft(
        'clip',
        value,
        async (stored) => {
          edit('teilweise');
          await delay;
          edit(stored);
        },
        { empty: !value },
      );
      return { ...draft, value, edit };
    },
    { reactStrictMode: true },
  );
  await waitFor(() => expect(result.current.value).toBe('teilweise'));
  await act(() => result.current.save());
  expect(result.current.ready).toBe(false);
  await act(async () => finish());
  expect(result.current.value).toBe('alt');
  expect(result.current.saved).toBe(true);
  expect(write).not.toHaveBeenCalled();
  await act(async () => result.current.edit(''));
  expect(write.mock.calls).toEqual([['a', 'clip', undefined]]);
  expect(result.current.saved).toBe(false);
  expect(warned()).toBe(false);
});

it('warnt sofort bis zur letzten Speicherung und unabhängig je Arbeitsbereich', async () => {
  const { result, rerender } = mount();
  const other = mount();
  await waitFor(() => expect(result.current.ready && other.result.current.ready).toBe(true));
  expect(warned()).toBe(false);
  expect(write).not.toHaveBeenCalled();
  let finish!: () => void;
  write.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  act(() => result.current.edit('eins'));
  expect(result.current.saving).toBe(true);
  expect(warned()).toBe(true);
  await act(async () => result.current.edit('zwei'));
  expect(write).toHaveBeenLastCalledWith('a', 'clip', 'zwei');
  await act(async () => finish());
  expect(result.current.saved).toBe(true);
  expect(warned()).toBe(false);
  rerender({ busy: true });
  other.rerender({ busy: true });
  other.unmount();
  expect(warned()).toBe(true);
  rerender({ busy: false });
  expect(warned()).toBe(false);
});

it('ignoriert verspätete Daten nach einem Personawechsel', async () => {
  let finish!: (value: string) => void;
  read
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValue('B');
  const { result, rerender } = mount();
  scope = 'b';
  rerender({ busy: false });
  await waitFor(() => expect(result.current.value).toBe('B'));
  await act(async () => finish('A'));
  expect(result.current.value).toBe('B');
  expect(write).not.toHaveBeenCalled();
  await act(async () => result.current.edit('neu'));
  expect(write).toHaveBeenCalledExactlyOnceWith('b', 'clip', 'neu');
});

it('überschreibt bei einem Lesefehler auch manuell keine Daten', async () => {
  read.mockRejectedValue(Error('read'));
  const { result } = mount();
  await waitFor(() => expect(result.current.error).toBeTruthy());
  expect(result.current.ready).toBe(true);
  expect(warned()).toBe(false);
  act(() => result.current.edit('neu'));
  await act(() => result.current.save());
  expect(warned()).toBe(true);
  expect(write).not.toHaveBeenCalled();
});

it('behält eine ungesicherte Änderung bis zum erfolgreichen Wiederholen', async () => {
  write.mockRejectedValueOnce(new DOMException('full', 'QuotaExceededError'));
  const { result } = mount();
  await waitFor(() => expect(result.current.ready).toBe(true));
  await act(async () => result.current.edit('neu'));
  expect(result.current.error).toContain('Speicherplatz');
  expect(warned()).toBe(true);
  await act(() => result.current.save());
  expect(result.current.saved).toBe(true);
  expect(result.current.error).toBe('');
  expect(warned()).toBe(false);
});
