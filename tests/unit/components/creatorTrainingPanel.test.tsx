// @vitest-environment-options {"url":"http://betaclaw.localhost:3000/"}
import { useEffect, type ComponentProps } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TrainingPanel } from '@/modules/creator/TrainingPanel';
import * as project from '@/modules/creator/project';
import { SpeechTest } from '@/modules/creator/SpeechTest';
import { CreatorPreview } from '@/modules/app-shell/navigation';
import { CreatorPortrait } from '@/modules/creator/creatorContext';
import {
  defaultTrainingSettings,
  fit,
  inspectDataset,
  type Example,
  type Report,
  type Role,
} from '@/modules/creator/training';
import { neutral } from '@/modules/master/avatar/corrections';
import {
  featureCount,
  readSpeechModel,
  speechKey,
  storeSpeechModel,
  type SpeechModel,
} from '@/modules/master/avatar/speechModel';
import * as audio from '@/modules/master/voice/pcm/output';
import * as voice from '@/modules/master/voice/windowsSpeech';

function Avatar({
  onReady,
  label,
  speechProfile,
}: {
  onReady: (ready: boolean) => void;
  label: string;
  speechProfile?: SpeechModel;
}) {
  useEffect(() => onReady(true), [onReady]);
  return (
    <span data-testid={'avatar-' + label}>{speechProfile?.enabled.join(',') ?? 'standard'}</span>
  );
}
vi.mock('@/modules/master/components/MasterHybrid', () => ({ default: Avatar }));

function clip(name: string, role: Role, hash = name) {
  const rows: Example[] = Array.from({ length: 96 }, (_, i) => {
    const v = i % 2;
    const x = Array<number>(featureCount).fill(0);
    x[0] = 1;
    x[1] = v * 2;
    return {
      feature: { x, gate: 1 },
      target: [v * 0.7, v * 0.55, v * 0.72, 0.12, 0.1 + v * 0.45, 0],
      baseline: [v * 0.35, 0, 0, 0.12, 0, 0],
    };
  });
  return { url: name, file: new File(['mock'], name), role, take: { hash, rows, valid: 96 } };
}

function controls() {
  return {
    items: [clip('a.mp4', 'train'), clip('b.mp4', 'test')],
    settings: defaultTrainingSettings,
    setSettings: vi.fn<ComponentProps<typeof TrainingPanel>['setSettings']>(),
    selected: 0,
    frame: 12,
    trim: vi.fn<ComponentProps<typeof TrainingPanel>['trim']>(),
    choose: vi.fn<ComponentProps<typeof TrainingPanel>['choose']>(),
    add: vi.fn<ComponentProps<typeof TrainingPanel>['add']>(),
    change: vi.fn<ComponentProps<typeof TrainingPanel>['change']>(),
    finish: vi.fn<(result: Report) => void>(),
    edit: vi.fn<ComponentProps<typeof TrainingPanel>['edit']>(),
  } satisfies ComponentProps<typeof TrainingPanel>;
}

async function openVoicePreview(candidate?: SpeechModel) {
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('NEXT_PUBLIC_MASTER_PREVIEW', 'lam');
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows NT 10.0');
  vi.stubGlobal(
    'fetch',
    vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { headers: { 'x-master-voice': 'sarah' } })),
  );
  render(
    <CreatorPortrait.Provider
      value={{
        file: new File(['test'], 'photo.jpg'),
        sha256: 'a'.repeat(64),
        face: [],
        width: 512,
        height: 512,
      }}
    >
      <CreatorPreview.Provider value={true}>
        <SpeechTest profile={neutral} candidate={candidate} close={vi.fn<() => void>()} />
      </CreatorPreview.Provider>
    </CreatorPortrait.Provider>,
  );
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Windows-Stimmen prüfen' }));
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.removeItem(speechKey);
});

