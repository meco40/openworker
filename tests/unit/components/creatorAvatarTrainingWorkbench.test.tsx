import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import Creator from '@/modules/creator/Creator';
import { CreatorScope } from '@/modules/creator/creatorContext';
import { readCreatorData, writeCreatorData } from '@/modules/creator/creatorStorage';
import { AvatarTrainingWorkbench } from '@/modules/creator/AvatarTrainingWorkbench';
import {
  type avatarEvidenceFor,
  saveAvatarDataset,
  type inspectAvatarDataset,
  type AvatarDatasetInput,
  type AvatarDatasetKind,
} from '@/modules/creator/avatarDataset';
import { download } from '@/modules/creator/project';
import { scan } from '@/modules/creator/scan';
import type { Item } from '@/modules/creator/media';

vi.mock('@/modules/creator/creatorStorage', () => ({
  readCreatorData: vi.fn<typeof readCreatorData>(),
  writeCreatorData: vi.fn<typeof writeCreatorData>(),
}));

vi.mock('@/modules/creator/avatarDataset', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/creator/avatarDataset')>()),
  avatarEvidenceFor: vi.fn<typeof avatarEvidenceFor>(() => ({
    width: 1280,
    height: 720,
    durationUs: 5e6,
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
        box: [0.2, 0.3, 0.7, 0.8],
      },
      {
        index: 1,
        seekUs: 1e6,
        ptsUs: null,
        state: 'observed',
        eyes: [
          [0.4, 0.5],
          [0.6, 0.5],
        ],
        box: [0.2, 0.3, 0.7, 0.8],
      },
      { index: 2, seekUs: 2e6, ptsUs: null, state: 'partial-face' },
    ],
  })),
  inspectAvatarDataset: vi.fn<typeof inspectAvatarDataset>(
    (inputs: readonly AvatarDatasetInput[], kind: AvatarDatasetKind) => {
      const train = inputs.filter(
        ({ role }) => role === (kind === 'motion' ? 'motion-train' : 'target'),
      );
      const test = inputs.filter(
        ({ role }) => role === (kind === 'motion' ? 'motion-eval' : 'target-eval'),
      );
      return {
        train: train.length,
        test: test.length,
        excluded: inputs.length - train.length - test.length,
        issue:
          train.length &&
          test.length === 1 &&
          [...train, ...test].every((clip) => clip.avatarEvidence)
            ? undefined
            : 'Lernen und getrennte Validierung prüfen.',
      };
    },
  ),
  saveAvatarDataset: vi.fn<typeof saveAvatarDataset>(),
}));
vi.mock('@/modules/creator/project', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/creator/project')>()),
  download: vi.fn<typeof download>(),
}));
vi.mock('@/modules/creator/scan', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/creator/scan')>()),
  scan: vi.fn<typeof scan>(),
}));
vi.mock('@/modules/master/components/MasterHybrid', () => ({
  default: () => null,
}));

const names = ['Neutral', 'Lächeln', 'Sprechen', 'Drehung', 'Prüfclip'];
const originals = names.map((name) => new File([name], name + '.webm', { type: 'video/webm' }));
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const tab = (name: 'Quelle' | 'Kontrolle' | 'Export') =>
  fireEvent.click(screen.getByRole('tab', { name }));
const selectClip = (file: File) => {
  fireEvent.click(button('Video ansehen: ' + file.name));
  tab('Quelle');
};
const role = (file: File) => {
  selectClip(file);
  return screen.getByLabelText('Avatar-Rolle für ' + file.name);
};
const group = (file: File) => {
  selectClip(file);
  return within(
    screen.getByRole('group', {
      name: 'Person für ' + file.name + ' im Avatar-Training',
    }),
  );
};
const person = (file: File) =>
  group(file)
    .getAllByRole<HTMLInputElement>('radio')
    .find((input) => input.checked)?.value ?? 'unassigned';
const setPerson = (file: File, value: 'Zielperson' | 'Andere Person') =>
  fireEvent.click(group(file).getByRole('radio', { name: value }));
const bulk = (name: string) => {
  const summary = screen.getByText('Rollen für mehrere Clips');
  if (!summary.closest<HTMLDetailsElement>('details')?.open) fireEvent.click(summary);
  fireEvent.click(button(name));
  const confirm = button('Auswahl bestätigen');
  expect(confirm).toBeEnabled();
  fireEvent.click(confirm);
};
const check = (count: number) => {
  tab('Kontrolle');
  fireEvent.click(button('Material prüfen (' + count + ')'));
};
const choose = (input: HTMLElement, value: string) =>
  fireEvent.change(input, { target: { value } });
