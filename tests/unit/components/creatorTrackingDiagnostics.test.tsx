import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import { ClipDiagnostics, inspectClip } from '@/modules/creator/ClipDiagnostics';
import type { Frame, Scan } from '@/modules/creator/scan';
import { Viewer } from '@/modules/creator/Viewer';
import { neutral } from '@/modules/master/avatar/corrections';
import type { LivePose } from '@/modules/master/training/liveMotion';

vi.mock('@/modules/master/components/MasterHybrid', () => ({ default: () => null }));
vi.mock('@/modules/creator/Mesh', () => ({ FaceMesh: () => null }));

const facePose: LivePose = {
  surface: new Float32Array(),
  time: 0,
  angles: [0, 0, 0],
  lips: [0, 0, 0, 0, 0, 0],
  gaze: [0, 0, 0, 0],
  expression: [0, 0, 0, 0],
  lids: [0, 0],
  asymmetry: [0, 0],
  offset: [0, 0, 0],
  mouth: [0, 0, 0, 0],
};

function inspectTrackingFixture() {
  const frames: Frame[] = (['acquired', 'missing', 'cut'] as const).map((tracking, i) => ({
    time: i / 6,
    face: [],
    body: [],
    outline: [],
    extra: [],
    tracking,
    pose: tracking === 'missing' ? undefined : facePose,
    shoulders: tracking === 'missing' ? [0, 0] : undefined,
  }));
  const rows = frames.map((frame, i) => ({
    target: frame.pose?.lips,
    excluded: i === 1 ? 'Keine stabile Gesichtsmessung' : undefined,
    baseline: facePose.lips,
    feature: { x: [], gate: 1 },
  }));
  return { frames, take: { hash: 'fixture', rows, valid: 2 } };
}

it('reports the exact selected measurement at both trace boundaries and the missing sample between', () => {
  const { frames, take } = inspectTrackingFixture();
  const clip = inspectClip(take);
  function Preview() {
    const [index, seek] = useState(0);
    return (
      <ClipDiagnostics
        clip={clip}
        index={index}
        seek={seek}
        frame={frames[index]}
        width={640}
        recorded={false}
      />
    );
  }
  render(<Preview />);
  fireEvent.click(screen.getByRole('button', { name: 'Kurven +' }));
  const trace = screen.getByRole('slider', { name: 'Zur Messung in der Kurve springen' });
  expect(trace).toHaveValue('0');
  expect(screen.getByText('Clipmessung 1 · Kopfpose gemessen · Schultern fehlen')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Zur Lücke' }));
  expect(trace).toHaveValue('1');
  expect(trace).toHaveAttribute(
    'aria-valuetext',
    expect.stringContaining('Kopfpose fehlt · Schultern gemessen'),
  );
  expect(screen.getByText('Keine stabile Gesichtsmessung')).toBeVisible();
  fireEvent.change(trace, { target: { value: '2' } });
  expect(trace).toHaveValue('2');
  expect(
    screen.getByText(
      'Clipmessung 3 · Kopfpose gemessen · Schultern fehlen · Tracker neu gestartet',
    ),
  ).toBeVisible();
  expect(screen.queryByText('Keine stabile Gesichtsmessung')).not.toBeInTheDocument();
});

it('keeps the paused picture between measurements and separates the indexed diagnostic from the reference overlay', () => {
  const { frames, take } = inspectTrackingFixture();
  const scan: Scan = { frames, take, width: 640, height: 480, duration: 0.45, thumbnail: '' };
  function Preview() {
    const [index, select] = useState(0);
    return (
      <Viewer scan={scan} index={index} select={select} url="blob:fixture" profile={neutral} />
    );
  }
  render(<Preview />);
  const video = screen.getByLabelText<HTMLVideoElement>('Referenzvideo');
  const pause = vi.spyOn(video, 'pause').mockImplementation(() => {});
  try {
    fireEvent.loadedData(video);
    expect(screen.getByText(/Gespeicherte Messung ·/)).toBeVisible();
    video.currentTime = 0.135;
    fireEvent.pause(video);
    expect(video.currentTime).toBe(0.135);
    expect(screen.getByText(/kein gespeicherter Messpunkt an dieser Stelle/)).toBeVisible();
    expect(screen.getByText('Clipmessung 1 · Kopfpose gemessen · Schultern fehlen')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Zur gespeicherten Messung' }));
    expect(video.currentTime).toBeCloseTo(1 / 6);
    fireEvent.seeked(video);
    expect(screen.getByText(/Gespeicherte Messung ·/)).toBeVisible();
    expect(screen.getByText('Clipmessung 2 · Kopfpose fehlt · Schultern gemessen')).toBeVisible();
  } finally {
    pause.mockRestore();
  }
});
