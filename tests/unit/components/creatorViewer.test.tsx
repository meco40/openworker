import { fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import { Viewer } from '@/modules/creator/Viewer';
import { neutral } from '@/modules/master/avatar/corrections';
import { featureCount, outputs, type SpeechModel } from '@/modules/master/avatar/speechModel';
import type { Scan } from '@/modules/creator/scan';

vi.mock('@/modules/master/components/MasterHybrid', () => ({ default: () => null }));
vi.mock('@/modules/creator/Mesh', () => ({ Overlay: () => null, FaceMesh: () => null }));

it('keeps the trace, timeline and audio in sync while moving the A/B divider', () => {
  const model: SpeechModel = {
    version: 1,
    weights: outputs.map(() => Array(featureCount).fill(0)),
    enabled: [false, true, false, false],
  };
  const frames = [0, 0.125].map((time) => ({
    time,
    face: [],
    body: [],
    extra: [],
    outline: [],
  }));
  const rows = frames.map((_, i) => ({
    feature: { x: Array(featureCount).fill(0), gate: 1 },
    baseline: [0, 0, 0, 0, 0, 0],
    target: i ? [0, 0.35, 0, 0, 0, 0] : undefined,
  }));
  const scan: Scan = {
    width: 640,
    height: 480,
    duration: 0.25,
    frames,
    thumbnail: '',
    take: { hash: 'fixture', rows, valid: 1 },
  };
  function Preview() {
    const [index, select] = useState(0);
    return (
      <Viewer
        scan={scan}
        index={index}
        select={select}
        url="blob:fixture"
        model={model}
        profile={neutral}
      />
    );
  }
  render(<Preview />);
  const video = screen.getByLabelText<HTMLVideoElement>('Referenzvideo');
  const pause = vi.spyOn(video, 'pause').mockImplementation(() => {});
  const trace = screen.getByRole('slider', { name: 'Zur Messung in der Kurve springen' });
  const timeline = screen.getByRole('slider', { name: 'Zeitleiste' });
  expect(screen.getByLabelText('Bewegungskurve')).toHaveValue('1');
  expect(trace).toHaveAttribute('aria-valuetext', expect.stringContaining('Messung –'));
  fireEvent.change(screen.getByLabelText('Wiedergabegeschwindigkeit'), {
    target: { value: '0.5' },
  });
  fireEvent.change(trace, { target: { value: '1' } });
  expect(pause).toHaveBeenCalledOnce();
  expect(video.currentTime).toBe(0.125);
  expect(timeline).toHaveValue('1');
  expect(trace).toHaveAttribute('aria-valuetext', expect.stringContaining('Messung 0,35'));
  fireEvent.click(screen.getByRole('button', { name: 'Vorher / Nachher' }));
  fireEvent.click(screen.getByRole('button', { name: 'Trennlinie' }));
  const divider = screen.getByRole('slider', { name: 'Vorher und nachher vergleichen' });
  fireEvent.change(divider, { target: { value: '23' } });
  expect(divider).toHaveAttribute('aria-valuetext', 'Standard 23 %, Trainiert 77 %');
  expect(video.playbackRate).toBe(0.5);
  expect(video.currentTime).toBe(0.125);
  fireEvent.change(timeline, { target: { value: '0' } });
  expect(trace).toHaveValue('0');
  expect(video.currentTime).toBe(0);
});

function review({
  model = true,
  segment = [1, 6],
}: { model?: boolean; segment?: [number, number] } = {}) {
  const profile: SpeechModel = {
    version: 1,
    weights: [0, 0.1, 0, 0.2].map((bias) => [bias, ...Array(featureCount - 1).fill(0)]),
    enabled: [false, true, false, true],
  };
  const rows = [[1, 1], [0.2, 0.3], [], [], [0.65, 0.3], [], [0.3, 0.95], [1, 1]].map(
    ([round, width], i) => ({
      target: round === undefined ? undefined : [0.2, round, 0, 0, width, 0],
      excluded:
        round === undefined
          ? i === 5
            ? 'Zu leise oder ohne Ton'
            : 'Kopf zu weit gedreht'
          : undefined,
      baseline: [0.2, 0.2, 0, 0, 0.3, 0],
      feature: { x: [1, ...Array(featureCount - 1).fill(0)], gate: 1 },
    }),
  );
  const frames = rows.map((_, i) => ({
    time: i / 10,
    yaw: i === 2 ? 40 : 0,
    face: Array.from({ length: 478 }, (_, j) => ({ x: j === 291 ? 0.6 : 0.5, y: 0.5, z: 0 })),
    body: [],
    extra: [],
    outline: [],
  }));
  const scan: Scan = {
    width: 3840,
    height: 2160,
    duration: 0.8,
    thumbnail: '',
    frames,
    analysis: { accelerated: true, width: 1920, height: 1080, elapsedMs: 100 },
    take: { hash: 'fixture', valid: 5, rows },
  };
  function Preview() {
    const [index, select] = useState(1);
    return (
      <Viewer
        scan={scan}
        index={index}
        select={select}
        url="blob:fixture"
        model={model ? profile : undefined}
        segment={segment}
        profile={neutral}
      />
    );
  }
  render(<Preview />);
  const video = screen.getByLabelText<HTMLVideoElement>('Referenzvideo');
  vi.spyOn(video, 'pause').mockImplementation(() => {});
  return { video, chart: within(screen.getByRole('region', { name: 'Bewegungsverlauf' })) };
}

it('steps through excluded runs inside the learning segment and explains the actual rejection', () => {
  const { video, chart } = review();
  expect(chart.getByText('3 / 6')).toBeInTheDocument();
  expect(chart.getByText('Mundbreite 192 px')).toBeInTheDocument();
  const gap = chart.getByRole('button', { name: /Nächste Lücke/ });
  fireEvent.click(gap);
  expect(video.currentTime).toBe(0.2);
  expect(chart.getByText('Kopf zu weit gedreht')).toBeInTheDocument();
  expect(chart.getByText('Drehung 40°')).toBeInTheDocument();
  expect(chart.getByRole('slider')).toHaveAttribute(
    'aria-valuetext',
    expect.stringContaining('Messung –'),
  );
  fireEvent.click(gap);
  expect(video.currentTime).toBe(0.5);
  expect(chart.getByText('Zu leise oder ohne Ton')).toBeInTheDocument();
  fireEvent.click(gap);
  expect(video.currentTime).toBe(0.2);
  fireEvent.change(chart.getByRole('slider'), { target: { value: '0' } });
  expect(chart.getByText('Außerhalb des Lernbereichs')).toBeInTheDocument();
});

it('inspects actual channel peaks without moving A/B or including trimmed rows', () => {
  const { video, chart } = review();
  fireEvent.click(screen.getByRole('button', { name: 'Vorher / Nachher' }));
  fireEvent.click(screen.getByRole('button', { name: 'Trennlinie' }));
  const divider = screen.getByRole('slider', { name: 'Vorher und nachher vergleichen' });
  fireEvent.change(divider, { target: { value: '31' } });
  const peak = chart.getByRole('button', { name: /maximalen Fehler für Rundung/ });
  expect(peak).toHaveTextContent('0,55');
  fireEvent.click(peak);
  expect(video.currentTime).toBe(0.4);
  expect(divider).toHaveValue('31');
  const standard = chart.getByRole('button', { name: 'Standard in der Kurve' });
  const graph = chart.getByRole('slider').parentElement!;
  const traceCount = () => graph.querySelectorAll('path[stroke]').length;
  expect(traceCount()).toBe(3);
  fireEvent.click(standard);
  expect(standard).toHaveAttribute('aria-pressed', 'false');
  expect(traceCount()).toBe(2);
  expect(video.currentTime).toBe(0.4);
  fireEvent.change(chart.getByLabelText('Bewegungskurve'), { target: { value: '3' } });
  const width = chart.getByRole('button', { name: /maximalen Fehler für Breite/ });
  expect(width).toHaveTextContent('0,75');
  fireEvent.click(width);
  expect(video.currentTime).toBe(0.6);
  fireEvent.change(chart.getByLabelText('Bewegungskurve'), { target: { value: '0' } });
  expect(chart.queryByRole('button', { name: 'Profil in der Kurve' })).toBeNull();
  expect(traceCount()).toBe(1);
  fireEvent.change(chart.getByRole('slider'), { target: { value: '1' } });
  fireEvent.click(screen.getByRole('button', { name: /Größte Abweichung/ }));
  expect(video.currentTime).toBe(0.6);
});

it('offers a standard-only trace before training and never invents measured values in gaps', () => {
  const { video, chart } = review({ model: false });
  expect(chart.queryByRole('slider')).toBeNull();
  fireEvent.click(chart.getByRole('button', { name: /Kurven/ }));
  fireEvent.change(chart.getByLabelText('Bewegungskurve'), { target: { value: '1' } });
  expect(chart.queryByRole('button', { name: 'Profil in der Kurve' })).toBeNull();
  const peak = chart.getByRole('button', { name: /maximalen Fehler für Rundung/ });
  expect(peak).toHaveTextContent('0,45');
  fireEvent.click(peak);
  expect(video.currentTime).toBe(0.4);
});

it('does not offer error navigation or profile playback on an entirely rejected segment', () => {
  const { chart } = review({ segment: [2, 3] });
  expect(chart.getByText('0 / 2')).toBeInTheDocument();
  expect(chart.queryByRole('slider')).toBeNull();
  expect(screen.queryByRole('button', { name: /Größte Abweichung/ })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Mund aus Ton' })).toBeNull();
});
