import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import Creator from '@/modules/creator/Creator';
import { download, restore } from '@/modules/creator/project';
import { profileFile } from '@/modules/creator/profileFiles';
import { scan } from '@/modules/creator/scan';
import {
  defaultTrainingSettings,
  fit,
  inspectDataset,
  type Example,
} from '@/modules/creator/training';
import { featureCount, readSpeechModel, speechKey } from '@/modules/master/avatar/speechModel';

// Only browser I/O, tracking and WebGL are replaced. Run the actual Creator,
// dataset selection, fitting, diagnosis, preview, project and Master storage.
vi.mock('@/modules/creator/project', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/creator/project')>()),
  download: vi.fn<typeof download>(),
}));
vi.mock('@/modules/creator/scan', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/creator/scan')>()),
  scan: vi.fn<typeof scan>(),
}));
vi.mock('@/modules/master/components/MasterHybrid', () => ({ default: () => null }));
vi.mock('@/modules/creator/Mesh', () => ({ Overlay: () => null, FaceMesh: () => null }));

function sample(hash: string, count: number) {
  const rows: Example[] = Array.from({ length: count }, (_, i) => {
    const v = i % 2;
    const x = Array<number>(featureCount).fill(0);
    x[0] = 1;
    x[1] = v * 2;
    return {
      feature: { x, gate: 1 },
      target: [0.7 * v, 0.55 * v, 0.72 * v, 0, 0.1 + 0.45 * v, 0],
      baseline: [0.35 * v, 0, 0, 0, 0, 0],
    };
  });
  return { hash, rows, valid: count };
}

const button = (name: string) => screen.getByRole('button', { name });
const click = (name: string) => fireEvent.click(button(name));
const select = (name: string, value: string) =>
  fireEvent.change(screen.getByLabelText(name), { target: { value } });
async function waitForTrainingReady() {
  await screen.findByText('Bereit für das lokale Sprachtraining.', {}, { timeout: 5000 });
  expect(button('Lokal trainieren')).toBeEnabled();
}
const points = (v: number) => (v * 100).toFixed(2).replace('.', ',');

const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.removeItem(speechKey);
  if (scroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scroll);
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
});

