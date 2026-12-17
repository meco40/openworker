import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import { AvatarLearningExclusions } from '@/modules/creator/AvatarLearningExclusions';
import { SegmentMarkers } from '@/modules/creator/AvatarSegmentMarkers';
import {
  datasetAnnotationLimit,
  type AvatarAnnotation,
  type AvatarExclusion,
} from '@/modules/creator/avatarDatasetFormat';

const file = new File([], 'clip.mp4');
const button = (name: string) => screen.getByRole('button', { name });
const change = (name: string, value: number | string) =>
  fireEvent.change(screen.getByLabelText(name), { target: { value } });
const undo = 'Letzte Änderung an Zeitmarken rückgängig';

function player() {
  const current = document.createElement('video');
  Object.defineProperty(current, 'readyState', { value: 2 });
  return { current };
}

it('selects a precise interval, seeks, edits a cue and undoes add, edit and removal', async () => {
  const video = player();
  function Markers() {
    const [entries, update] = useState<AvatarAnnotation[]>([]);
    return (
      <SegmentMarkers
        file={file}
        entries={entries}
        durationUs={5e6}
        disabled={false}
        activeVideo={video}
        update={update}
      />
    );
  }
  render(<Markers />);
  fireEvent.click(screen.getByText('Abschnitte markieren · 0'));
  await screen.findByLabelText('Markierung · Start');
  function add() {
    change('Markierung · Start', 500001);
    change('Markierung · Ende', 1500000);
    expect(screen.getByLabelText('Start (s)')).toHaveValue(0.500001);
    expect(video.current.currentTime).toBe(1.5);
    fireEvent.click(button('Markierung hinzufügen'));
  }
  add();
  fireEvent.click(button(undo));
  expect(screen.queryByRole('list')).toBeNull();
  add();
  const original = 'Zeitleiste · Sprechen · 0,500001 bis 1,5 s';
  fireEvent.click(button(original));
  expect(video.current.currentTime).toBe(0.500001);
  change('Kategorie', 'eyes');
  change('Markierung · Ende', 2000000);
  fireEvent.click(button('Änderung übernehmen'));
  expect(button('Zeitleiste · Blinzeln · 0,500001 bis 2 s')).toBeVisible();
  expect(screen.getAllByRole('listitem')).toHaveLength(1);
  fireEvent.click(button(undo));
  expect(button(original)).toBeVisible();
  fireEvent.click(button('Markierung entfernen: Sprechen 0,500001 s'));
  expect(screen.queryByRole('list')).toBeNull();
  fireEvent.click(button(undo));
  expect(button(original)).toBeVisible();
});

it('keeps overlapping cues selectable at the limit and blocks duplicates while editing', async () => {
  const entries = Array.from({ length: datasetAnnotationLimit }, (_, i): AvatarAnnotation => ({
    category: 'mouth',
    cue: 'speech',
    startUs: i * 10000,
    endUs: (i + 2) * 10000,
  }));
  const update = vi.fn<(next: AvatarAnnotation[]) => void>();
  render(
    <SegmentMarkers
      file={file}
      entries={entries}
      durationUs={5e6}
      disabled={false}
      activeVideo={player()}
      update={update}
    />,
  );
  fireEvent.click(screen.getByText('Abschnitte markieren · ' + datasetAnnotationLimit));
  const first = await screen.findByLabelText('Zeitleiste · Sprechen · 0 bis 0,02 s');
  const second = screen.getByLabelText('Zeitleiste · Sprechen · 0,01 bis 0,03 s');
  expect(first.style.top).not.toBe(second.style.top);
  fireEvent.click(first);
  change('Start (s)', 0.01);
  change('Ende (s)', 0.03);
  expect(screen.getByText('Diese Markierung ist schon vorhanden.')).toBeVisible();
  expect(screen.getByText('Änderung übernehmen')).toBeDisabled();
  change('Markierung · Ende', 40000);
  expect(screen.getByText('Änderung übernehmen')).toBeEnabled();
  fireEvent.click(screen.getByText('Bearbeitung abbrechen'));
  expect(update).not.toHaveBeenCalled();
});

it('applies exclusion bounds and overlap rules to the timeline and uses the existing undo', async () => {
  const update = vi.fn<(next: readonly AvatarExclusion[]) => void>();
  const revert = vi.fn<() => void>();
  const video = player();
  render(
    <AvatarLearningExclusions
      name={file.name}
      durationUs={5e6}
      train
      validation={false}
      entries={[
        { startUs: 0, endUs: 1e6 },
        { startUs: 3e6, endUs: 5e6 },
      ]}
      disabled={false}
      canUndo
      update={update}
      undo={revert}
      video={video}
    />,
  );
  fireEvent.click(screen.getByText('Vom Lernen ausschließen · 2'));
  fireEvent.click(await screen.findByLabelText('Zeitleiste · Lernausschluss · 3 bis 5 s'));
  expect(video.current.currentTime).toBe(3);
  change('Lernausschluss · Start', 500000);
  expect(button('Änderung übernehmen')).toBeDisabled();
  expect(screen.getByText('Bereiche dürfen sich nicht überschneiden.')).toBeVisible();
  change('Lernausschluss · Start', 1e6);
  expect(button('Änderung übernehmen')).toBeDisabled();
  expect(screen.getByText('Ein Teil des Clips muss zum Lernen übrig bleiben.')).toBeVisible();
  change('Lernausschluss · Ende', 4e6);
  fireEvent.click(button('Änderung übernehmen'));
  expect(update).toHaveBeenCalledWith([
    { startUs: 0, endUs: 1e6 },
    { startUs: 1e6, endUs: 4e6 },
  ]);
  fireEvent.click(button('Letzte Lernkorrektur rückgängig'));
  expect(revert).toHaveBeenCalledOnce();
});

it('locks the timeline during work and leaves validation clips intact', async () => {
  const props = {
    name: file.name,
    durationUs: 5e6,
    entries: [],
    canUndo: false,
    update: vi.fn<(next: readonly AvatarExclusion[]) => void>(),
    undo: vi.fn<() => void>(),
    video: player(),
  };
  const { rerender } = render(
    <AvatarLearningExclusions {...props} train validation={false} disabled />,
  );
  fireEvent.click(screen.getByText('Vom Lernen ausschließen · 0'));
  expect(await screen.findByLabelText('Lernausschluss · Start')).toBeDisabled();
  expect(screen.getByLabelText('Lernausschluss · Ende')).toBeDisabled();
  rerender(<AvatarLearningExclusions {...props} train={false} validation disabled={false} />);
  expect(screen.queryByRole('slider')).toBeNull();
  expect(screen.getByText('Validierungsaufnahmen bleiben vollständig.')).toBeVisible();
});
