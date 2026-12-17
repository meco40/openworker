import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { TrainingPanel } from '@/modules/creator/TrainingPanel';
import { profileFile, readProfileFile } from '@/modules/creator/profileFiles';
import { download } from '@/modules/creator/project';
import { defaultTrainingSettings } from '@/modules/creator/training';
import {
  featureCount,
  outputs,
  readSpeechModel,
  speechKey,
  storeSpeechModel,
  type SpeechModel,
} from '@/modules/master/avatar/speechModel';

vi.mock('@/modules/creator/project', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/modules/creator/project')>()),
  download: vi.fn<typeof download>(),
}));

function profile(weight: number): SpeechModel {
  return {
    version: 1,
    enabled: [true, false, false, true],
    weights: outputs.map(() => Array<number>(featureCount).fill(weight)),
  };
}

function openArchive() {
  render(
    <TrainingPanel
      items={[]}
      settings={defaultTrainingSettings}
      setSettings={() => {}}
      selected={0}
      frame={0}
      trim={() => {}}
      choose={() => {}}
      add={() => {}}
      change={() => {}}
      finish={() => {
        throw Error('A profile import must never create a training result.');
      }}
      edit={() => {}}
    />,
  );
  fireEvent.click(screen.getByText('Sprachprofile'));
}

function select(file: File) {
  fireEvent.change(screen.getByLabelText('Sprachprofildatei'), { target: { files: [file] } });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  localStorage.removeItem(speechKey);
});

it('backs up the active profile and requires explicit activation before replacing it, with undo', async () => {
  const initial = profile(0.01);
  const external = profile(0.02);
  storeSpeechModel(initial);
  openArchive();
  fireEvent.click(screen.getByRole('button', { name: 'Master-Profil sichern' }));
  expect(download).toHaveBeenCalledOnce();
  const [backup, name] = vi.mocked(download).mock.calls[0];
  expect(name).toBe('Avatar-Master.bcvoice');
  expect(await readProfileFile(backup)).toEqual(initial);
  select(new File([profileFile(external)], 'Transfer.bcvoice'));
  const replace = await screen.findByRole('button', {
    name: 'Master-Profil durch Import ersetzen',
  });
  expect(screen.getByText(/Nicht mit deinen Aufnahmen geprüft/)).toBeVisible();
  expect(screen.queryByText('Prüfbericht speichern')).not.toBeInTheDocument();
  expect(readSpeechModel()).toEqual(initial);
  fireEvent.click(replace);
  expect(readSpeechModel()).toEqual(external);
  expect(screen.getByText(/Import stimmt mit dem aktiven/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Voriges Profil wiederherstellen' }));
  expect(readSpeechModel()).toEqual(initial);
  fireEvent.click(screen.getByRole('button', { name: 'Import schließen' }));
  expect(screen.queryByText('Transfer.bcvoice')).not.toBeInTheDocument();
  expect(readSpeechModel()).toEqual(initial);
});

it('rejects a bad replacement without restoring a stale in-flight profile or changing Master', async () => {
  const initial = profile(0.01);
  storeSpeechModel(initial);
  openArchive();
  const first = new File([profileFile(profile(0.03))], 'Old.bcvoice');
  const content = await first.text();
  let release!: (value: string) => void;
  vi.spyOn(first, 'text').mockReturnValue(
    new Promise<string>((resolve) => {
      release = resolve;
    }),
  );
  select(first);
  select(new File(['{}'], 'Wrong.bcvoice'));
  expect(await screen.findByRole('alert')).toHaveTextContent(/Keine gültige/);
  await act(async () => {
    release(content);
  });
  expect(screen.queryByText('Old.bcvoice')).not.toBeInTheDocument();
  expect(screen.queryByText(/durch Import ersetzen/)).not.toBeInTheDocument();
  expect(readSpeechModel()).toEqual(initial);
});

it('does not claim activation on a blocked storage write and allows retry', async () => {
  openArchive();
  const model = profile(0.02);
  const file = new File([profileFile(model)], 'Retry.bcvoice');
  select(file);
  const activate = await screen.findByRole('button', { name: 'Import in Master aktivieren' });
  expect(readSpeechModel()).toBeUndefined();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw Error('Blocked');
  });
  fireEvent.click(activate);
  expect(screen.getByRole('alert')).toHaveTextContent(/nicht im Browser gespeichert/);
  expect(screen.queryByText(/Import stimmt mit dem aktiven/)).not.toBeInTheDocument();
  expect(readSpeechModel()).toBeUndefined();
  fireEvent.click(activate);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(readSpeechModel()).toEqual(model);
});
