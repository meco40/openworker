import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ProjectStorageFeedback, useProjectStorage } from '@/modules/creator/ProjectStorage';
import { project, restore } from '@/modules/creator/project';
import { neutral } from '@/modules/master/avatar/corrections';

const source = new File([new Uint8Array([0, 100, 255])], 'test.webm', { type: 'video/webm' });
const make = () => project([source], neutral, 0, 0, -1, ['train']);
const getLink = () =>
  screen.getByRole<HTMLAnchorElement>('link', {
    name: 'Letzten Projektstand erneut herunterladen',
  });

function Harness() {
  const storage = useProjectStorage();
  return (
    <>
      <button type="button" onClick={() => storage.save(make)}>
        Save
      </button>
      <button type="button" onClick={storage.loaded}>
        Load
      </button>
      <ProjectStorageFeedback {...storage} />
    </>
  );
}

function objectURLs() {
  let version = 0;
  const objects = new Map<string, Blob>();
  const revoke = vi.fn<(url: string) => void>((url) => {
    objects.delete(url);
  });
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL(blob: Blob) {
        const href = 'blob:project-' + ++version;
        objects.set(href, blob);
        return href;
      }
      static revokeObjectURL = revoke;
    },
  );
  return { revoke, objects };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('requests a connected download and keeps a retry link to the same restorable bytes until superseded', async () => {
  const { revoke, objects } = objectURLs();
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    expect(this.isConnected).toBe(true);
    expect(this.getAttribute('download')).toBe('Avatar.bcavatar');
  });
  const ui = render(<Harness />);
  const save = screen.getByRole('button', { name: 'Save' });
  fireEvent.click(save);
  expect(click).toHaveBeenCalledOnce();
  expect(screen.getByText('Projekt-Download gestartet')).toBeVisible();
  const first = getLink().getAttribute('href')!;
  const saved = await restore(objects.get(first)!);
  expect(saved.roles).toEqual(['train']);
  expect(new Uint8Array(await saved.files[0].arrayBuffer())).toEqual(
    new Uint8Array(await source.arrayBuffer()),
  );
  expect(revoke).not.toHaveBeenCalled();
  fireEvent.click(save);
  const second = getLink().getAttribute('href')!;
  expect(second).not.toBe(first);
  expect(revoke).toHaveBeenCalledExactlyOnceWith(first);
  fireEvent.click(screen.getByRole('button', { name: 'Load' }));
  expect(revoke).toHaveBeenLastCalledWith(second);
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
  ui.unmount();
  expect(objects.size).toBe(0);
});

it('keeps the explicit retry link when the automatic click is blocked', () => {
  const { objects } = objectURLs();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {
    throw new DOMException('Blocked', 'SecurityError');
  });
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(screen.getByText('Automatischer Download nicht verfügbar.')).toBeVisible();
  const link = screen.getByRole('link', { name: 'Letzten Projektstand erneut herunterladen' });
  expect(objects.has(link.getAttribute('href')!)).toBe(true);
  expect(screen.queryByText('Projektdatei gespeichert')).not.toBeInTheDocument();
});

it('reports a native save only when the file was actually closed, and keeps retries on cancel or write errors', async () => {
  objectURLs();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  let finish!: () => void;
  const write = vi.fn<(blob: Blob) => Promise<void>>(async () => {});
  const close = vi.fn<() => Promise<void>>().mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const abort = vi.fn<() => Promise<void>>(async () => {});
  const writable = { write, close, abort };
  const pick = vi
    .fn<() => Promise<{ createWritable: () => Promise<typeof writable> }>>()
    .mockResolvedValue({ createWritable: async () => writable });
  vi.stubGlobal('showSaveFilePicker', pick);
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  const choose = screen.getByRole('button', { name: 'Speicherort wählen' });
  fireEvent.click(choose);
  expect(pick).toHaveBeenCalledOnce();
  expect(pick).toHaveBeenCalledWith(expect.objectContaining({ suggestedName: 'Avatar.bcavatar' }));
  expect(screen.getByText('Speicherort auswählen …')).toBeVisible();
  expect(screen.queryByText('Projektdatei gespeichert')).not.toBeInTheDocument();
  expect(choose).toBeDisabled();
  await act(async () => finish());
  expect(screen.getByText('Projektdatei gespeichert')).toBeVisible();
  expect(new Uint8Array(await write.mock.calls[0][0].arrayBuffer())).toEqual(
    new Uint8Array(await make().arrayBuffer()),
  );
  pick.mockRejectedValueOnce(new DOMException('Cancelled', 'AbortError'));
  fireEvent.click(choose);
  expect(await screen.findByText('Auswahl abgebrochen.')).toBeVisible();
  expect(screen.getByRole('link')).toBeVisible();
  write.mockRejectedValueOnce(Error('Disk full'));
  fireEvent.click(choose);
  expect(await screen.findByText(/Datei konnte nicht geschrieben werden/)).toBeVisible();
  expect(abort).toHaveBeenCalledOnce();
  expect(screen.getByRole('link')).toBeVisible();
});
