import { it, expect, vi } from 'vitest';
import type { FramebufferTexture, Vector2 } from 'three';
import type { LamViewer } from '@/modules/master/avatar/lamBust';
import { mountDetail } from '@/modules/master/avatar/lamDetail';

function fixture() {
  const original = vi.fn<() => void>();
  const renderer = {
    domElement: { width: 492, height: 713 },
    autoClear: true,
    render: vi.fn<() => void>(),
    getRenderTarget: vi.fn<() => object | null>(() => null),
    copyFramebufferToTexture: vi.fn<(texture: FramebufferTexture, origin: Vector2) => void>(),
  };
  const viewer = { renderer, render: original } as unknown as LamViewer;
  const release = mountDetail(viewer);
  return { renderer, viewer, original, release };
}

it('copies a fresh face after the 3D render and reuses the texture until resize', () => {
  const { viewer, original, renderer, release } = fixture();
  const copy = renderer.copyFramebufferToTexture;
  viewer.render();
  expect(original).toHaveBeenCalledBefore(copy);
  expect(copy).toHaveBeenCalledBefore(renderer.render);
  const [texture, origin] = copy.mock.calls[0];
  expect(origin.toArray()).toEqual([152, 378]);
  expect(texture.image).toMatchObject({ width: 188, height: 180 });
  const dispose = vi.spyOn(texture, 'dispose');
  viewer.render();
  expect(copy.mock.calls[1][0]).toBe(texture);
  renderer.domElement = { width: 340, height: 900 };
  viewer.render();
  expect(dispose).toHaveBeenCalledOnce();
  const resized = copy.mock.calls[2][0];
  expect(resized).not.toBe(texture);
  const releaseTexture = vi.spyOn(resized, 'dispose');
  release();
  expect(viewer.render).toBe(original);
  expect(releaseTexture).toHaveBeenCalledOnce();
});

it('skips hidden canvases and offscreen passes and restores clear state on a draw error', () => {
  const { viewer, renderer, release } = fixture();
  renderer.domElement.width = 0;
  viewer.render();
  renderer.domElement.width = 492;
  renderer.getRenderTarget.mockReturnValueOnce({});
  viewer.render();
  expect(renderer.copyFramebufferToTexture).not.toHaveBeenCalled();
  renderer.render.mockImplementation(() => {
    expect(renderer.autoClear).toBe(false);
    throw new Error('test draw');
  });
  expect(() => viewer.render()).toThrow('test draw');
  expect(renderer.autoClear).toBe(true);
  release();
});
