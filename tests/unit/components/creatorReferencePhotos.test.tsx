import { webcrypto } from 'node:crypto';
import { fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { ConfirmDialogProvider } from '@/components/shared/ConfirmDialogProvider';
import { afterEach, expect, it, vi } from 'vitest';
import { AvatarTrainingWorkbench } from '@/modules/creator/AvatarTrainingWorkbench';
import * as dataset from '@/modules/creator/avatarDataset';
import { CreatorScope } from '@/modules/creator/creatorContext';
import { readCreatorData, writeCreatorData } from '@/modules/creator/creatorStorage';
import {
  inspectPhotoSource,
  referenceImageHeader,
  referencePhotoBytes,
} from '@/modules/creator/avatarReferenceImage';
import type { Item } from '@/modules/creator/media';

vi.mock('@/modules/creator/creatorStorage', () => ({
  readCreatorData: vi.fn<typeof readCreatorData>(),
  writeCreatorData: vi.fn<typeof writeCreatorData>(),
}));

function png(width: number, height: number, seed = 0, animated = false) {
  const b = new Uint8Array(48);
  b.set([137, 80, 78, 71, 13, 10, 26, 10]);
  b.set([73, 72, 68, 82], 12);
  const fields = new DataView(b.buffer);
  fields.setUint32(8, 13);
  fields.setUint32(16, width);
  fields.setUint32(20, height);
  b.set(new TextEncoder().encode(animated ? 'acTL' : 'IDAT'), 37);
  b[47] = seed;
  return b;
}

function photo(name: string, values = png(400, 300), type = 'image/png') {
  const file = new File([values.slice()], name, { type });
  Object.defineProperty(file, 'arrayBuffer', {
    value: async () => values.slice().buffer,
    configurable: true,
  });
  return file;
}

const openPhotoRail = () =>
  fireEvent.click(screen.getByRole('button', { name: /^Referenzbilder [0-9]+$/ }));
const picker = () => screen.getByLabelText('Referenzbilder der Zielperson auswählen');
const choose = (files: File[]) => {
  openPhotoRail();
  return fireEvent.change(picker(), { target: { files } });
};
function fixture() {
  vi.stubGlobal('crypto', webcrypto);
  const bitmap = vi.fn<(file: File, options: ImageBitmapOptions) => Promise<ImageBitmap>>();
  bitmap.mockImplementation(async (file) => {
    const oriented = file.name.endsWith('drehung.png');
    return {
      width: oriented ? 300 : 400,
      height: oriented ? 400 : 300,
      close: vi.fn<() => void>(),
    };
  });
  vi.stubGlobal('createImageBitmap', bitmap);
  let link = 0;
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = vi.fn<(blob: Blob) => string>(() => 'blob:ref-' + ++link);
      static revokeObjectURL = vi.fn<(url: string) => void>();
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn<() => void>(),
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) =>
    callback(new Blob(['thumb'])),
  );
  return bitmap;
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('rejects spoofed, animated, oversized and excessive decoded rasters before opening an image', async () => {
  fixture();
  const controller = new AbortController();
  expect(referenceImageHeader(png(400, 300).buffer)).toEqual({
    type: 'image/png',
    width: 400,
    height: 300,
  });
  expect(() => referenceImageHeader(png(8192, 8192).buffer)).toThrow('32 Megapixel');
  expect(() => referenceImageHeader(png(10, 400).buffer)).toThrow('mindestens 128 px');
  expect(() => referenceImageHeader(png(400, 300, 0, true).buffer)).toThrow('Animierte Bilder');
  await expect(
    inspectPhotoSource(photo('kein.png', new Uint8Array([0, 1, 2])), controller.signal),
  ).rejects.toThrow('Kein lesbares');
  await expect(
    inspectPhotoSource(photo('spoof.jpg', png(400, 300), 'image/jpeg'), controller.signal),
  ).rejects.toThrow('passt nicht');
  const big = photo('gross.png');
  Object.defineProperty(big, 'size', { value: referencePhotoBytes + 1 });
  await expect(inspectPhotoSource(big, controller.signal)).rejects.toThrow('größer als 20 MiB');
  expect(createImageBitmap).not.toHaveBeenCalled();
});

