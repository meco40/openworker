import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Viewer } from '@/modules/creator/Viewer';
import { CreatorPortrait } from '@/modules/creator/creatorContext';
import { summarizeDraws } from '@/modules/creator/drawTiming';
import type { Scan } from '@/modules/creator/scan';
import { neutral } from '@/modules/master/avatar/corrections';

// Exercise the real Viewer and MasterHybrid loop. Only the WebGL driver and
// assets are simulated; no fetch leaves this test and no media is needed.
const renderer = vi.hoisted(() => ({ now: 0, submitted: true, create: vi.fn<() => void>() }));
vi.mock('@/modules/creator/Mesh', () => ({ Overlay: () => null, FaceMesh: () => null }));
vi.mock('@/modules/master/avatar/portraitRenderer', () => ({
  createPersonalRenderer: (canvas: HTMLCanvasElement) => {
    renderer.create();
    const before = !!canvas.closest('[data-side="before"]');
    canvas.width = before ? 512 : 1024;
    canvas.height = before ? 672 : 1344;
    return {
      dispose: () => {},
      render: () => {
        renderer.now += before ? 2 : 4;
        return renderer.submitted;
      },
    };
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function start() {
  fireEvent.click(screen.getByRole('button', { name: 'Messung starten' }));
}

async function preview({ dual = false, frozen = false } = {}) {
  renderer.now = 100;
  renderer.submitted = true;
  renderer.create.mockClear();
  const callbacks = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => {
    callbacks.set(++id, fn);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (key: number) => callbacks.delete(key));
  const portrait = {
    file: new File(['fixture'], 'Avatar.png', { type: 'image/png' }),
    sha256: 'a'.repeat(64),
    width: 512,
    height: 512,
    face: [],
  };
  vi.stubGlobal('fetch', vi.fn());
  vi.stubGlobal('createImageBitmap', async () => ({ width: 512, height: 512, close: () => {} }));
  vi.spyOn(performance, 'now').mockImplementation(() => renderer.now);
  const pose = {
    time: Infinity,
    surface: new Float32Array(),
    angles: [0, 0, 0],
    gaze: [],
    lids: [],
    mouth: [],
    lips: [],
    offset: [],
    expression: [],
    asymmetry: [],
  };
  const scan: Scan = {
    width: 640,
    height: 480,
    duration: 2,
    thumbnail: '',
    frames: [0, 1].map((time) => ({
      time,
      face: [],
      body: [],
      extra: [],
      outline: [],
      pose: frozen ? pose : undefined,
    })),
  };
  await act(async () => {
    render(
      <CreatorPortrait.Provider value={portrait}>
        <Viewer
          url="blob:fixture"
          scan={scan}
          index={0}
          select={vi.fn<(i: number) => void>()}
          profile={neutral}
        />
      </CreatorPortrait.Provider>,
    );
  });
  if (dual) {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Vorher / Nachher' }));
    });
  }
  const video = screen.getByLabelText<HTMLVideoElement>('Referenzvideo');
  const tick = () => {
    const at = (renderer.now += 40);
    act(() => {
      // RAF callbacks can queue themselves for the next tick.
      const queue = [...callbacks.values()];
      callbacks.clear();
      for (const fn of queue) fn(at);
    });
  };
  tick();
  fireEvent.click(screen.getByText('Vorschau messen'));
  start();
  expect(screen.getByText(/Bereit · Video abspielen/)).toBeInTheDocument();
  fireEvent.playing(video);
  return { video, tick };
}

it('reports real calls in one view, not warm-up draws, and never restarts the renderer', async () => {
  const { video, tick } = await preview();
  for (let i = 0; i < 21; i++) tick();
  fireEvent.pause(video);
  const panel = within(screen.getByRole('region', { name: 'Vorschau messen Avatar' }));
  expect(panel.getByText('Dauer (95 %)')).toBeVisible();
  expect(panel.getByText('1024 × 1344 px · 21 Aufrufe')).toBeInTheDocument();
  expect(panel.getAllByText('4 ms')).toHaveLength(2);
  expect(panel.getByText('44 ms')).toBeInTheDocument();
  expect(renderer.create).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});

it('does not count RAF callbacks while a frozen pose needs no new draw', async () => {
  const { video, tick } = await preview({ frozen: true });
  for (let i = 0; i < 30; i++) tick();
  fireEvent.pause(video);
  expect(screen.getByText('Keine WebGL-Aufrufe erfasst.')).toBeInTheDocument();
});

it('attributes two concurrent views separately and stops on a seek', async () => {
  const { video, tick } = await preview({ dual: true });
  tick();
  tick();
  fireEvent.seeking(video);
  const left = screen.getByRole('region', { name: 'Vorschau messen Vorher' });
  const right = screen.getByRole('region', { name: 'Vorschau messen Nachher' });
  expect(left).toHaveTextContent('512 × 672 px · 2 Aufrufe');
  expect(right).toHaveTextContent('1024 × 1344 px · 2 Aufrufe');
  expect(within(left).getByText('2 ms')).toBeInTheDocument();
  expect(within(right).getByText('4 ms')).toBeInTheDocument();
  expect(within(left).getAllByText('– ms')).toHaveLength(2);
});

it('discards the window on visibility loss and does not resume measuring on its own', async () => {
  const { video, tick } = await preview();
  tick();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  fireEvent(document, new Event('visibilitychange'));
  hidden.mockReturnValue(false);
  fireEvent.playing(video);
  tick();
  fireEvent.pause(video);
  expect(screen.getByText('Tab im Hintergrund. Messung verworfen.')).toBeInTheDocument();
});

it('does not publish partial data when WebGL reports no submission', async () => {
  const { tick } = await preview();
  tick();
  renderer.submitted = false;
  tick();
  expect(screen.getByText('WebGL unterbrochen. Messung verworfen.')).toBeInTheDocument();
});

it('allows an immediate retry after starting while hidden and cuts off buffering', async () => {
  const { video, tick } = await preview();
  fireEvent.pause(video);
  Object.defineProperties(video, {
    paused: { value: false },
    readyState: { value: 4 },
  });
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  start();
  expect(screen.getByText('Tab im Hintergrund. Messung verworfen.')).toBeInTheDocument();
  hidden.mockReturnValue(false);
  for (const event of ['waiting', 'stalled']) {
    start();
    tick();
    tick();
    fireEvent(video, new Event(event));
    expect(screen.getByText('1024 × 1344 px · 2 Aufrufe')).toBeInTheDocument();
    expect(video.paused).toBe(false);
  }
});

it('cancels both lanes when the browser signals WebGL context loss on one side', async () => {
  const { tick } = await preview({ dual: true });
  tick();
  const canvas = document.querySelector('[data-side="before"] canvas')!;
  fireEvent(canvas, new Event('webglcontextlost'));
  expect(screen.getByText('WebGL unterbrochen. Messung verworfen.')).toBeInTheDocument();
  expect(screen.queryByRole('region', { name: 'Vorschau messen Nachher' })).toBeNull();
});

it('uses a full elapsed window, correct median and nearest-rank tails', () => {
  const draws = Array.from({ length: 20 }, (_, i) => ({
    start: 50 * i,
    end: 50 * i + i + 1,
    width: 512,
    height: 512,
  }));
  expect(summarizeDraws(draws, 1200)).toEqual({
    count: 20,
    rate: 20000 / 1200,
    median: 10.5,
    p95: 19,
    gap95: undefined,
    sizes: '512 × 512',
  });
  expect(summarizeDraws(draws.slice(0, 2), 80)?.rate).toBeUndefined();
  expect(summarizeDraws([], 1000)).toBeUndefined();
});
