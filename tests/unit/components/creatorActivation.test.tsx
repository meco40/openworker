import type { ComponentProps } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import Creator from '@/modules/creator/Creator';
import { TrainingPanel } from '@/modules/creator/TrainingPanel';
import { profileFile } from '@/modules/creator/profileFiles';
import { defaultTrainingSettings, type Example } from '@/modules/creator/training';
import {
  featureCount,
  outputs,
  readSpeechModel,
  speechKey,
  storeSpeechModel,
  type SpeechModel,
} from '@/modules/master/avatar/speechModel';

vi.mock('@/modules/creator/Viewer', () => ({ Viewer: () => null }));
vi.mock('@/modules/creator/Mesh', () => ({ faceObj: vi.fn<() => Blob>() }));

const profile = (weight: number): SpeechModel => ({
  version: 1,
  enabled: [true, false, false, true],
  weights: outputs.map(() => Array<number>(featureCount).fill(weight)),
});
const button = (name: string) => screen.getByRole('button', { name });
const restore = 'Voriges Profil wiederherstellen';
const undoActivation = 'Aktivierung rückgängig machen';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.removeItem(speechKey);
});

async function activate(before?: SpeechModel) {
  vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
  storeSpeechModel(before);
  const view = render(<Creator />);
  fireEvent.click(button('Sprachtraining'));
  fireEvent.click(screen.getByText('Sprachprofile'));
  const model = profile(0.02);
  const file = new File([profileFile(model)], 'Test.bcvoice');
  fireEvent.change(screen.getByLabelText('Sprachprofildatei'), { target: { files: [file] } });
  const name = before ? 'Master-Profil durch Import ersetzen' : 'Import in Master aktivieren';
  fireEvent.click(await screen.findByRole('button', { name }));
  expect(readSpeechModel()).toEqual(model);
  return view;
}

it('keeps the previous Master profile across corrections and temporary navigation away', async () => {
  const before = profile(0.01);
  const { rerender } = await activate(before);
  expect(button(restore)).toBeEnabled();
  fireEvent.click(button('Korrekturen'));
  fireEvent.click(button('Sprachtraining'));
  expect(screen.queryByRole('button', { name: restore })).toBeInTheDocument();
  rerender(<Creator active={false} />);
  rerender(<Creator active />);
  fireEvent.click(button(restore));
  expect(readSpeechModel()).toEqual(before);
  expect(screen.queryByRole('button', { name: restore })).not.toBeInTheDocument();
});

it('can undo an initial activation back to the standard, then reverse that reset', async () => {
  await activate();
  fireEvent.click(button('Korrekturen'));
  fireEvent.click(button('Sprachtraining'));
  const reset = button('Auf Standard zurücksetzen');
  expect(reset).toHaveAccessibleDescription(undoActivation);
  fireEvent.click(reset);
  expect(readSpeechModel()).toBeUndefined();
  fireEvent.click(button(restore));
  expect(readSpeechModel()).toEqual(profile(0.02));
});

it('never overwrites a newer profile, even before its storage event arrives', async () => {
  await activate(profile(0.01));
  const changed = profile(0.03);
  localStorage.setItem(speechKey, JSON.stringify(changed));
  fireEvent.click(button(restore));
  expect(readSpeechModel()).toEqual(changed);
  expect(screen.queryByRole('button', { name: restore })).not.toBeInTheDocument();
  expect(screen.getByRole('alert')).toHaveTextContent(/Master-Profil hat sich geändert/);
});

it('invalidates undo on a profile change while the training tab is closed', async () => {
  await activate(profile(0.01));
  fireEvent.click(button('Korrekturen'));
  const changed = profile(0.03);
  act(() => storeSpeechModel(changed));
  fireEvent.click(button('Sprachtraining'));
  expect(screen.queryByRole('button', { name: restore })).not.toBeInTheDocument();
  expect(readSpeechModel()).toEqual(changed);
});

