const width = 16;
const height = 9;

export function clipGapMs(expectedStep = 0) {
  // Indexed clips may have a sparse, deliberate grid. Consecutive points
  // on that grid should not rebuild the MediaPipe graph on every sample.
  return Math.max(480, 2 * expectedStep);
}

// A conservative probe, not an edit/cut detector. Substantial changes across
// the picture deserve a fresh inference instead of reusing MediaPipe's ROI.
export function sceneDiscontinuity(previous: Uint8ClampedArray, current: Uint8ClampedArray) {
  if (previous.length !== current.length || previous.length < 4) return false;
  let changed = 0;
  let total = 0;
  for (let i = 0; i < current.length; i += 4) {
    const difference =
      (Math.abs(previous[i] - current[i]) +
        Math.abs(previous[i + 1] - current[i + 1]) +
        Math.abs(previous[i + 2] - current[i + 2])) /
      (3 * 255);
    total += difference;
    if (difference >= 0.23) changed++;
  }
  const pixels = current.length / 4;
  return changed / pixels >= 0.64 && total / pixels >= 0.28;
}

export function clipBoundaryProbe() {
  let context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;
  let previous: Uint8ClampedArray | undefined;
  let unavailable = false;
  return (image: HTMLVideoElement | ImageBitmap) => {
    if (unavailable) return false;
    try {
      if (!context) {
        const canvas =
          typeof OffscreenCanvas !== 'undefined'
            ? new OffscreenCanvas(width, height)
            : document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        context = canvas.getContext('2d', { willReadFrequently: true }) as typeof context;
        if (!context) return false;
      }
      context.drawImage(image, 0, 0, width, height);
      const current = context.getImageData(0, 0, width, height).data;
      const jump = previous !== undefined && sceneDiscontinuity(previous, current);
      previous = current;
      return jump;
    } catch {
      // Canvas readback can be blocked by a browser policy. The detector
      // itself can still keep tracking and reacquire from an observed miss.
      unavailable = true;
      return false;
    }
  };
}
