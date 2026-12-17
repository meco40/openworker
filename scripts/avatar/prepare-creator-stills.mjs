#!/usr/bin/env node
// Local target reference preparation. No file names or face data are sent anywhere.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rmdir, unlink } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { landmarkIds } from './creator-renderer-prep.mjs';

const size = 512;
const bytes = size * size * 3;
const origin = 'http://127.0.0.1';
const root = fileURLToPath(new URL('../..', import.meta.url));
const vendor = '/vendor/master-tracking';
const codecs = { '.png': 'png', '.jpg': 'mjpeg', '.jpeg': 'mjpeg', '.webp': 'webp' };
const digest = (data) => createHash('sha256').update(data).digest('hex');
const isOrdinary = (a, b) =>
  process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const rounded = (x) => +x.toFixed(5);
const inspectionFields = [
  'eyeSpanPx',
  'eyeWidthRatio',
  'landmarkInsetPx',
  'yawDeg',
  'pitchDeg',
  'rollDeg',
];

function inspectionMetrics(observation) {
  return Object.fromEntries(
    inspectionFields.flatMap((name) => {
      const value = observation[name];
      return typeof value === 'number' && Number.isFinite(value) ? [[name, rounded(value)]] : [];
    }),
  );
}

function run(program, args, maxBuffer) {
  return execFileSync(program, args, {
    windowsHide: true,
    timeout: 25_000,
    killSignal: 'SIGKILL',
    maxBuffer,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function deadline(operation, ms) {
  let timer;
  const expiry = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(Error('Local reference scan timed out.')), ms);
  });
  return Promise.race([operation, expiry]).finally(() => clearTimeout(timer));
}

async function source(file) {
  const full = resolve(file);
  const info = await lstat(full);
  const codec = codecs[extname(full).toLowerCase()];
  if (
    !Object.hasOwn(codecs, extname(full).toLowerCase()) ||
    !info.isFile() ||
    !isOrdinary(full, await realpath(full)) ||
    info.size <= 0 ||
    info.size > 40_000_000
  )
    throw Error('Expected an ordinary local PNG, JPEG or WebP of up to 40 MB.');
  return { path: full, codec, sha256: digest(await readFile(full)) };
}

function decode({ path, codec }) {
  // A hard-coded single-image demuxer avoids treating a supplied path as
  // a pattern, playlist or remote URL.
  const input = ['-protocol_whitelist', 'file', '-f', 'image2', '-pattern_type', 'none'];
  const meta = JSON.parse(
    run(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=width,height,codec_name',
        '-of',
        'json',
        ...input,
        '-i',
        path,
      ],
      32_000,
    ),
  ).streams?.[0];
  const { width, height } = meta ?? {};
  if (
    meta?.codec_name !== codec ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    Math.min(width, height) < 128 ||
    Math.max(width, height) > 8192 ||
    width * height > 36_000_000
  )
    throw Error('Unsupported or oversized source photo.');
  const rgb = run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-xerror',
      '-filter_threads',
      '2',
      ...input,
      '-i',
      path,
      '-map',
      '0:v:0',
      '-frames:v',
      '1',
      '-vf',
      'scale=512:512:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,pad=512:512:(ow-iw)/2:(oh-ih)/2,setsar=1,format=rgb24',
      '-c:v',
      'rawvideo',
      '-threads',
      '1',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      '-',
    ],
    bytes + 1024,
  );
  if (rgb.length !== bytes) throw Error('Incomplete decoded source photo.');
  return { width, height, rgb };
}

// Exposure and sharpness descriptors for choosing representative references.
// These are deliberately coarse and not part of an identity signature.
function imageStats(rgb, xy) {
  const x = xy.map((p) => Math.round(size * p[0]));
  const y = xy.map((p) => Math.round(size * p[1]));
  const luminance = (col, row) => {
    const i = (row * size + col) * 3;
    return (77 * rgb[i] + 150 * rgb[i + 1] + 29 * rgb[i + 2]) / (256 * 255);
  };
  let n = 0,
    sum = 0,
    square = 0,
    edge = 0;
  for (let row = Math.min(...y) + 1; row < Math.max(...y) - 1; row += 2) {
    for (let col = Math.min(...x) + 1; col < Math.max(...x) - 1; col += 2) {
      const current = luminance(col, row);
      const laplacian =
        4 * current -
        luminance(col + 1, row) -
        luminance(col - 1, row) -
        luminance(col, row + 1) -
        luminance(col, row - 1);
      n++;
      sum += current;
      square += current * current;
      edge += laplacian * laplacian;
    }
  }
  return {
    meanLuma: rounded(sum / n),
    contrast: rounded(Math.sqrt(Math.max(0, square / n - (sum / n) ** 2))),
    sharpness: rounded(Math.sqrt(edge / n)),
  };
}

