"""CPU hair motion for the 720 x 1280 frontal portrait."""

import cv2
import numpy as np


def _smoothstep(t):
    t = np.clip(t, 0, 1)
    return t * t * (3 - 2 * t)


def hair_plate(image, matrix, start, grid):
    """Warp the first RGB image with the target-to-source eye similarity."""
    x, y = grid
    a, b = np.asarray(matrix, dtype=np.float32)
    height, width = image.shape[:2]
    length = max(1, min(360, height - 1 - start))
    end = min(height, start + length)
    y = y[:end]

    # Keep the entire silhouette rigid through the chin. Side curls reach
    # farther down the shoulders than the central neckline.
    side = _smoothstep((np.abs(x - (width - 1) / 2) / width - 0.08) / 0.20)
    neck = _smoothstep((start - y) / min(160, length) + 1)
    curls = _smoothstep((start - y) / length + 1)
    weight = neck + side * (curls - neck)
    xx = x + weight * ((a[0] - 1) * x + a[1] * y + a[2])
    yy = y + weight * (b[0] * x + (b[1] - 1) * y + b[2])

    # shortcut: assume a plain studio backdrop, use a clean plate for textured sets.
    corners = np.concatenate((image[:24, :24], image[:24, -24:]), axis=1)
    background = np.median(corners, axis=(0, 1)).tolist()
    plate = image.copy()
    plate[:end] = cv2.remap(
        image,
        xx,
        yy,
        cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=background,
    )
    return plate
