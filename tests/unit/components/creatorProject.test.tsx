import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import Creator from '@/modules/creator/Creator';
import { download, project, restore } from '@/modules/creator/project';
import { scan } from '@/modules/creator/scan';
import { defaultTrainingSettings } from '@/modules/creator/training';
import { neutral } from '@/modules/master/avatar/corrections';

vi.mock('@/modules/creator/project', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/creator/project')>()),
  download: vi.fn<typeof download>(),
}));
vi.mock('@/modules/creator/scan', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/creator/scan')>()),
  scan: vi.fn<typeof scan>(() => new Promise<never>(() => {})),
}));
vi.mock('@/modules/creator/Viewer', () => ({ Viewer: () => null }));
vi.mock('@/modules/creator/Mesh', () => ({ faceObj: vi.fn<() => Blob>() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each([undefined, { regularization: 4, weighting: 'clips' }] as const)(
  'keeps the saved frame and settings (%j) when re-exporting during Creator re-analysis',
  async (settings) => {
    vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL = () => 'blob:local-video';
        static revokeObjectURL = vi.fn<(url: string) => void>();
      },
    );
    const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn<() => void>(),
    });
    try {
      const video = new File(['mock-video'], 'Satz.webm', { type: 'video/webm' });
      const data = project(
        [video],
        { ...neutral, yaw: 3 },
        0,
        54,
        -1,
        ['train'],
        [[8, 63]],
        settings,
      );
      const file = new File([data], 'test.bcavatar');
      render(<Creator />);
      fireEvent.change(screen.getByLabelText('Projektdatei'), { target: { files: [file] } });
      await waitFor(() => expect(scan).toHaveBeenCalledOnce());
      fireEvent.click(screen.getByRole('button', { name: 'Projekt speichern' }));
      expect(download).toHaveBeenCalledOnce();
      const [saved] = vi.mocked(download).mock.calls[0];
      expect(await restore(saved)).toMatchObject({
        frame: 54,
        settings: settings ?? defaultTrainingSettings,
        roles: ['train'],
        segments: [[8, 63]],
        profile: { yaw: 3 },
      });
    } finally {
      if (scroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scroll);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    }
  },
);

it('archives one reference while analysis is pending and guides the user to a separate test clip', async () => {
  vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
  let version = 0;
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = () => 'blob:video-' + ++version;
      static revokeObjectURL = vi.fn<(url: string) => void>();
    },
  );
  const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: () => {},
  });
  try {
    const sample = new File([new Uint8Array([0, 27, 128, 255])], 'Lernen.webm', {
      type: 'video/webm',
    });
    const check = new File([new Uint8Array([5, 6, 8])], 'Prüfen.webm', { type: 'video/webm' });
    render(<Creator />);
    const input = screen.getByLabelText<HTMLInputElement>('Material importieren');
    fireEvent.change(input, { target: { files: [sample] } });
    await waitFor(() => expect(scan).toHaveBeenCalledOnce());
    const fit = screen.getByRole('button', { name: 'Lokal trainieren' });
    expect(fit).toBeDisabled();
    expect(fit).toHaveAccessibleDescription(/Prüfvideo fehlt/);
    const save = screen.getByRole('button', { name: 'Projekt speichern' });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    const [backup] = vi.mocked(download).mock.calls[0];
    const archived = await restore(backup);
    expect(archived.roles).toEqual(['train']);
    expect(new Uint8Array(await archived.files[0].arrayBuffer())).toEqual(
      new Uint8Array(await sample.arrayBuffer()),
    );
    const filePicker = vi.spyOn(input, 'click').mockImplementation(() => {});
    fireEvent.click(screen.getByRole('button', { name: 'Prüfvideo hinzufügen' }));
    expect(filePicker).toHaveBeenCalledOnce();
    fireEvent.change(input, { target: { files: [check] } });
    expect(screen.getByLabelText('Rolle für Prüfen.webm')).toHaveValue('test');
    expect(screen.queryByRole('button', { name: 'Prüfvideo hinzufügen' })).not.toBeInTheDocument();
    expect(fit).toBeDisabled(); // No measurements have yet completed.
    expect(fit).toHaveAccessibleDescription(/Analyse läuft/);
  } finally {
    if (scroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scroll);
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
  }
});