async function prepare(output, photos) {
  let pixels;
  const browser = await chromium.launch({
    ...(process.env.CREATOR_RENDERER_CHROMIUM
      ? { executablePath: process.env.CREATOR_RENDERER_CHROMIUM }
      : { channel: 'chrome' }),
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync'],
  });
  const written = [];
  let created = false;
  async function save(name, value) {
    const path = resolve(output, name);
    const file = await open(path, 'wx', 0o600);
    written.push(path);
    try {
      await file.writeFile(value);
    } finally {
      await file.close();
    }
  }
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/')
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
      if (url.pathname === '/pixels' && pixels)
        return route.fulfill({ contentType: 'application/octet-stream', body: pixels });
      if (
        url.pathname.startsWith(vendor + '/') &&
        /^\/(?:vision-local\.mjs|face_landmarker\.task|wasm\/vision_wasm_(?:module_)?internal\.(?:js|wasm))$/.test(
          url.pathname.slice(vendor.length),
        )
      )
        return route.fulfill({ path: resolve(root, 'public', url.pathname.slice(1)) });
      return route.abort();
    });
    await page.goto(origin, { timeout: 15_000 });
    await deadline(
      page.evaluate(async (path) => {
        const { FilesetResolver, FaceLandmarker } = await import(path + '/vision-local.mjs');
        window.landmarker = await FaceLandmarker.createFromOptions(
          await FilesetResolver.forVisionTasks(path + '/wasm'),
          {
            baseOptions: { modelAssetPath: path + '/face_landmarker.task', delegate: 'CPU' },
            runningMode: 'IMAGE',
            numFaces: 2,
            minFaceDetectionConfidence: 0.6,
            minFacePresenceConfidence: 0.6,
            outputFacialTransformationMatrixes: true,
          },
        );
      }, vendor),
      45_000,
    );

    if (output) {
      await mkdir(output, { mode: 0o700 });
      created = true;
    }
    const entries = [];
    const originals = new Set();
    const images = new Set();
    for (const [i, file] of photos.entries()) {
      const slot = i + 1;
      let info;
      let rgb;
      try {
        const original = await source(file);
        if (originals.has(original.sha256)) {
          entries.push({ slot, state: 'duplicate-source' });
          continue;
        }
        originals.add(original.sha256);
        ({ rgb, ...info } = decode(original));
        if ((await source(file)).sha256 !== original.sha256)
          throw Error('Source changed during decode.');
      } catch {
        entries.push({ slot, state: 'unreadable' });
        continue;
      }
      const fingerprint = digest(rgb);
      if (images.has(fingerprint)) {
        entries.push({ slot, state: 'duplicate-pixels', ...info });
        continue;
      }
      images.add(fingerprint);
      pixels = rgb;
      const observation = await deadline(
        page.evaluate(
          async ({ size, slot, landmarkIds }) => {
            const response = await fetch('/pixels?slot=' + slot, { cache: 'no-store' });
            const bytes = new Uint8Array(await response.arrayBuffer());
            if (!response.ok || bytes.length !== size * size * 3)
              throw Error('Incomplete local reference pixels.');
            const image = new ImageData(size, size);
            let k = 0;
            for (let i = 0; i < image.data.length; i += 4) {
              image.data[i] = bytes[k++];
              image.data[i + 1] = bytes[k++];
              image.data[i + 2] = bytes[k++];
              image.data[i + 3] = 255;
            }
            const detection = window.landmarker.detect(image);
            const count = detection.faceLandmarks.length;
            if (count !== 1) return { state: count > 1 ? 'multiple-faces' : 'no-face' };
            const face = detection.faceLandmarks[0];
            if (face.length !== 478) return { state: 'invalid-landmarks' };
            const xy = landmarkIds.map((id) => [face[id].x, face[id].y]);
            const matrix = detection.facialTransformationMatrixes[0]?.data;
            if (
              !xy.flat().every(Number.isFinite) ||
              matrix?.length !== 16 ||
              !Array.from(matrix).every(Number.isFinite)
            )
              return { state: 'invalid-landmarks' };
            const distance = (a, b) => Math.hypot(xy[a][0] - xy[b][0], xy[a][1] - xy[b][1]);
            const eyeSpan = distance(0, 3);
            const eyes = [distance(0, 1), distance(2, 3)];
            // MediaPipe can supply an inferred landmark for the far eye. This
            // ratio is a geometric warning, not a visibility measurement.
            const eyeWidthRatio = Math.min(...eyes) / Math.max(...eyes);
            const margin = Math.min(...xy.flatMap(([x, y]) => [x, 1 - x, y, 1 - y]));
            const degrees = 180 / Math.PI;
            const metrics = {
              eyeSpanPx: eyeSpan * size,
              eyeWidthRatio: Number.isFinite(eyeWidthRatio) ? eyeWidthRatio : null,
              landmarkInsetPx: margin * size,
              yawDeg: Math.atan2(matrix[8], matrix[10]) * degrees,
              pitchDeg: -Math.atan2(matrix[9], Math.hypot(matrix[8], matrix[10])) * degrees,
              rollDeg: Math.atan2(matrix[1], matrix[0]) * degrees,
            };
            const accepted =
              margin >= 0.01 && xy[3][0] > xy[0][0] && eyeSpan >= 0.075 && eyeSpan <= 0.72;
            return accepted
              ? { state: 'accepted', xy, ...metrics }
              : { state: 'invalid-landmarks', ...metrics };
          },
          { size, slot, landmarkIds },
        ),
        30_000,
      );
      pixels = undefined;
      if (observation.state !== 'accepted') {
        entries.push({
          slot,
          ...info,
          state: observation.state,
          ...(output ? {} : inspectionMetrics(observation)),
        });
        continue;
      }
      const name = `reference-${String(slot).padStart(2, '0')}`;
      const poses = name + '.json';
      const raster = name + '.rgb';
      const { xy, ...metrics } = observation;
      if (output) {
        await save(raster, rgb);
        await save(
          poses,
          JSON.stringify({
            format: 'betaclaw.creator.target-poses',
            version: 1,
            subject: 'project-target',
            landmarkIds,
            rows: [{ ptsUs: 0, xy }],
          }) + '\n',
        );
      }
      entries.push({
        slot,
        ...info,
        state: 'accepted',
        ...(output
          ? { rgb: raster, poses }
          : {
              eyeWidthRatio: metrics.eyeWidthRatio === null ? null : rounded(metrics.eyeWidthRatio),
              landmarkInsetPx: rounded(metrics.landmarkInsetPx),
            }),
        eyeSpanPx: rounded(metrics.eyeSpanPx),
        yawDeg: rounded(metrics.yawDeg),
        pitchDeg: rounded(metrics.pitchDeg),
        rollDeg: rounded(metrics.rollDeg),
        ...imageStats(rgb, xy),
      });
    }
    const accepted = entries.filter(({ state }) => state === 'accepted');
    const spans = accepted.map((row) => row.eyeSpanPx).sort((a, b) => a - b);
    const mid = Math.floor(spans.length / 2);
    const report = {
      format: output
        ? 'betaclaw.creator.target-photo-report'
        : 'betaclaw.creator.target-photo-inspection',
      version: 1,
      ...(output ? { subject: 'project-target' } : { inspectOnly: true, identityVerified: false }),
      size,
      submitted: photos.length,
      accepted: accepted.length,
      duplicates: entries.filter(({ state }) => state.startsWith('duplicate')).length,
      medianEyeSpanPx: spans.length
        ? rounded((spans[mid] + spans[Math.floor((spans.length - 1) / 2)]) / 2)
        : null,
      entries,
    };
    if (output) {
      await save('photo-report.json', JSON.stringify(report) + '\n');
      console.log(
        `Prepared ${report.accepted}/${report.submitted} target stills (${report.duplicates} exact duplicates skipped).`,
      );
      if (!report.accepted) process.exitCode = 1;
    } else {
      console.log(JSON.stringify(report));
    }
  } catch (error) {
    for (const path of written) await unlink(path).catch(() => {});
    if (created) await rmdir(output).catch(() => {});
    throw error;
  } finally {
    await browser.close();
  }
}

try {
  const { values, positionals } = parseArgs({
    options: { photo: { type: 'string', multiple: true }, 'inspect-only': { type: 'boolean' } },
    allowPositionals: true,
  });
  const inspectOnly = values['inspect-only'];
  if (
    positionals.length !== (inspectOnly ? 0 : 1) ||
    !values.photo?.length ||
    values.photo.length > 8
  )
    throw Error(
      'Usage: prepare-creator-stills.mjs (NEW_OUTPUT | --inspect-only) --photo FILE [--photo FILE …] (1–8 target photos)',
    );
  await prepare(inspectOnly ? undefined : resolve(positionals[0]), values.photo);
} catch (error) {
  console.error(error?.code ? 'Local photo preparation failed: ' + error.code : error.message);
  process.exitCode = 1;
}
