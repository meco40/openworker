import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { Viewer } from '@/modules/creator/Viewer';
import { CreatorPortrait } from '@/modules/creator/creatorContext';
import {
  defaultLayers,
  drawReference,
  faceAvailability,
  referenceRaster,
  referenceX,
  type ReferenceLayers,
} from '@/modules/creator/meshOverlayGeometry';
import type { Frame, Scan } from '@/modules/creator/scan';
import type { VideoMesh } from '@/modules/creator/videoTracking';
import { neutral } from '@/modules/master/avatar/corrections';
import { nativeCount, total } from '@/modules/master/training/surface';

const live = vi.hoisted(() => ({
  result: { status: 'idle' } as VideoMesh,
  enabled: false,
  strict: false,
  reacquire: vi.fn<() => void>(),
}));
vi.mock('@/modules/creator/useVideoMesh', () => ({
  useVideoMesh: (_video: unknown, enabled: boolean, _source: string, strict: boolean) => {
    live.enabled = enabled;
    live.strict = strict;
    return { ...(enabled ? live.result : { status: 'idle' }), reacquire: live.reacquire };
  },
}));
vi.mock('@/modules/master/components/MasterHybrid', () => ({
  default: ({ showMesh }: { showMesh: boolean }) => <i data-avatar-mesh={showMesh} />,
}));
vi.mock('@/modules/creator/Mesh', () => ({ FaceMesh: () => null }));

function sample(time = 0, offset = 0): Frame {
  return {
    time,
    face: Array.from({ length: nativeCount }, (_, i) => ({
      x: 0.1 + offset + i / 800,
      y: 0.2 + (i * i) / 400000,
      z: 0,
    })),
    body: Array.from({ length: 33 }, (_, i) => ({
      x: 0.2 + i / 100,
      y: 0.7 + i / 200,
      visibility: 1,
    })),
    outline: [
      [0.1, 0.3, 0.9],
      [0.12, 0.32, 0.87],
    ],
    extra: Array.from({ length: total - nativeCount }, (_, i) => [
      0.2 + i / 1200,
      0.3 + i / 1000,
      1,
    ]).flat(),
  };
}

function recorder() {
  const calls = {
    beginPath: vi.fn<() => void>(),
    clearRect: vi.fn<(x: number, y: number, w: number, h: number) => void>(),
    save: vi.fn<() => void>(),
    restore: vi.fn<() => void>(),
    setLineDash: vi.fn<(dash: number[]) => void>(),
    moveTo: vi.fn<(x: number, y: number) => void>(),
    lineTo: vi.fn<(x: number, y: number) => void>(),
    arc: vi.fn<(x: number, y: number, r: number, a: number, b: number) => void>(),
    fill: vi.fn<() => void>(),
    stroke: vi.fn<() => void>(),
  };
  return { calls, context: calls as unknown as CanvasRenderingContext2D };
}

it('draws real native edge subsets and diagnostic point layers, never all pairs', () => {
  const fixture = sample();
  const draw = (opts: Partial<ReferenceLayers>) => {
    const { calls, context } = recorder();
    drawReference(context, 640, 480, fixture, { ...defaultLayers, ...opts }, true);
    return calls;
  };
  const triangular = draw({ face: 'mesh' });
  const outline = draw({ face: 'contour' });
  const landmarks = draw({ face: 'points' });
  expect(outline.lineTo.mock.calls.length).toBeGreaterThan(80);
  expect(outline.lineTo.mock.calls.length).toBeLessThan(160);
  expect(triangular.lineTo.mock.calls.length).toBeGreaterThan(1200);
  expect(triangular.lineTo.mock.calls.length).toBeLessThan(1450);
  expect(
    new Set(
      triangular.lineTo.mock.calls.map((xy, i) => {
        const from = triangular.moveTo.mock.calls[i];
        return [from.join(','), xy.join(',')].sort().join(';');
      }),
    ).size,
  ).toBe(triangular.lineTo.mock.calls.length);
  expect(landmarks.lineTo).not.toHaveBeenCalled();
  expect(landmarks.arc).toHaveBeenCalledTimes(nativeCount + 15);
  expect(fixture.face[0]).toEqual({ x: 0.1, y: 0.2, z: 0 });
});

it('bounds raster size, mirrors the focus mathematically and ignores off-screen points', () => {
  expect(referenceRaster(3840, 2160)).toEqual([1800, 1013]);
  expect(referenceRaster(2160, 3840)).toEqual([1013, 1800]);
  expect(referenceX(0.23, true)).toBeCloseTo(0.77);
  expect(referenceX(0.23, false)).toBe(0.23);
  const fixture = sample();
  expect(faceAvailability(fixture)).toBe('inside');
  fixture.face[0] = { x: Infinity, y: 0.1 };
  fixture.face[42] = { x: 0.2, y: -0.02 };
  expect(faceAvailability(fixture)).toBe('partial');
  const { calls, context } = recorder();
  drawReference(context, 480, 640, fixture, { ...defaultLayers, face: 'points' }, true);
  expect(calls.arc).toHaveBeenCalledTimes(nativeCount - 2 + 15);
  expect(calls.arc.mock.calls.flat().every(Number.isFinite)).toBe(true);
  fixture.face.pop();
  expect(faceAvailability(fixture)).toBe('empty');
  calls.arc.mockClear();
  drawReference(context, 480, 640, fixture, defaultLayers, true);
  expect(calls.arc).not.toHaveBeenCalled();
});

