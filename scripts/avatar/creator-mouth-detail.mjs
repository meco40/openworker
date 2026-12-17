import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { frameSelection } from './creator-renderer-prep.mjs';

const side = 1536;
const patchBytes = 96 * 64 * 3;

export function rgbCommand(input, rows, size) {
  const filter = [
    'select=' + frameSelection(rows),
    `scale=${size}:${size}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos`,
    `pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2`,
    'setsar=1',
    'format=rgb24',
  ].join(',');
  return [
    '-v',
    'error',
    '-xerror',
    '-filter_threads',
    '2',
    ...input,
    '-map',
    '0:v:0',
    '-an',
    '-sn',
    '-dn',
    '-vf',
    filter,
    '-fps_mode',
    'passthrough',
    '-c:v',
    'rawvideo',
    '-threads',
    '1',
    '-pix_fmt',
    'rgb24',
    '-f',
    'rawvideo',
    '-',
  ];
}

// Match _extract's align_corners=True and border padding. Python filters geometry.
function sampleMouth(frame, xy, patch) {
  const [ax, ay] = xy[14];
  const dx = xy[15][0] - ax;
  const dy = xy[15][1] - ay;
  const pixel = (v) => Math.min(side - 1, Math.max(0, v * (side - 1)));
  let out = 0;
  for (let y = 0; y < 64; y++) {
    const v = (y - 32) / 60;
    for (let x = 0; x < 96; x++) {
      const u = (x - 18) / 60;
      const sx = pixel(ax + u * dx - v * dy);
      const sy = pixel(ay + u * dy + v * dx);
      const left = Math.floor(sx);
      const top = Math.floor(sy);
      const fx = sx - left;
      const fy = sy - top;
      const a = (top * side + left) * 3;
      const b = left === side - 1 ? a : a + 3;
      const step = top === side - 1 ? 0 : side * 3;
      for (let c = 0; c < 3; c++) {
        const upper = frame[a + c] * (1 - fx) + frame[b + c] * fx;
        const lower = frame[a + step + c] * (1 - fx) + frame[b + step + c] * fx;
        patch[out++] = Math.round(upper * (1 - fy) + lower * fy);
      }
    }
  }
}

export async function readMouthDetail(stream, clip, rows) {
  if (clip.role !== 'target' || !rows.length || rows.length > 120)
    throw Error('Expected up to 120 target frames.');
  const frame = Buffer.alloc(side * side * 3);
  const rgb = Buffer.alloc(rows.length * patchBytes);
  let used = 0;
  let index = 0;
  for await (const chunk of stream) {
    let start = 0;
    while (start < chunk.length) {
      if (index >= rows.length) throw Error('Unexpected extra mouth frame data.');
      const count = chunk.copy(frame, used, start);
      start += count;
      used += count;
      if (used === frame.length) {
        const patch = rgb.subarray(index * patchBytes, (index + 1) * patchBytes);
        sampleMouth(frame, rows[index].xy, patch);
        index++;
        used = 0;
      }
    }
  }
  if (index !== rows.length || used) throw Error('Incomplete mouth frame data.');
  return {
    rgb,
    metadata: {
      sourceSha256: clip.sha256,
      ptsUs: rows.map((row) => row.ptsUs),
      sha256: createHash('sha256').update(rgb).digest('hex'),
    },
  };
}

export function mouthCommand(input, candidates, final) {
  const selected = final.map(({ index, ptsUs }, i) => {
    const row = candidates[index];
    if (!row || row.ptsUs !== ptsUs || (i && index <= final[i - 1].index))
      throw Error('Mouth frames do not match the final timestamps.');
    return row;
  });
  return rgbCommand(input, selected, side);
}

export async function extractMouthDetail(clip, input, candidates, final) {
  if (clip.role !== 'target') throw Error('Mouth detail requires a target clip.');
  const child = spawn('ffmpeg', mouthCommand(input, candidates, final), {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 120_000,
    killSignal: 'SIGKILL',
  });
  try {
    const [[code], detail] = await Promise.all([
      once(child, 'close'),
      readMouthDetail(child.stdout, clip, final),
    ]);
    if (code !== 0) throw Error('Local mouth frame decoding failed.');
    return detail;
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
}