it('protects an external activation after a reset and preserves undo on a failed write', async () => {
  await activate(profile(0.01));
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw Error('Storage blocked');
  });
  fireEvent.click(button(restore));
  expect(readSpeechModel()).toEqual(profile(0.02));
  expect(button(restore)).toBeEnabled();
  fireEvent.click(button('Auf Standard zurücksetzen'));
  expect(readSpeechModel()).toBeUndefined();
  const changed = profile(0.03);
  localStorage.setItem(speechKey, JSON.stringify(changed));
  fireEvent.click(button(restore));
  expect(readSpeechModel()).toEqual(changed);
  expect(screen.queryByRole('button', { name: restore })).not.toBeInTheDocument();
});

function clip(name: string, role: 'train' | 'test') {
  const rows: Example[] = Array.from({ length: 60 }, (_, i) => {
    const v = i % 2;
    const x = Array<number>(featureCount).fill(0);
    x[0] = 1;
    x[1] = v * 2;
    return {
      feature: { x, gate: 1 },
      target: [v * 0.7, v * 0.55, v * 0.72, 0, v * 0.45, 0],
      baseline: [v * 0.35, 0, 0, 0, 0, 0],
    };
  });
  return { url: name, file: new File(['mock'], name), role, take: { hash: name, rows, valid: 60 } };
}

function queued(comparison?: ComponentProps<typeof TrainingPanel>['comparison']) {
  vi.useFakeTimers();
  const items = [clip('a.webm', 'train'), clip('b.webm', 'test')];
  const props = {
    comparison,
    settings: defaultTrainingSettings,
    items,
    selected: 0,
    frame: 0,
    setSettings: () => {},
    trim: () => {},
    choose: () => {},
    add: () => {},
    change: () => {},
    edit: () => {},
    finish: vi.fn<ComponentProps<typeof TrainingPanel>['finish']>(),
  } satisfies ComponentProps<typeof TrainingPanel>;
  const { rerender } = render(<TrainingPanel {...props} />);
  fireEvent.click(button('Lokal trainieren'));
  expect(button('Trainiere und prüfe …')).toBeDisabled();
  return { props, rerender, items };
}

it('keeps a queued fit through an image scan and selection change without changing training data', () => {
  const { props, items, rerender } = queued();
  const image = { url: 'c', file: new File(['photo'], 'c.png') };
  rerender(
    <TrainingPanel
      {...props}
      items={[...items.map((item) => ({ ...item })), image]}
      selected={2}
    />,
  );
  act(() => {
    vi.runOnlyPendingTimers();
  });
  expect(props.finish).toHaveBeenCalledOnce();
});

it('cancels the queued fit when another clip replaces measurements with the same count', () => {
  const { props, items, rerender } = queued();
  rerender(<TrainingPanel {...props} items={[items[0], clip('new.webm', 'test')]} />);
  act(() => {
    vi.runOnlyPendingTimers();
  });
  expect(props.finish).not.toHaveBeenCalled();
});

it.each([true, false])(
  'checks the clip split again before recipe replay (changed: %s)',
  (changed) => {
    const pin = vi.fn<() => void>();
    const { props, items, rerender } = queued({
      reference: { name: 'Kontrolle', settings: { regularization: 4, weighting: 'clips' } },
      pin,
      restore: () => {},
    });
    act(() => {
      vi.runOnlyPendingTimers();
    });
    expect(button('Prüfe Referenz …')).toBeDisabled();
    rerender(
      <TrainingPanel
        {...props}
        items={[{ ...items[0], segment: changed ? [1, 59] : undefined }, items[1]]}
        selected={1}
      />,
    );
    act(() => {
      vi.runOnlyPendingTimers();
    });
    expect(pin).toHaveBeenCalledTimes(changed ? 0 : 1);
    expect(props.finish).toHaveBeenCalledTimes(changed ? 0 : 1);
    if (changed) expect(screen.getByRole('alert')).toHaveTextContent(/erneut starten/);
  },
);