it('only adds measured extras/body on indexed images and distinguishes an unmeasured neck guide', () => {
  const fixture = sample();
  const base = recorder();
  drawReference(base.context, 640, 480, fixture, defaultLayers, true);
  const layers = recorder();
  drawReference(layers.context, 640, 480, fixture, defaultLayers, false);
  expect(layers.calls.lineTo.mock.calls.length).toBeGreaterThan(
    base.calls.lineTo.mock.calls.length + 500,
  );
  expect(layers.calls.setLineDash.mock.calls.every(([dash]) => dash.length === 0)).toBe(true);
  const guide = recorder();
  const unmeasured = {
    ...fixture,
    neckGuide: true,
    extra: fixture.extra.map((n, i) => (i % 3 === 2 ? 0 : n)),
  };
  drawReference(
    guide.context,
    640,
    480,
    unmeasured,
    { ...defaultLayers, extras: false, body: false },
    false,
  );
  expect(guide.calls.setLineDash.mock.calls.some(([dash]) => dash.length > 0)).toBe(true);
  const clear = recorder();
  drawReference(clear.context, 640, 480, undefined, defaultLayers, true);
  expect(clear.calls.clearRect).toHaveBeenCalledWith(0, 0, 640, 480);
  expect(clear.calls.arc).not.toHaveBeenCalled();
});

const scan: Scan = {
  width: 640,
  height: 480,
  duration: 40,
  frames: [sample(0), sample(0.25), sample(0.5)],
  thumbnail: '',
};
function Review({ url = 'blob:first' }: { url?: string }) {
  const [index, select] = useState(0);
  return (
    <section aria-label="Test">
      <CreatorPortrait.Provider
        value={{
          file: new File(['test'], 'test.png'),
          sha256: 'a'.repeat(64),
          width: 512,
          height: 512,
          face: sample().face,
        }}
      >
        <Viewer key={url} scan={scan} index={index} select={select} url={url} profile={neutral} />
      </CreatorPortrait.Provider>
    </section>
  );
}
const status = () =>
  screen.getByRole('region', { name: 'Test' }).querySelector('output[data-status]');
const source = () => screen.getByLabelText<HTMLVideoElement>('Referenzvideo');
const canvas = () => source().parentElement?.querySelector('canvas');
const button = (name: string) => screen.getByRole('button', { name });
const presentation = (next: VideoMesh, rerender: ReturnType<typeof render>['rerender']) => {
  live.result = next;
  rerender(<Review />);
};
afterEach(() => {
  live.enabled = false;
  live.strict = false;
  live.result = { status: 'idle' };
  live.reacquire.mockReset();
  vi.restoreAllMocks();
});

it('turns on strict single-face tracking and never draws during ambiguous or interrupted states', () => {
  const { rerender } = render(<Review />);
  fireEvent.loadedData(source());
  expect(live.strict).toBe(false);
  fireEvent.click(screen.getByText('Messnetz & Spiegelung'));
  const option = screen.getByRole('checkbox', { name: 'Bei mehreren Gesichtern stoppen' });
  expect(option).not.toBeChecked();
  fireEvent.click(option);
  expect(option).toBeChecked();
  expect(live.strict).toBe(true);
  expect(option).toHaveAccessibleDescription(expect.stringContaining('keine Identitätsprüfung'));
  fireEvent.play(source());
  presentation({ status: 'tracking', frame: sample(0.1) }, rerender);
  expect(canvas()).not.toHaveAttribute('hidden');
  // Even an inconsistent result must not draw a frame when tracking is blocked.
  presentation({ status: 'ambiguous', frame: sample(0.15) }, rerender);
  expect(status()).toHaveTextContent('Mehrere Gesichter erkannt · Netz ausgeblendet');
  expect(canvas()).toHaveAttribute('hidden');
  expect(screen.queryByRole('button', { name: 'Neu erfassen' })).toBeNull();
  presentation({ status: 'interrupted', frame: sample(0.2) }, rerender);
  expect(status()).toHaveTextContent('Zuordnung unterbrochen · Netz ausgeblendet');
  expect(canvas()).toHaveAttribute('hidden');
  expect(button('Neu erfassen')).toHaveAccessibleDescription(
    'Zuordnung unterbrochen · Netz ausgeblendet',
  );
});