const selectFiles = async (files: File[]) => {
  fireEvent.change(screen.getByLabelText('Videos für Avatar-Training auswählen'), {
    target: { files },
  });
  await screen.findByRole('button', { name: 'Video ansehen: ' + files[0].name });
};
const initialScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
const accept = () => {
  tab('Export');
  fireEvent.click(screen.getByLabelText(/Ich darf die gewählten Aufnahmen/));
  fireEvent.click(screen.getByLabelText(/Lernen und Validierung verwenden/));
};

function fixture() {
  let index = 0;
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = () => 'blob:avatar-' + ++index;
      static revokeObjectURL = vi.fn<(url: string) => void>();
    },
  );
  vi.mocked(scan).mockImplementation(async (_file, _url, _signal, progress) => {
    progress(42);
    return { duration: 5, width: 1280, height: 720, frames: [], thumbnail: '' };
  });
  vi.mocked(saveAvatarDataset).mockImplementation(async (_name, _input, options) => {
    options.onProgress?.(1, 2);
    options.onProgress?.(2, 2);
    return new Blob(['fixture package']);
  });
  vi.mocked(download).mockImplementation((_, name) => ({
    href: 'blob:prepared',
    name,
    requested: true,
    release: vi.fn<() => void>(),
  }));
}
afterEach(() => {
  if (initialScroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', initialScroll);
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('filters oversized files and exact duplicates within a selection and on reimport before scanning', async () => {
  fixture();
  render(<AvatarTrainingWorkbench active available={[]} />);
  const copy = new File([originals[0]], 'copy.mov', { type: 'video/quicktime' });
  const huge = new File(['large'], 'huge.mp4', { type: 'video/mp4' });
  Object.defineProperty(huge, 'size', { value: 150_000_001 });
  await selectFiles([originals[0], copy, huge]);
  expect(screen.getByText(/Doppelte Videos übersprungen: 1.*150 MB/)).toBeVisible();
  fireEvent.change(screen.getByLabelText('Videos für Avatar-Training auswählen'), {
    target: { files: [copy] },
  });
  await screen.findByText('Doppelte Videos übersprungen: 1.');
  expect(screen.getAllByRole('button', { name: /Video ansehen:/ })).toHaveLength(1);
  expect(scan).not.toHaveBeenCalled();
});

it('keeps scanning while hidden, pauses playback and restores the draft without consent', async () => {
  fixture();
  vi.stubGlobal('indexedDB', {});
  const sources: Item[] = [];
  const view = (active: boolean) => (
    <CreatorScope.Provider value="avatar-test">
      <AvatarTrainingWorkbench active={active} available={sources} />
    </CreatorScope.Provider>
  );
  const { rerender, unmount } = render(view(true));
  expect(screen.queryByRole('button', { name: 'Entwurf sichern' })).toBeNull();
  await screen.findByRole('button', { name: 'Entwurf sichern' });
  await selectFiles(originals.slice(0, 2));
  bulk('Bewegungsrollen vorschlagen');
  const player = screen.getByLabelText<HTMLVideoElement>('Vorschau der gewählten Videoquelle');
  Object.defineProperty(player, 'paused', { value: false });
  player.pause = vi.fn<() => void>();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked(scan).mockImplementationOnce(async () => {
    await gate;
    return { duration: 5, width: 1280, height: 720, frames: [], thumbnail: '' };
  });
  check(2);
  rerender(view(false));
  expect(player).not.toBeVisible();
  expect(player.pause).toHaveBeenCalled();
  expect(vi.mocked(scan).mock.calls[0][2].aborted).toBe(false);
  await act(async () => release());
  rerender(view(true));
  expect(screen.getByLabelText('Vorschau der gewählten Videoquelle')).toBe(player);
  await screen.findByText('2 von 2 Aufnahmen lokal geprüft.');
  selectClip(originals[1]);
  accept();
  await waitFor(() => expect(button('Entwurf sichern')).toBeEnabled());
  vi.mocked(writeCreatorData).mockClear();
  await act(async () => {
    fireEvent.click(button('Entwurf sichern'));
  });
  const [scope, key, saved] = vi.mocked(writeCreatorData).mock.calls[0];
  expect([scope, key]).toEqual(['avatar-test', 'avatar-training']);
  expect(saved).not.toHaveProperty('consent');
  expect(saved).toMatchObject({
    tab: 'export',
    clips: [{ role: 'motion-train', avatarEvidence: { durationUs: 5e6 } }, { role: 'motion-eval' }],
  });
  unmount();
  vi.mocked(readCreatorData).mockResolvedValueOnce(saved);
  render(view(true));
  expect(await screen.findByRole('tab', { name: 'Export' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  expect(screen.getByRole('heading', { name: originals[1].name })).toBeVisible();
  expect(screen.getByLabelText(/Ich darf die gewählten Aufnahmen/)).not.toBeChecked();
  expect(button('Bewegungsquellen exportieren')).toBeDisabled();
  expect(scan).toHaveBeenCalledTimes(2);
});

it('stages all five diverse original files as motion without inferring which person appears', async () => {
  fixture();
  render(<AvatarTrainingWorkbench active available={[]} />);
  await selectFiles(originals);
  for (const file of originals) {
    expect(person(file)).toBe('unassigned');
    expect(role(file)).toHaveValue('off');
    expect(
      within(role(file)).queryByRole('option', {
        name: 'Zielaussehen · Lernen',
      }),
    ).toBeNull();
  }
  bulk('Bewegungsrollen vorschlagen');
  for (const file of originals.slice(0, 4)) expect(role(file)).toHaveValue('motion-train');
  expect(role(originals[4])).toHaveValue('motion-eval');
  expect(person(originals[4])).toBe('unassigned');
  tab('Export');
  expect(button('Bewegungsquellen exportieren')).toBeDisabled();
  check(5);
  await waitFor(() =>
    expect(screen.getByText('5 von 5 Aufnahmen lokal geprüft.')).toBeInTheDocument(),
  );
  expect(screen.getByText(/2 von 3 Stichproben mit sichtbarem Gesicht/)).toBeInTheDocument();
  tab('Export');
  expect(button('Bewegungsquellen exportieren')).toBeDisabled();
  accept();
  const motion = button('Bewegungsquellen exportieren');
  expect(motion).toBeEnabled();
  expect(button('Zielaufnahmen exportieren')).toBeDisabled();
  fireEvent.click(motion);
  await screen.findByText('Paket erstellt. Browser-Download angefordert.');
  const [name, collected, options] = vi.mocked(saveAvatarDataset).mock.calls[0];
  expect(name).toBe('Creator-Bewegung.bcdataset');
  expect(options).toMatchObject({
    kind: 'motion',
    rights: true,
    separateRecordings: true,
  });
  expect(collected.map(({ file, relationship }) => [file, relationship])).toEqual(
    originals.map((file) => [file, 'unassigned']),
  );
  expect(download).toHaveBeenCalledWith(expect.any(Blob), 'Creator-Bewegung.bcdataset', true);
  expect(screen.getByText(/^Kein Modell trainiert/)).toBeInTheDocument();
  vi.mocked(download).mockClear();
  vi.mocked(saveAvatarDataset).mockImplementationOnce(async () => void 0);
  fireEvent.click(motion);
  await screen.findByText('Paket gespeichert.');
  expect(screen.queryByRole('link', { name: /erneut herunterladen/ })).toBeNull();
  vi.mocked(saveAvatarDataset).mockRejectedValueOnce(new DOMException('Cancel', 'AbortError'));
  fireEvent.click(motion);
  await screen.findByText('Export abgebrochen.');
  expect(download).not.toHaveBeenCalled();
});

it('only lets a declared target use appearance roles and invalidates authorization on relabel', async () => {
  fixture();
  render(<AvatarTrainingWorkbench active available={[]} />);
  const [knownA, knownB, donor] = originals;
  await selectFiles([knownA, knownB, donor]);
  setPerson(knownA, 'Zielperson');
  setPerson(knownB, 'Zielperson');
  setPerson(donor, 'Andere Person');
  expect(
    within(role(donor)).queryByRole('option', {
      name: 'Zielaussehen · Lernen',
    }),
  ).toBeNull();
  choose(role(knownA), 'target');
  choose(role(knownB), 'target-eval');
  choose(role(donor), 'motion-train');
  check(3);
  await waitFor(() =>
    expect(screen.getByText('3 von 3 Aufnahmen lokal geprüft.')).toBeInTheDocument(),
  );
  accept();
  const appearance = button('Zielaufnahmen exportieren');
  expect(appearance).toBeDisabled();
  fireEvent.click(screen.getByLabelText(/Alle Zielclips zeigen dieselbe/));
  expect(appearance).toBeEnabled();
  setPerson(knownB, 'Andere Person');
  expect(role(knownB)).toHaveValue('off');
  tab('Export');
  expect(button('Zielaufnahmen exportieren')).toBeDisabled();
  expect(screen.getByLabelText(/Ich darf die gewählten Aufnahmen/)).not.toBeChecked();
  expect(saveAvatarDataset).not.toHaveBeenCalled();
});

it('allows five clips of a manually confirmed target without guessing the identity', async () => {
  fixture();
  render(<AvatarTrainingWorkbench active available={[]} />);
  await selectFiles(originals);
  bulk('Nicht zugeordnete Clips als Zielperson markieren');
  for (const file of originals) {
    expect(person(file)).toBe('target');
    expect(role(file)).toHaveValue('off');
  }
  bulk('Rollen für Zielaufnahmen vorschlagen');
  for (const file of originals.slice(0, 4)) expect(role(file)).toHaveValue('target');
  expect(role(originals[4])).toHaveValue('target-eval');
  tab('Export');
  expect(button('Bewegungsquellen exportieren')).toBeDisabled();
});

it('keeps the central preview on the selected clip and supports keyboard inspector navigation', async () => {
  fixture();
  render(<AvatarTrainingWorkbench active available={[]} />);
  const source = screen.getByRole('tab', { name: 'Quelle' });
  act(() => source.focus());
  fireEvent.keyDown(source, { key: 'ArrowRight' });
  expect(screen.getByRole('tab', { name: 'Kontrolle' })).toHaveFocus();
  expect(screen.getByRole('tab', { name: 'Kontrolle' })).toHaveAttribute('aria-selected', 'true');
  await selectFiles(originals.slice(0, 2));
  expect(screen.getByRole('heading', { name: originals[0].name })).toBeInTheDocument();
  fireEvent.click(button('Video ansehen: ' + originals[1].name));
  expect(screen.getByRole('heading', { name: originals[1].name })).toBeInTheDocument();
  expect(screen.getByLabelText('Vorschau der gewählten Videoquelle')).toHaveAttribute(
    'src',
    expect.stringContaining('blob:avatar-'),
  );
  expect(screen.getByRole('tab', { name: 'Kontrolle' })).toHaveAttribute('aria-selected', 'true');
});

it('reuses Creator file references and keeps the original workflow available on switching back', async () => {
  fixture();
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: () => {},
  });
  vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
  vi.mocked(scan).mockImplementation(
    (_file, _url, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      }),
  );
  render(<Creator />);
  await screen.findByLabelText('Material importieren');
  fireEvent.change(screen.getByLabelText('Material importieren'), {
    target: { files: [originals[0]] },
  });
  fireEvent.click(button('Avatar-Training'));
  expect(screen.queryByRole('button', { name: 'Projekt speichern' })).toBeNull();
  const take = button('Aufnahmen übernehmen');
  expect(take).toBeEnabled();
  fireEvent.click(take);
  await screen.findByRole('button', { name: 'Video ansehen: ' + originals[0].name });
  expect(person(originals[0])).toBe('unassigned');
  await waitFor(() => expect(take).toBeDisabled());
  fireEvent.click(button('Profilwerkstatt'));
  expect(button('Projekt speichern')).toBeEnabled();
  fireEvent.click(button('Avatar-Training'));
  expect(person(originals[0])).toBe('unassigned');
});

it('reports actual packaging progress and cancels without requesting a download', async () => {
  fixture();
  const contents = originals.slice(0, 2);
  const own = contents.map((file, i) => ({
    file,
    url: 'blob:' + i,
    frame: 0,
  })) satisfies Item[];
  const { rerender } = render(<AvatarTrainingWorkbench active available={own} />);
  fireEvent.click(button('Aufnahmen übernehmen'));
  await screen.findByRole('button', { name: 'Video ansehen: ' + originals[0].name });
  bulk('Bewegungsrollen vorschlagen');
  check(2);
  await screen.findByText('2 von 2 Aufnahmen lokal geprüft.');
  accept();
  vi.mocked(saveAvatarDataset).mockImplementationOnce(
    (_name, _input, { signal, onProgress }) =>
      new Promise((_resolve, reject) => {
        onProgress?.(1, 2);
        signal?.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      }),
  );
  fireEvent.click(button('Bewegungsquellen exportieren'));
  rerender(<AvatarTrainingWorkbench active={false} available={own} />);
  expect(vi.mocked(saveAvatarDataset).mock.calls[0][2].signal?.aborted).toBe(false);
  rerender(<AvatarTrainingWorkbench active available={own} />);
  expect(screen.getByRole('progressbar', { name: 'Bewegungsquellen verpacken' })).toHaveAttribute(
    'value',
    '1',
  );
  expect(screen.getByRole('progressbar', { name: 'Bewegungsquellen verpacken' })).toHaveAttribute(
    'max',
    '2',
  );
  await act(async () => {
    fireEvent.click(button('Abbrechen'));
  });
  expect(screen.getByText('Export abgebrochen.')).toBeInTheDocument();
  expect(download).not.toHaveBeenCalled();
});

it('exports bounded manual mouth, eye and expression markers without changing the clip split', async () => {
  fixture();
  const [training, test] = originals;
  render(<AvatarTrainingWorkbench active available={[]} />);
  await selectFiles([training, test]);
  bulk('Bewegungsrollen vorschlagen');
  check(2);
  await screen.findByText('2 von 2 Aufnahmen lokal geprüft.');
  const opens = screen.getAllByText('Abschnitte markieren · 0');
  fireEvent.click(opens[0]);
  const fields = within(
    await screen.findByRole('group', {
      name: 'Neue Markierung für ' + training.name,
    }),
  );
  const stamp = (category: string, cue: string, start: string, end: string) => {
    choose(fields.getByLabelText('Kategorie'), category);
    choose(fields.getByLabelText('Ausdruck oder Aktion'), cue);
    choose(fields.getByLabelText('Start (s)'), start);
    choose(fields.getByLabelText('Ende (s)'), end);
  };
  stamp('mouth', 'closed-lips', '4.25', '5.1');
  expect(fields.getByRole('button', { name: 'Markierung hinzufügen' })).toBeDisabled();
  stamp('mouth', 'closed-lips', '0.2', '0.35');
  fireEvent.click(fields.getByRole('button', { name: 'Markierung hinzufügen' }));
  stamp('mouth', 'closed-lips', '0.2', '0.35');
  expect(fields.getByRole('button', { name: 'Markierung hinzufügen' })).toBeDisabled();
  stamp('eyes', 'blink', '0.25', '0.31');
  fireEvent.click(fields.getByRole('button', { name: 'Markierung hinzufügen' }));
  stamp('expression', 'laugh', '0.6', '1.25');
  fireEvent.click(fields.getByRole('button', { name: 'Markierung hinzufügen' }));
  stamp('head', 'turn-left', '1.3', '1.5');
  expect(
    fields.getByRole('option', {
      name: 'Nach links drehen (aus Betrachtersicht)',
    }),
  ).toHaveValue('turn-left');
  expect(
    fields.getByRole('option', {
      name: 'Nach rechts drehen (aus Betrachtersicht)',
    }),
  ).toHaveValue('turn-right');
  expect(fields.getByText(/auf das ungespiegelte Originalbild/)).toBeVisible();
  fireEvent.click(fields.getByRole('button', { name: 'Markierung hinzufügen' }));
  stamp('head', 'turn-right', '1.5', '1.8');
  fireEvent.click(fields.getByRole('button', { name: 'Markierung hinzufügen' }));
  expect(
    screen.getByRole('list', { name: 'Markierungen in ' + training.name }).children,
  ).toHaveLength(5);
  fireEvent.click(button('Markierung entfernen: Blinzeln 0,25 s'));
  expect(
    screen.getByRole('list', { name: 'Markierungen in ' + training.name }).children,
  ).toHaveLength(4);
  expect(role(training)).toHaveValue('motion-train');
  expect(role(test)).toHaveValue('motion-eval');
  accept();
  const lane = within(screen.getByRole('region', { name: 'Bewegungs-Quelldatensatz' }));
  fireEvent.click(lane.getByText('Manuelle Markierungen'));
  expect(lane.getByText('Markierungen Lernen: Mund 1 · Augen 0 · Mimik 1 · Kopf 2')).toBeVisible();
  fireEvent.click(button('Bewegungsquellen exportieren'));
  await screen.findByText('Paket erstellt. Browser-Download angefordert.');
  expect(vi.mocked(saveAvatarDataset).mock.calls[0][1][0].annotations).toEqual([
    { category: 'mouth', cue: 'closed-lips', startUs: 200_000, endUs: 350_000 },
    {
      category: 'expression',
      cue: 'laugh',
      startUs: 600_000,
      endUs: 1_250_000,
    },
    {
      category: 'head',
      cue: 'turn-left',
      startUs: 1_300_000,
      endUs: 1_500_000,
    },
    {
      category: 'head',
      cue: 'turn-right',
      startUs: 1_500_000,
      endUs: 1_800_000,
    },
  ]);
});

it('edits, undoes and exports timed exclusions only for the learning clip', async () => {
  fixture();
  const [learning, validation] = originals;
  render(<AvatarTrainingWorkbench active available={[]} />);
  await selectFiles([learning, validation]);
  bulk('Bewegungsrollen vorschlagen');
  check(2);
  await screen.findByText('2 von 2 Aufnahmen lokal geprüft.');

  async function openExclusions(count: number) {
    const summary = screen.getByText('Vom Lernen ausschließen · ' + count);
    if (!summary.closest<HTMLDetailsElement>('details')?.open) fireEvent.click(summary);
    return within(
      await screen.findByRole('group', {
        name: 'Lernausschluss für ' + learning.name,
      }),
    );
  }
  const fields = await openExclusions(0);
  const player = screen.getByLabelText<HTMLVideoElement>('Vorschau der gewählten Videoquelle');
  Object.defineProperty(player, 'readyState', { value: 2 });
  player.currentTime = 0.5;
  fireEvent.click(fields.getByRole('button', { name: 'Videozeit als Ausschlussstart' }));
  player.currentTime = 1.25;
  fireEvent.click(fields.getByRole('button', { name: 'Videozeit als Ausschlussende' }));
  expect(fields.getByLabelText('Start des Ausschlusses (s)')).toHaveValue(0.5);
  expect(fields.getByLabelText('Ende des Ausschlusses (s)')).toHaveValue(1.25);
  const addExclusion = fields.getByRole('button', { name: 'Bereich vom Lernen ausschließen' });
  fireEvent.click(addExclusion);
  expect(screen.getByText('Lernausschluss hinzugefügt.')).toBeVisible();

  choose(fields.getByLabelText('Start des Ausschlusses (s)'), '0.6');
  choose(fields.getByLabelText('Ende des Ausschlusses (s)'), '1.5');
  expect(addExclusion).toBeDisabled();
  expect(fields.getByText('Bereiche dürfen sich nicht überschneiden.')).toBeVisible();

  expect(role(learning)).toHaveValue('motion-train');
  expect(screen.getByRole('option', { name: 'Bewegung · Validierung' })).toBeDisabled();
  choose(role(learning), 'motion-eval');
  expect(role(learning)).toHaveValue('motion-train');
  tab('Kontrolle');

  const reopened = await openExclusions(1);
  fireEvent.click(button('Lernausschluss bearbeiten: 0,5 bis 1,25 s'));
  expect(reopened.getByLabelText('Start des Ausschlusses (s)')).toHaveFocus();
  choose(reopened.getByLabelText('Ende des Ausschlusses (s)'), '1.5');
  fireEvent.click(reopened.getByRole('button', { name: 'Änderung übernehmen' }));
  expect(button('Lernausschluss entfernen: 0,5 bis 1,5 s')).toBeVisible();
  fireEvent.click(button('Letzte Lernkorrektur rückgängig'));
  fireEvent.click(button('Lernausschluss entfernen: 0,5 bis 1,25 s'));
  expect(
    screen.queryByRole('list', { name: 'Lernausschlüsse in ' + learning.name }),
  ).not.toBeInTheDocument();
  fireEvent.click(button('Letzte Lernkorrektur rückgängig'));
  expect(button('Lernausschluss entfernen: 0,5 bis 1,25 s')).toBeVisible();

  selectClip(validation);
  tab('Kontrolle');
  fireEvent.click(screen.getByText('Vom Lernen ausschließen · 0'));
  expect(await screen.findByText('Validierungsaufnahmen bleiben vollständig.')).toBeVisible();
  expect(
    screen.queryByRole('group', { name: 'Lernausschluss für ' + validation.name }),
  ).not.toBeInTheDocument();

  accept();
  expect(screen.getByText('Lernausschlüsse: 1 · 0,75 s')).toBeVisible();
  fireEvent.click(button('Bewegungsquellen exportieren'));
  await screen.findByText('Paket erstellt. Browser-Download angefordert.');
  const exported = vi.mocked(saveAvatarDataset).mock.calls[0][1];
  expect(exported[0].file).toBe(learning);
  expect(exported[0].exclusions).toEqual([{ startUs: 500_000, endUs: 1_250_000 }]);
  expect(exported[0].annotations).toBeUndefined();
  expect(exported[1].file).toBe(validation);
  expect(exported[1].exclusions).toBeUndefined();
});