it('uses exact bytes for duplicate rejection and displays oriented dimensions on candidate tiles', async () => {
  const bitmap = fixture();
  render(
    <ConfirmDialogProvider>
      <AvatarTrainingWorkbench active available={[]} />
    </ConfirmDialogProvider>,
  );
  const unrotated = photo('eins.png');
  const same = photo('anderer-name.png');
  const rotated = photo('drehung.png', png(400, 300, 1));
  const corrupt = photo('defekt.png', new Uint8Array([1, 2, 3]));
  choose([unrotated, same, rotated, corrupt]);
  await screen.findByText(
    '2 Referenzkandidaten hinzugefügt. 1 exakte Dublette übersprungen. 1 Datei abgelehnt.',
  );
  const bank = screen.getByRole('region', { name: 'Referenzbilder der Zielperson' });
  expect(within(bank).getByText(/2 \/ 8 eindeutige Referenzkandidaten/)).toBeInTheDocument();
  expect(within(bank).queryByText(same.name)).toBeNull();
  expect(within(bank).getByText('300 × 400 px · Hochformat')).toBeInTheDocument();
  expect(within(bank).getByText('400 × 300 px · Querformat')).toBeInTheDocument();
  expect(bitmap).toHaveBeenCalledTimes(2);
  expect(bitmap).toHaveBeenCalledWith(rotated, { imageOrientation: 'from-image' });
  fireEvent.click(within(bank).getByText('1 abgelehnt', { exact: true }));
  expect(within(bank).getByText(/defekt.png: Kein lesbares/)).toBeInTheDocument();
  const button = within(bank).getByRole('button', {
    name: 'Foto aus Kandidaten entfernen: ' + rotated.name,
  });
  fireEvent.click(button);
  fireEvent.click(screen.getByRole('button', { name: 'Abbrechen' }));
  expect(button).toBeVisible();
  fireEvent.click(button);
  fireEvent.click(screen.getByRole('button', { name: 'Entfernen' }));
  await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:ref-2'));
  expect(within(bank).getByText(/1 \/ 8 eindeutige Referenzkandidaten/)).toBeInTheDocument();
});

it('keeps the selected portrait separate until explicitly adopted', async () => {
  fixture();
  const chosen = photo('werkstatt.png');
  const builtIn = photo('Porträt.png', png(400, 300, 8));
  const avail = [
    { file: chosen, url: 'blob:existing', frame: 0 },
    { file: builtIn, url: 'blob:base', frame: 0, base: true },
  ] satisfies Item[];
  const { rerender } = render(<AvatarTrainingWorkbench active available={avail} />);
  expect(screen.queryByText(chosen.name)).not.toBeInTheDocument();
  openPhotoRail();
  const bank = within(screen.getByRole('region', { name: 'Referenzbilder der Zielperson' }));
  const adopt = screen.getByRole('button', { name: 'Bilder aus Profilwerkstatt übernehmen' });
  fireEvent.click(adopt);
  rerender(<AvatarTrainingWorkbench active={false} available={avail} />);
  expect(await bank.findByText(chosen.name)).not.toBeVisible();
  rerender(<AvatarTrainingWorkbench active available={avail} />);
  await bank.findByText(chosen.name);
  expect(screen.queryByText(builtIn.name)).toBeNull();
  await waitFor(() =>
    expect(
      bank.queryByRole('button', { name: 'Bilder aus Profilwerkstatt übernehmen' }),
    ).toBeNull(),
  );
  expect(screen.queryByLabelText('Avatar-Rolle für ' + chosen.name)).toBeNull();
  expect(
    within(screen.getByRole('region', { name: 'Referenzbilder der Zielperson' })).getByText(
      chosen.name,
    ),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole('tab', { name: 'Export' }));
  expect(screen.getByRole('button', { name: 'Zielaufnahmen exportieren' })).toBeDisabled();
});

it('retains both kinds of feedback for mixed drops and accepts photos alongside invalid files', async () => {
  fixture();
  render(<AvatarTrainingWorkbench active available={[]} />);
  const area = screen.getByRole('region', { name: 'Avatar-Training' });
  const drop = (...files: File[]) =>
    fireEvent.drop(area, {
      dataTransfer: { files },
    });
  const invalid = new File(['invalid'], 'unsupported.txt');
  drop(photo('a.png'), photo('b.png', png(400, 300, 1)), invalid);
  expect(await screen.findByText('2 Referenzkandidaten hinzugefügt.')).toBeVisible();
  expect(await screen.findByText(/Dateien übersprungen: 1/)).toBeVisible();
  drop(
    new File(['video'], 'clip.mov', { type: 'video/quicktime' }),
    photo('c.png', png(400, 300, 2)),
    photo('bad.png', new Uint8Array([0])),
  );
  expect(
    await screen.findByText(/1 Referenzkandidat hinzugefügt.*1 Datei abgelehnt/),
  ).toBeVisible();
  expect(await screen.findByText(/Wähle eine Rolle/)).toBeVisible();
  expect(screen.getByText(/bad.png: Kein lesbares/)).toBeVisible();
});