it('retunes the same clips against a pinned run without silently replacing the Master profile', async () => {
  vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
  vi.stubGlobal('confirm', () => true);
  let id = 0;
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = () => 'blob:fixture-' + ++id;
      static revokeObjectURL = vi.fn<(url: string) => void>();
    },
  );
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: () => {},
  });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const sources = [
    { role: 'train', take: sample('a', 96) },
    { role: 'test', take: sample('b', 80) },
    { role: 'train', take: sample('c', 64) },
  ] as const;
  const files = sources.map(
    ({ take }) => new File([take.hash], take.hash + '.webm', { type: 'video/webm' }),
  );
  vi.mocked(scan).mockImplementation(async (file, url, _signal, _progress, cache) => {
    const take = cache ?? sources[files.findIndex((f) => f.name === file.name)].take;
    return {
      width: 640,
      height: 480,
      duration: take.rows.length / 24,
      frames: take.rows.map((_, i) => ({
        time: i / 24,
        face: [],
        body: [],
        extra: [],
        outline: [],
      })),
      thumbnail: url,
      take,
    };
  });
  render(<Creator />);
  const pin = () => {
    fireEvent.click(screen.getByText('Läufe vergleichen'));
    select('Name des Referenzlaufs', 'Kontrolle');
    click('Als Referenz festlegen');
    expect(screen.getByText('Referenzlauf: Kontrolle')).toBeInTheDocument();
  };
  fireEvent.change(screen.getByLabelText('Material importieren'), { target: { files } });
  await waitForTrainingReady();
  expect(screen.getByLabelText('Rolle für b.webm')).toHaveValue('test');
  click('Lokal trainieren');
  await screen.findByRole('table', { name: 'Fehler auf dem Prüfmaterial' });
  await screen.findByLabelText('Bewegungskurve');
  expect(screen.getByLabelText('Zeitleiste')).toHaveValue('13');
  expect(readSpeechModel()).toBeUndefined();
  pin();
  click('In Master aktivieren');
  const first = readSpeechModel();
  const { batch } = inspectDataset([...sources]);
  expect(first).toEqual(fit(batch).model);
  click('Material bearbeiten');
  select('Voreinstellung', 'Stärker dämpfen');
  click('Lokal trainieren');
  await screen.findByRole('table', { name: 'Vergleich mit Referenzlauf' });
  expect(readSpeechModel()).toEqual(first);
  click('Profil in Master ersetzen');
  const settings = { regularization: 4, weighting: 'clips' } as const;
  expect(readSpeechModel()).toEqual(fit(batch, settings).model);
  expect(readSpeechModel()).not.toEqual(first);
  click('Voriges Profil wiederherstellen');
  expect(readSpeechModel()).toEqual(first);

  click('Projekt speichern');
  expect(screen.getByText('Projekt-Download gestartet')).toBeVisible();
  const [saved] = vi.mocked(download).mock.calls[0];
  expect(await restore(saved)).toMatchObject({
    roles: ['train', 'test', 'train'],
    settings,
    reference: { name: 'Kontrolle', settings: defaultTrainingSettings },
    selected: 1,
    frame: 13,
  });
  // A new tracking pass can legitimately differ. Prove the reference is
  // re-measured on these rows rather than trusting a stored score.
  sources[1].take.rows = sources[1].take.rows.map((row) => ({
    ...row,
    target: [0.4 * row.target![0], ...row.target!.slice(1)],
  }));
  const renewed = inspectDataset([...sources]).batch;
  const expected = fit(renewed).scores[0].after;
  expect(expected).not.toEqual(fit(batch).scores[0].after);
  fireEvent.change(screen.getByLabelText('Projektdatei'), {
    target: { files: [new File([saved], 'neu.bcavatar')] },
  });
  await waitForTrainingReady();
  expect(screen.getByText('Projekt geladen')).toBeVisible();
  expect(screen.getByLabelText('Voreinstellung')).toHaveValue('Stärker dämpfen');
  expect(screen.getByText('Referenzvorgabe: Kontrolle')).toBeVisible();
  expect(screen.queryByText(/Referenzlauf:.*Kontrolle/)).not.toBeInTheDocument();
  expect(
    screen.queryByRole('table', { name: 'Vergleich mit Referenzlauf' }),
  ).not.toBeInTheDocument();
  expect(readSpeechModel()).toEqual(first);
  click('Lokal trainieren');
  const comparison = await screen.findByRole('table', { name: 'Vergleich mit Referenzlauf' });
  const jaw = within(comparison).getAllByRole('cell');
  expect(jaw[0]).toHaveTextContent(points(expected));
  expect(jaw[1]).toHaveTextContent(points(fit(renewed, settings).scores[0].after));
  expect(readSpeechModel()).toEqual(first);
  fireEvent.click(screen.getByText('Profile und Prüfbericht'));
  click('Prüfbericht speichern');
  const [diagnostics] = vi.mocked(download).mock.calls[1];
  const text = await diagnostics.text();
  expect(text).not.toMatch(/Kontrolle|\.webm|weights|hash/);
  expect(JSON.parse(text)).toMatchObject({ settings, test: { count: 80 } });
  select('Rolle für b.webm', 'off');
  expect(screen.queryByText(/Referenzlauf:.*Kontrolle/)).not.toBeInTheDocument();
  expect(screen.queryByLabelText('Bewegungskurve')).not.toBeInTheDocument();
  expect(button('Lokal trainieren')).toBeDisabled();
  expect(readSpeechModel()).toEqual(first);

  // Auditioning a separate profile is explicit and preview-only.
  fireEvent.click(screen.getByText('Sprachprofile'));
  const imported = new File([profileFile(fit(batch, settings).model)], 'Import.bcvoice');
  fireEvent.change(screen.getByLabelText('Sprachprofildatei'), { target: { files: [imported] } });
  const listen = await screen.findByRole('button', { name: 'Import probehören' });
  expect(listen).toHaveAttribute('aria-pressed', 'false');
  fireEvent.click(listen);
  expect(screen.getByRole('button', { name: /Importtest schließen/ })).toBeVisible();
  expect(button('Importvorschau schließen')).toHaveAttribute('aria-pressed', 'true');
  expect(screen.queryByLabelText('Zeitleiste')).not.toBeInTheDocument();
  expect(readSpeechModel()).toEqual(first);
  click('Import schließen');
  await screen.findByLabelText('Zeitleiste');
  expect(readSpeechModel()).toEqual(first);
});
