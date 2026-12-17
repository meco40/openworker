import { createHash, webcrypto } from 'node:crypto';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/shared/ConfirmDialogProvider';
import { CreatorPortrait, CreatorScope } from '@/modules/creator/creatorContext';
import { MouthStudio, readMouth, useMouthStudio } from '@/modules/creator/MouthStudio';
import * as mouth from '@/modules/master/avatar/mouthModel';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
function file(text: string, name: string) {
  return Object.assign(new File([text], name), {
    text: async () => text,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer,
  });
}
const portrait = {
  file: file('foto', 'neu.jpg'),
  sha256: hash('foto'),
  width: 512,
  height: 512,
  face: [],
};
const model = JSON.stringify({
  format: 'betaclaw.creator.mouth',
  version: 1,
  width: 96,
  height: 64,
  reference: portrait.sha256,
  frames: 2,
  photos: 1,
  subject: 'test',
  anchors: [[0, 0, 0, 0, 1]],
  scale: [0.1, 0.1, 0.1, 0.1, 0.1],
  rgb: 'AAAA'.repeat(96 * 64),
});

function Studio() {
  const studio = useMouthStudio();
  return <MouthStudio studio={studio} />;
}
function view(scope: string, photo?: typeof portrait) {
  return (
    <ConfirmDialogProvider>
      <CreatorScope.Provider value={scope}>
        <CreatorPortrait.Provider value={photo}>
          <Studio />
        </CreatorPortrait.Provider>
      </CreatorScope.Provider>
    </ConfirmDialogProvider>
  );
}
const picker = () => screen.getByLabelText('Mundmodell importieren');
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
async function importModel() {
  fireEvent.change(picker(), { target: { files: [file(model, 'test.bcmouth')] } });
  await screen.findByText('Entwurf · nur in der Vorschau');
}

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  vi.spyOn(mouth, 'watchMouth').mockReturnValue(() => {});
  vi.spyOn(mouth, 'saveMouth').mockImplementation(async () => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('prüft Modell und erstes Lernfoto anhand der Bytes ohne Abruf eines Beispielbilds', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  const input = file(model, 'test.bcmouth');
  await expect(readMouth(input)).rejects.toThrow('Porträt');
  await expect(readMouth(input, hash('anderer Lauf'), portrait.file)).rejects.toThrow(
    'Prüfbericht',
  );
  await expect(readMouth(input, undefined, file('anders', 'neu.jpg'))).rejects.toThrow(
    'passt nicht',
  );
  const setup = await readMouth(input, hash(model), file('foto', 'kopie.jpg'));
  expect(setup.model.reference).toBe(portrait.sha256);
  expect(fetch).not.toHaveBeenCalled();
});

it('sperrt den Import ohne Porträt und aktiviert nur den angepassten Entwurf', async () => {
  const { rerender } = render(view('anna'));
  expect(screen.getByText('Wähle zuerst ein Porträt aus.')).toBeVisible();
  expect(picker()).toBeDisabled();
  expect(mouth.watchMouth).not.toHaveBeenCalled();
  rerender(view('anna', portrait));
  expect(mouth.watchMouth).toHaveBeenCalledWith(expect.any(Function), 'anna', portrait.sha256);
  fireEvent.click(screen.getByText('Mundmodell'));
  await importModel();
  expect(screen.getByLabelText('Testpose')).toHaveValue('4');
  fireEvent.change(screen.getByRole('slider', { name: 'Anteil' }), { target: { value: '70' } });
  click('Standard');
  expect(screen.getByRole('button', { name: 'Mund in Master aktivieren' })).toBeDisabled();
  expect(mouth.saveMouth).not.toHaveBeenCalled();
  click('Trainiert');
  click('Mund in Master aktivieren');
  await screen.findByText('Für dieses Porträt aktiviert.');
  expect(mouth.saveMouth).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ tuning: { ...mouth.defaultTuning, blend: 0.7 } }),
    'anna',
    portrait.sha256,
  );
});

it('verwirft verspätete Ergebnisse bei Persona- und Porträtwechsel', async () => {
  let finish!: () => void;
  vi.mocked(mouth.saveMouth).mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  const { rerender } = render(view('anna', portrait));
  fireEvent.click(screen.getByText('Mundmodell'));
  await importModel();
  click('Mund in Master aktivieren');
  rerender(view('ben', portrait));
  expect(screen.queryByLabelText('Anteil')).toBeNull();
  expect(picker()).toBeEnabled();
  await importModel();
  await act(async () => finish());
  expect(screen.getByLabelText('Testpose')).toHaveValue('4');
  expect(screen.queryByText('Für dieses Porträt aktiviert.')).toBeNull();
  rerender(view('ben', { ...portrait, file: file('anders', 'neu.jpg'), sha256: hash('anders') }));
  expect(screen.queryByLabelText('Anteil')).toBeNull();
  fireEvent.change(picker(), { target: { files: [file(model, 'test.bcmouth')] } });
  await screen.findByText(/passt nicht zum gewählten Porträt/);
  expect(screen.queryByText('Mund in Master aktivieren')).toBeNull();
});

it('ignoriert einen alten Import auch nach der Rückkehr zum selben Porträt', async () => {
  let finish!: (bytes: ArrayBuffer) => void;
  const pending = new Promise<ArrayBuffer>((resolve) => {
    finish = resolve;
  });
  const digest = vi.fn<() => Promise<ArrayBuffer>>(() => pending);
  vi.stubGlobal('crypto', { subtle: { digest } });
  const { rerender } = render(view('anna', portrait));
  await act(async () => {
    fireEvent.change(picker(), { target: { files: [file(model, 'test.bcmouth')] } });
  });
  expect(digest).toHaveBeenCalledOnce();
  rerender(view('anna'));
  rerender(view('anna', portrait));
  await act(async () => {
    finish(Uint8Array.from(createHash('sha256').update('foto').digest()).buffer);
  });
  expect(picker()).toBeEnabled();
  expect(screen.queryByText('Entwurf · nur in der Vorschau')).toBeNull();
});

it('entfernt das Modell erst nach Bestätigung im App-Dialog', async () => {
  const setup = await readMouth(file(model, 'test.bcmouth'), undefined, portrait.file);
  vi.mocked(mouth.watchMouth).mockImplementation((callback) => {
    callback(setup);
    return () => {};
  });
  render(view('anna', portrait));
  fireEvent.click(screen.getByText('Mundmodell'));
  click('Standardmund wiederherstellen');
  expect(screen.getByRole('dialog')).toBeVisible();
  await act(async () => {
    click('Abbrechen');
  });
  expect(mouth.saveMouth).not.toHaveBeenCalled();
  click('Standardmund wiederherstellen');
  await act(async () => {
    click('Wiederherstellen');
  });
  expect(mouth.saveMouth).toHaveBeenCalledExactlyOnceWith(null, 'anna', portrait.sha256);
});
