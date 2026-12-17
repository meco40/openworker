import { StrictMode } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Scene } from 'three';
import { FaceMesh } from '@/modules/creator/Mesh';
import { facePositions } from '@/modules/creator/faceGeometry';
import type { Frame } from '@/modules/creator/scan';

const mocks = vi.hoisted(() => ({
  constructor: vi.fn<() => void>(),
  render: vi.fn<(scene: Scene) => void>(),
  dispose: vi.fn<() => void>(),
  size: vi.fn<() => void>(),
  orbitDispose: vi.fn<() => void>(),
  rotate: vi.fn<(step: number) => void>(),
}));

vi.mock('three', async (original) => {
  const actual = await original<typeof import('three')>();
  return {
    ...actual,
    WebGLRenderer: class {
      constructor() {
        mocks.constructor();
      }
      setPixelRatio() {}
      setSize = mocks.size;
      render = mocks.render;
      dispose = mocks.dispose;
    },
  };
});

vi.mock('three/examples/jsm/controls/OrbitControls.js', () => ({
  OrbitControls: class {
    addEventListener() {}
    removeEventListener() {}
    dispose = mocks.orbitDispose;
    rotateLeft = mocks.rotate;
  },
}));

function frame(scale = 1): Frame {
  return {
    time: 0.2,
    face: Array.from({ length: 478 }, (_, i) => ({
      x: 0.25 + (((i * 37) % 491) / 1200) * scale,
      y: 0.25 + (((i * 79) % 499) / 1200) * scale,
      z: (Math.sin(i * 0.61) / 10) * scale,
    })),
    body: [],
    extra: [],
    outline: [],
  };
}

function fakeCanvas() {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as WebGL2RenderingContext);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('hides an invalid frame, presents the next full frame, and keeps the camera and buffers', async () => {
  fakeCanvas();
  const original = frame();
  const { rerender, unmount } = render(<FaceMesh frame={original} wire aspect={4 / 3} />, {
    wrapper: StrictMode,
  });
  const canvas = screen.getByLabelText('Gesichtsnetz mit geschätzter Tiefe');
  await waitFor(() => expect(canvas).toBeVisible());
  expect(mocks.constructor).toHaveBeenCalledOnce();
  expect(mocks.render).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Links drehen' }));
  expect(mocks.rotate).toHaveBeenCalledOnce();

  const invalid = frame();
  invalid.face[6] = { x: 0.4, y: 0.4 };
  rerender(<FaceMesh frame={invalid} wire aspect={4 / 3} />);
  expect(canvas).not.toBeVisible();
  expect(screen.getByText(/^Kein vollständiges Gesichtsnetz/)).toBeVisible();
  expect(screen.queryByRole('group', { name: '3D-Ansicht' })).toBe(null);
  expect(mocks.render).toHaveBeenCalledOnce();
  expect(mocks.dispose).not.toHaveBeenCalled();

  const next = frame(0.8);
  expect(facePositions(next, 4 / 3)).toBeDefined();
  rerender(<FaceMesh frame={next} wire={false} aspect={4 / 3} />);
  await waitFor(() => expect(canvas).toBeVisible());
  expect(screen.getByRole('button', { name: 'Links drehen' })).toBeEnabled();
  expect(mocks.constructor).toHaveBeenCalledOnce();
  expect(mocks.size).toHaveBeenCalledOnce();
  expect(mocks.render).toHaveBeenCalledTimes(2);
  unmount();
  expect(mocks.dispose).toHaveBeenCalledOnce();
  expect(mocks.orbitDispose).toHaveBeenCalledOnce();
});

it('stays hidden on context loss, restores using the latest complete frame without leaking a renderer', async () => {
  fakeCanvas();
  const { rerender, unmount } = render(<FaceMesh frame={frame()} wire={false} aspect={1.5} />);
  const canvas = screen.getByLabelText('Gesichtsnetz mit geschätzter Tiefe');
  await waitFor(() => expect(canvas).toBeVisible());
  const lost = new Event('webglcontextlost', { cancelable: true });
  fireEvent(canvas, lost);
  expect(lost.defaultPrevented).toBe(true);
  expect(canvas).not.toBeVisible();
  expect(screen.getByText(/wartet auf die Wiederherstellung/)).toBeVisible();
  const next = frame(0.6);
  rerender(<FaceMesh frame={next} wire aspect={1.5} />);
  expect(mocks.render).toHaveBeenCalledOnce();
  fireEvent(canvas, new Event('webglcontextrestored'));
  await waitFor(() => expect(canvas).toBeVisible());
  expect(mocks.constructor).toHaveBeenCalledOnce();
  expect(mocks.render).toHaveBeenCalledTimes(2);
  const scene = mocks.render.mock.calls[1][0];
  const drawMesh = scene.children[0] as import('three').Mesh;
  const buffer = drawMesh.geometry.getAttribute('position');
  const xyz = facePositions(next, 1.5)!;
  // Centering only adds a translation; measure two vertices' separation.
  expect(buffer.getX(20) - buffer.getX(0)).toBeCloseTo(xyz[60] - xyz[0], 6);
  expect(buffer.getZ(20) - buffer.getZ(0)).toBeCloseTo(xyz[62] - xyz[2], 6);
  expect(scene.children[1].visible).toBe(true);
  unmount();
  expect(mocks.dispose).toHaveBeenCalledOnce();
  expect(mocks.orbitDispose).toHaveBeenCalledOnce();
});

it('reports when WebGL is unavailable instead of leaving a stale canvas or dead controls', async () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  render(<FaceMesh frame={frame()} wire aspect={1} />);
  expect(screen.getByLabelText('Gesichtsnetz mit geschätzter Tiefe')).not.toBeVisible();
  expect(
    await screen.findByText('Für die 3D-Ansicht wird funktionsfähiges WebGL 2 benötigt.'),
  ).toBeVisible();
  expect(screen.queryByRole('group', { name: '3D-Ansicht' })).toBe(null);
  expect(mocks.constructor).not.toHaveBeenCalled();
});