it('restores a package from files and exports the selected portrait first by digest', async () => {
  fixture();
  vi.stubGlobal('indexedDB', {});
  const portrait = photo('portrait.png');
  const available = [{ file: portrait, base: true, frame: 0, url: 'blob:portrait' }];
  const avatarEvidence: dataset.AvatarEvidence = {
    width: 400,
    height: 300,
    durationUs: 1e6,
    timing: 'seek-request',
    samples: [
      {
        index: 0,
        seekUs: 0,
        ptsUs: null,
        state: 'observed',
        eyes: [
          [0.4, 0.5],
          [0.6, 0.5],
        ],
        box: [0.1, 0.1, 0.9, 0.9],
      },
    ],
  };
  const blob = await dataset.createAvatarDataset(
    [
      {
        file: new File(['train'], 'train.mp4', { type: 'video/mp4' }),
        role: 'target',
        relationship: 'target',
        avatarEvidence,
        annotations: [{ category: 'eyes', cue: 'blink', startUs: 0, endUs: 100000 }],
        exclusions: [{ startUs: 100000, endUs: 200000 }],
      },
      {
        file: new File(['test'], 'test.mp4', { type: 'video/mp4' }),
        role: 'target-eval',
        relationship: 'target',
        avatarEvidence,
      },
    ],
    {
      kind: 'appearance',
      rights: true,
      separateRecordings: true,
      sameTarget: true,
      photos: [
        { file: photo('side.png', png(400, 300, 1)), role: 'train' },
        { file: photo('renamed.png'), role: 'train' },
      ],
    },
  );
  const view = (
    <CreatorScope.Provider value="test">
      <AvatarTrainingWorkbench active available={available} />
    </CreatorScope.Provider>
  );
  const { unmount } = render(view);
  fireEvent.change(
    await screen.findByLabelText('Trainingspaket und optionalen Prüfbericht öffnen'),
    { target: { files: [new File([blob], 'test.bcdataset')] } },
  );
  await screen.findByText(/Paket geprüft/);
  openPhotoRail();
  fireEvent.click(screen.getByRole('button', { name: 'Foto ansehen: photo-02.png' }));
  await waitFor(() => expect(screen.getByText('Entwurf lokal gesichert')).toBeVisible());
  const saved = vi.mocked(writeCreatorData).mock.calls.at(-1)?.[2];
  expect(saved).toMatchObject({
    photos: [
      { file: expect.any(File), role: 'train' },
      { file: expect.any(File), role: 'train' },
    ],
    clips: [
      { annotations: [{ cue: 'blink' }], exclusions: [{ startUs: 100000, endUs: 200000 }] },
      { role: 'target-eval' },
    ],
  });
  expect(JSON.stringify(saved)).not.toContain('blob:');
  unmount();
  vi.mocked(readCreatorData).mockResolvedValueOnce(saved);
  render(view);
  expect(await screen.findByRole('button', { name: 'Foto ansehen: photo-02.png' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  expect(screen.getByLabelText('Für das Aussehen trainieren')).toBeChecked();
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: 'Porträt übernehmen' })).toBeNull(),
  );
  const save = vi.spyOn(dataset, 'saveAvatarDataset').mockImplementation(async () => void 0);
  fireEvent.click(screen.getByRole('tab', { name: 'Export' }));
  for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
  fireEvent.click(screen.getByRole('button', { name: 'Zielaufnahmen exportieren' }));
  await screen.findByText('Paket gespeichert.');
  expect(save.mock.calls[0][2].photos?.map((p) => p.file.name)).toEqual([
    'photo-02.png',
    'photo-01.png',
  ]);
});

it('stops at eight unique candidates instead of decoding unbounded photo selections', async () => {
  const bitmap = fixture();
  render(<AvatarTrainingWorkbench active available={[]} />);
  choose(Array.from({ length: 10 }, (_, i) => photo('ref-' + i + '.png', png(400, 300, i))));
  await screen.findByText(/Liste voll: 2 weitere Dateien übersprungen/);
  expect(bitmap).toHaveBeenCalledTimes(8);
  expect(screen.getByText(/8 \/ 8 eindeutige Referenzkandidaten/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Referenzbilder wählen' })).toBeDisabled();
});