it('reacquires only on user action without seeking, and keeps focus on the live status', () => {
  const { rerender } = render(<Review />);
  const video = source();
  const pause = vi.spyOn(video, 'pause').mockImplementation(() => {});
  fireEvent.loadedData(video);
  fireEvent.play(video);
  video.currentTime = 0.21;
  presentation({ status: 'interrupted' }, rerender);
  expect(live.strict).toBe(false);
  const retry = button('Neu erfassen');
  act(() => retry.focus());
  fireEvent.click(retry);
  expect(live.reacquire).toHaveBeenCalledOnce();
  expect(pause).not.toHaveBeenCalled();
  expect(video.currentTime).toBe(0.21);
  expect(status()).toHaveFocus();
  presentation({ status: 'loading' }, rerender);
  expect(screen.queryByRole('button', { name: 'Neu erfassen' })).toBeNull();
  expect(status()).toHaveFocus();
  expect(canvas()).toHaveAttribute('hidden');
  presentation({ status: 'tracking', frame: sample(0.23) }, rerender);
  expect(canvas()).not.toHaveAttribute('hidden');
});

it('shows only fresh live frames during playback, never the saved face on a failed or missing result', () => {
  const { rerender } = render(<Review />);
  fireEvent.loadedData(source());
  expect(live.enabled).toBe(true);
  expect(status()).toHaveAttribute('data-status', 'indexed');
  expect(canvas()).not.toHaveAttribute('hidden');
  fireEvent.play(source());
  expect(status()).toHaveAttribute('data-status', 'waiting');
  expect(canvas()).toHaveAttribute('hidden');
  presentation({ status: 'tracking', frame: sample(0.1) }, rerender);
  expect(status()).toHaveTextContent('Live-Tracking · Gesicht im Bild');
  expect(canvas()).not.toHaveAttribute('hidden');
  presentation({ status: 'missing' }, rerender);
  expect(status()).toHaveTextContent('kein Gesicht erkannt');
  expect(canvas()).toHaveAttribute('hidden');
  presentation({ status: 'unsupported' }, rerender);
  expect(status()).toHaveTextContent('nicht verfügbar');
  expect(canvas()).toHaveAttribute('hidden');
  const network = screen.getByRole('switch', { name: 'Netz anzeigen' });
  fireEvent.click(network);
  expect(live.enabled).toBe(false);
  expect(status()).toBeNull();
  expect(canvas()).toBeNull();
  expect(document.querySelector('[data-avatar-mesh="false"]')).toBeInTheDocument();
});

it('keeps exact time on pause and EOF, then only seeks a saved frame on an explicit action', () => {
  render(<Review />);
  const video = source();
  vi.spyOn(video, 'pause').mockImplementation(() => {});
  fireEvent.loadedData(video);
  fireEvent.play(video);
  video.currentTime = 0.17;
  fireEvent.pause(video);
  expect(video.currentTime).toBe(0.17);
  expect(status()).toHaveAttribute('data-status', 'between');
  expect(canvas()).toHaveAttribute('hidden');
  fireEvent.click(button('Zur gespeicherten Messung'));
  expect(video.currentTime).toBe(0.25);
  expect(status()).toHaveAttribute('data-status', 'aligning');
  fireEvent.seeked(video);
  expect(status()).toHaveAttribute('data-status', 'indexed');
  expect(canvas()).not.toHaveAttribute('hidden');
  fireEvent.play(video);
  video.currentTime = 40;
  fireEvent.ended(video);
  expect(video.currentTime).toBe(40);
  expect(status()).toHaveAttribute('data-status', 'between');
  fireEvent.click(button('Zur gespeicherten Messung'));
  expect(video.currentTime).toBe(0.5);
});

it('mirrors the media and mesh together, and scopes diagnostic controls to the reference tab', () => {
  const { rerender } = render(<Review />);
  fireEvent.loadedData(source());
  const controls = screen.getByText('Messnetz & Spiegelung').parentElement!;
  const details = within(controls);
  const rawTime = source().currentTime;
  fireEvent.click(details.getByLabelText('Referenz spiegeln'));
  expect(source().parentElement).toHaveAttribute('data-reference-mirrored', 'true');
  expect(canvas()?.parentElement).toBe(source().parentElement);
  expect(source().parentElement?.style.transform).toBe('scaleX(-1)');
  expect(source().currentTime).toBe(rawTime);
  expect(
    document.querySelector('[data-side="after"]')?.querySelector('[data-avatar-mesh=true]'),
  ).toBeInTheDocument();
  expect(
    document.querySelector('[data-side="after"]')?.querySelector('[data-reference-mirrored]'),
  ).toBeNull();
  fireEvent.change(details.getByLabelText('Gesichtsdetails'), { target: { value: 'contour' } });
  expect(details.getByLabelText('Gesichtsdetails')).toHaveValue('contour');
  fireEvent.change(details.getByRole('slider', { name: 'Deckkraft des Messnetzes' }), {
    target: { value: '35' },
  });
  expect(details.getByText('35 %')).toBeInTheDocument();
  fireEvent.play(source());
  expect(details.getByLabelText('Halsnetz')).toBeDisabled();
  fireEvent.click(button('3D-Netz'));
  expect(status()).toBeNull();
  expect(live.enabled).toBe(false);
  expect(screen.queryByText('Messnetz & Spiegelung')).not.toBeInTheDocument();
  act(() => {
    rerender(<Review url="blob:second" />);
  });
  expect(status()).toHaveAttribute('data-status', 'aligning');
  expect(canvas()).toHaveAttribute('hidden');
  expect(source().parentElement).toHaveAttribute('data-reference-mirrored', 'false');
});