describe('Creator training workflow', () => {
  it('shows indexed clip tracking while keeping the learning range and training eligibility separate', () => {
    const p = controls();
    const coverage = {
      samples: 96,
      head: { observed: 92, resumed: 2, longest: { first: 51, last: 53 } },
      shoulders: { observed: 96, resumed: 0 },
      sceneResets: 1,
    };
    const items = [
      { ...p.items[0], segment: [0, 49] as [number, number], tracking: coverage },
      p.items[1],
    ];
    render(<TrainingPanel {...p} items={items} />);
    expect(screen.getByRole('heading', { name: 'Sprachtraining' })).toBeVisible();
    fireEvent.click(screen.getByText('Bewegungserkennung · Kopf 92 / 96'));
    expect(
      screen.getByText(/Nach einer Lücke wieder erkannt: 2 · Längste Lücke: Positionen 51–53/),
    ).toBeVisible();
    expect(screen.getByText(/Beide Schultern:/).parentElement).toHaveTextContent('96 / 96');
    expect(screen.getByText('Neustarts der Erkennung nach Bildwechsel: 1')).toBeVisible();
    expect(screen.getByText(/stabilisierte Vorschau zählt nicht mit/)).toBeVisible();
    expect(screen.getByRole('progressbar', { name: 'Lernen' })).toHaveAttribute(
      'aria-valuetext',
      '50 von mindestens 48 Messungen',
    );
    expect(screen.getByRole('button', { name: 'Lokal trainieren' })).toBeEnabled();
  });

  it('marks duplicate soundtracks and counts only enabled clips and the selected learning range', () => {
    const p = controls();
    const [learn, test] = p.items;
    const { rerender } = render(
      <TrainingPanel {...p} items={[learn, clip('dup.mp4', 'test', 'a.mp4')]} />,
    );
    expect(screen.getByText(/Doppelte Tonspur/)).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Prüfen' })).toHaveValue(0);
    expect(screen.getByRole('button', { name: 'Lokal trainieren' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Rolle für dup.mp4'), { target: { value: 'off' } });
    expect(p.change).toHaveBeenCalledWith('dup.mp4', 'off');
    rerender(
      <TrainingPanel
        {...p}
        items={[{ ...learn, segment: [0, 35] }, test, clip('dup.mp4', 'off', 'a.mp4')]}
      />,
    );
    expect(screen.queryByText(/Doppelte Tonspur/)).not.toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Lernen' })).toHaveValue(36);
    expect(screen.getByRole('button', { name: 'Lokal trainieren' })).toBeDisabled();
    fireEvent.click(screen.getByText('Alles'));
    expect(p.trim).toHaveBeenCalledWith();
  });

  it('edits inclusive measurement numbers only for learning and discards invalid or cancelled inputs', () => {
    const p = controls();
    const { rerender } = render(<TrainingPanel {...p} />);
    fireEvent.click(screen.getByText(/Lernbereich ·/));
    const first = screen.getByRole('spinbutton', { name: 'Erste Messung' });
    const last = screen.getByRole('spinbutton', { name: 'Letzte Messung' });
    expect(first).toHaveValue(1);
    expect(last).toHaveValue(96);
    fireEvent.change(first, { target: { value: '12' } });
    fireEvent.keyDown(first, { key: 'Escape' });
    fireEvent.blur(first);
    expect(p.trim).not.toHaveBeenCalled();
    expect(first).toHaveValue(1);
    fireEvent.change(last, { target: { value: '97' } });
    expect(last).toHaveAttribute('aria-invalid', 'true');
    fireEvent.blur(last);
    expect(last).toHaveValue(96);
    expect(p.trim).not.toHaveBeenCalled();
    fireEvent.change(first, { target: { value: '8' } });
    fireEvent.blur(first);
    expect(p.trim).toHaveBeenLastCalledWith([7, 95]);
    rerender(<TrainingPanel {...p} items={[{ ...p.items[0], segment: [7, 95] }, p.items[1]]} />);
    fireEvent.focus(last);
    fireEvent.change(last, { target: { value: '82' } });
    fireEvent.blur(last);
    expect(p.trim).toHaveBeenLastCalledWith([7, 81]);
    rerender(<TrainingPanel {...p} selected={1} />);
    expect(screen.queryByText(/Lernbereich ·/)).not.toBeInTheDocument();
    expect(screen.queryByRole('spinbutton')).not.toBeInTheDocument();
  });

  it('shows pre-fit variation on usable ranges without allowing excluded clips to mask missing motion', () => {
    const p = controls();
    for (const row of p.items[0].take.rows.slice(0, 48)) row.target![0] = 0;
    for (const row of p.items[1].take.rows) row.target![1] = 0;
    const items = [
      { ...p.items[0], segment: [0, 47] as [number, number] },
      p.items[1],
      clip('off.mp4', 'off'),
    ];
    render(<TrainingPanel {...p} items={items} />);
    fireEvent.click(screen.getByText(/Bewegungen prüfen · wenig Variation/));
    const spread = screen.getByRole('table', { name: 'Streuung vor dem Training' });
    expect(within(spread).getByRole('row', { name: 'Kiefer 0,00 35,00' })).toBeVisible();
    expect(within(spread).getByRole('row', { name: 'Rundung 27,50 0,00' })).toBeVisible();
    expect(screen.getByText(/Ergänze einen Prüfsatz mit O, U und Ü/)).toBeVisible();
    expect(screen.getByText(/48 beim Lernen, 48 beim Prüfen/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Lokal trainieren' })).toBeEnabled();
  });

  it('cancels a queued fit if its learning data changes', () => {
    vi.useFakeTimers();
    const p = controls();
    const { rerender } = render(<TrainingPanel {...p} />);
    fireEvent.click(screen.getByRole('button', { name: 'Lokal trainieren' }));
    expect(screen.getByRole('button', { name: /Trainiere und prüfe/ })).toBeDisabled();
    rerender(<TrainingPanel {...p} items={[p.items[0]]} />);
    act(() => {
      vi.runOnlyPendingTimers();
    });
    expect(p.finish).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Lokal trainieren' })).toBeDisabled();
  });

  it('applies presets, warns about short clips and passes typed manual settings to the real fit', async () => {
    const p = controls();
    const items = [
      ...p.items,
      { ...clip('short.mp4', 'train'), segment: [0, 7] as [number, number] },
    ];
    const { rerender } = render(<TrainingPanel {...p} items={items} />);
    const preset = screen.getByRole('combobox', { name: 'Voreinstellung' });
    expect(preset).toHaveValue('Automatisch');
    expect(screen.getByText(/Die Automatik verwendet 1×/)).toBeVisible();
    fireEvent.change(preset, { target: { value: 'Clips ausgleichen' } });
    expect(p.setSettings).toHaveBeenLastCalledWith({ regularization: 'auto', weighting: 'clips' });
    rerender(<TrainingPanel {...p} items={items} settings={p.setSettings.mock.calls[0][0]} />);
    expect(screen.getByText(/nur 8 verwertbare Messungen/)).toBeVisible();
    fireEvent.click(screen.getByText('Einstellungen ändern'));
    const strength = screen.getByRole('combobox', { name: 'Dämpfung' });
    expect(strength).toHaveAccessibleDescription(/Je stärker die Dämpfung/);
    expect(screen.getByRole('combobox', { name: 'Gewichtung' })).toHaveValue('clips');
    fireEvent.change(strength, { target: { value: '1' } });
    const settings = p.setSettings.mock.calls[1][0];
    expect(settings).toEqual({ regularization: 1, weighting: 'clips' });
    rerender(<TrainingPanel {...p} items={items} settings={settings} />);
    expect(preset).toHaveDisplayValue('Individuell');
    fireEvent.click(screen.getByRole('button', { name: 'Lokal trainieren' }));
    expect(strength).toBeDisabled();
    await waitFor(() => expect(p.finish).toHaveBeenCalledOnce());
    const report = p.finish.mock.calls[0][0];
    expect(report).toEqual(fit(inspectDataset(items).batch, settings));
    rerender(<TrainingPanel {...p} items={items} settings={settings} report={report} />);
    fireEvent.click(screen.getByText(/Abstimmung · 1× · je Clip/));
    expect(screen.getByText(/manuell festgelegt/)).toBeVisible();
    expect(screen.queryByText('Verwendet')).not.toBeInTheDocument();
    expect(screen.getAllByText(/Gewicht beim Lernen: 50 %/)).toHaveLength(2);
  });

  it('cancels a queued fit when another settings snapshot replaces it', () => {
    vi.useFakeTimers();
    const p = controls();
    const { rerender } = render(<TrainingPanel {...p} />);
    fireEvent.click(screen.getByRole('button', { name: 'Lokal trainieren' }));
    rerender(<TrainingPanel {...p} settings={{ regularization: 4, weighting: 'clips' }} />);
    act(() => {
      vi.runOnlyPendingTimers();
    });
    expect(p.finish).not.toHaveBeenCalled();
    expect(screen.getByRole('combobox', { name: 'Voreinstellung' })).toHaveValue('Stärker dämpfen');
    expect(screen.getByRole('button', { name: 'Lokal trainieren' })).toBeEnabled();
  });

  it('connects each holdout score to the correct library clip, independently from train-only trials', () => {
    const p = controls();
    const difficult = clip('difficult.mp4', 'test');
    for (const row of difficult.take.rows) {
      row.target![1] = 0;
      row.target![2] = 0;
    }
    const items = [
      p.items[1],
      clip('off.mp4', 'off'),
      p.items[0],
      { ...clip('half.mp4', 'train'), segment: [0, 47] as [number, number] },
      difficult,
    ];
    const report = fit(inspectDataset(items).batch);
    const { rerender } = render(<TrainingPanel {...p} items={items} report={report} />);
    expect(screen.getByText(/Gewicht beim Lernen: 66,7 %/)).toBeVisible();
    expect(screen.getByText(/Gewicht beim Lernen: 33,3 %/)).toBeVisible();
    fireEvent.click(screen.getByText(/Abstimmung · .*je Messung/));
    const trials = screen.getByRole('table', { name: 'Vergleich auf Lernmaterial' });
    expect(within(trials).getAllByRole('row')).toHaveLength(4);
    expect(within(trials).getByText('Verwendet').closest('tr')).toHaveTextContent(
      String(report.regularization).replace('.', ',') + '×',
    );
    fireEvent.click(screen.getByText(/Prüfclips im Detail · 1 auffällig/));
    expect(screen.getByRole('table', { name: 'Fehler in Prüfclip 1' })).toBeVisible();
    const clipSelector = screen.getByRole('combobox', { name: 'Prüfclip' });
    expect(clipSelector).toHaveValue('0');
    expect(within(clipSelector).getAllByRole('option')).toHaveLength(2);
    fireEvent.change(clipSelector, { target: { value: '4' } });
    expect(p.choose).toHaveBeenCalledWith(4);
    rerender(<TrainingPanel {...p} items={items} report={report} selected={4} />);
    expect(clipSelector).toHaveDisplayValue(/Auffällig · difficult.mp4/);
    expect(screen.getByRole('table', { name: 'Fehler in Prüfclip 2' })).toBeVisible();
    expect(screen.getByText(/Mehr als 2,0 Punkte schlechter: Rundung, Zähne/)).toBeVisible();
    fireEvent.click(screen.getByText('Wie wird geprüft?'));
    expect(screen.getByRole('table', { name: 'Bewegung und Übereinstimmung' })).toBeVisible();
  });

  it('uses neutral filenames for the speech profile and its report', () => {
    const p = controls();
    const report = fit(inspectDataset(p.items).batch);
    const download = vi.spyOn(project, 'download').mockReturnValue({
      href: '',
      name: '',
      requested: true,
      release: () => {},
    });
    render(<TrainingPanel {...p} report={report} />);
    fireEvent.click(screen.getByText('Profile und Prüfbericht'));
    fireEvent.click(screen.getByRole('button', { name: 'Trainiertes Profil sichern' }));
    fireEvent.click(screen.getByRole('button', { name: 'Prüfbericht speichern' }));
    expect(download.mock.calls.map(([, name]) => name)).toEqual([
      'Avatar-Sprachtraining.bcvoice',
      'Avatar-Pruefbericht.json',
    ]);
  });

  it('previews the measured result before opt-in and can undo the local reset', async () => {
    const p = controls();
    const { rerender } = render(<TrainingPanel {...p} />);
    fireEvent.click(screen.getByRole('button', { name: 'Lokal trainieren' }));
    await waitFor(() => expect(p.finish).toHaveBeenCalledOnce());
    const report = p.finish.mock.calls[0][0];
    rerender(<TrainingPanel {...p} report={report} />);
    expect(screen.getByRole('table', { name: 'Fehler auf dem Prüfmaterial' })).toBeInTheDocument();
    expect(readSpeechModel()).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: 'In Master aktivieren' }));
    expect(readSpeechModel()).toEqual(report.model);
    fireEvent.click(screen.getByRole('button', { name: 'Auf Standard zurücksetzen' }));
    expect(readSpeechModel()).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: 'Voriges Profil wiederherstellen' }));
    expect(readSpeechModel()).toEqual(report.model);
    fireEvent.click(screen.getByRole('button', { name: 'Material bearbeiten' }));
    expect(p.edit).toHaveBeenCalledOnce();
  });

  it('shows rejected movements without offering activation when none pass', () => {
    const p = controls();
    for (const row of p.items[1].take.rows) row.target = [0.2, 0.2, 0.2, 0.2, 0.2, 0];
    const report = fit(inspectDataset(p.items).batch);
    render(<TrainingPanel {...p} report={report} />);
    expect(screen.getByText(/0 von 4 Bewegungen/)).toBeInTheDocument();
    const reasons = screen.getByText(/Zu wenige Messungen mit geschlossenen Lippen/);
    expect(reasons).toBeVisible();
    expect(reasons).toHaveTextContent(/Zu wenig Bewegung im Prüfmaterial/);
    expect(screen.queryByRole('button', { name: 'In Master aktivieren' })).not.toBeInTheDocument();
  });

  it('replays the exact marked PCM against Master and cancels an invalidated live comparison', async () => {
    const play = vi.fn<audio.PcmOutput['play']>();
    const cancel = vi.fn<() => void>();
    vi.spyOn(audio, 'createPcmOutput').mockReturnValue({
      prepare: async () => {},
      play,
      cancel,
      fail: vi.fn<audio.PcmOutput['fail']>(),
      stream: { subscribe: () => () => {} },
    });
    const pcm = new Int16Array(audio.OUTPUT_SAMPLE_RATE);
    const marks = [{ id: 21, sample: 40, length: 2400 }];
    const speech = vi.spyOn(voice, 'windowsSpeech').mockResolvedValue({ pcm, marks });
    const candidate = fit(inspectDataset(controls().items).batch).model;
    const active = { ...candidate, enabled: [true, false, false, false] };
    storeSpeechModel(active);
    await openVoicePreview(candidate);
    const reference = screen.getByRole('combobox', { name: 'Vergleichsprofil links' });
    expect(screen.getByTestId('avatar-Standard')).toHaveTextContent('standard');
    expect(screen.getByTestId('avatar-Trainiert')).toHaveTextContent(candidate.enabled.join(','));
    fireEvent.click(screen.getByRole('button', { name: 'Sprechen' }));
    await waitFor(() => expect(play).toHaveBeenCalledOnce());
    expect(reference).toBeDisabled();
    act(() => play.mock.calls[0][2]());
    expect(screen.getByText(/1,00 s · 1 Lautmarke · 1 für M, B oder P/)).toBeVisible();
    fireEvent.change(reference, { target: { value: 'master' } });
    expect(screen.getByTestId('avatar-Master-Profil')).toHaveTextContent(active.enabled.join(','));
    fireEvent.click(screen.getByRole('button', { name: 'Wiederholen' }));
    await waitFor(() => expect(play).toHaveBeenCalledTimes(2));
    expect(speech).toHaveBeenCalledOnce();
    expect(play.mock.calls[1][1]).toBe(pcm);
    expect(play.mock.calls[1][4]).toBe(marks);
    act(() => storeSpeechModel(candidate));
    expect(cancel).toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/Master-Profil hat sich geändert/);
    expect(reference).not.toBeInTheDocument();
    expect(screen.getByTestId('avatar-Standard')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Testsatz'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sprechen' }));
    await waitFor(() => expect(speech).toHaveBeenCalledTimes(2));
    expect(speech.mock.calls[1][1]).toContain('Anna');
  });

  it('retains the custom line between presets and cancels pending speech on request', async () => {
    const cancel = vi.fn<() => void>();
    vi.spyOn(audio, 'createPcmOutput').mockReturnValue({
      prepare: async () => {},
      play: vi.fn<audio.PcmOutput['play']>(),
      cancel,
      fail: vi.fn<audio.PcmOutput['fail']>(),
      stream: { subscribe: () => () => {} },
    });
    const speech = vi.spyOn(voice, 'windowsSpeech').mockImplementation(
      (_, __, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        }),
    );
    await openVoicePreview();
    const line = screen.getByRole('textbox', { name: 'Sprechtest mit Sarah' });
    fireEvent.change(line, { target: { value: '  Mein eigener Satz.  ' } });
    fireEvent.change(screen.getByLabelText('Testsatz'), { target: { value: '1' } });
    expect(line).not.toHaveValue('  Mein eigener Satz.  ');
    fireEvent.change(screen.getByLabelText('Testsatz'), { target: { value: '-1' } });
    expect(line).toHaveValue('  Mein eigener Satz.  ');
    expect(speech).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Sprechen' }));
    await waitFor(() => expect(speech).toHaveBeenCalledOnce());
    expect(speech.mock.calls[0][1]).toBe('Mein eigener Satz.');
    fireEvent.click(screen.getByRole('button', { name: 'Abbrechen' }));
    expect(speech.mock.calls[0][2].aborted).toBe(true);
    expect(cancel).toHaveBeenCalled();
    expect(line).toBeEnabled();
  });
});
