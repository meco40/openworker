#!/usr/bin/env node
// Offline source preparation. Never use a donor bundle for an RGB fit.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rmdir, unlink } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { extractMouthDetail, rgbCommand } from './creator-mouth-detail.mjs';
import {
  assertClip,
  channels,
  excludeReviewedFrames,
  landmarkIds,
  maxDurationUs,
  minRows,
  normalizeMotion,
  readDataset,
  timeSample,
  videoClock,
} from './creator-renderer-prep.mjs';

const origin = 'http://127.0.0.1';
const root = fileURLToPath(new URL('../..', import.meta.url));
const vendor = '/vendor/master-tracking';
const stride = 8;

function deadline(operation, ms) {
  let timer;
  const expiry = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(Error('Local landmark scan timed out.')), ms);
  });
  return Promise.race([operation, expiry]).finally(() => clearTimeout(timer));
}

function videoInput(path) {
  // Explicit local single-file demuxers only, no playlists or network URLs.
  const mov = extname(path) !== '.webm';
  return [
    '-protocol_whitelist',
    'file',
    '-f',
    mov ? 'mov' : 'matroska',
    ...(mov ? ['-enable_drefs', '0'] : []),
    '-i',
    path,
  ];
}

function run(binary, command, maxBuffer, timeout) {
  return execFileSync(binary, command, {
    windowsHide: true,
    maxBuffer,
    timeout,
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function extractCandidates(clip, size, limit) {
  const input = videoInput(clip.path);
  const probe = (entries) =>
    JSON.parse(
      run(
        'ffprobe',
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          entries,
          '-of',
          'json',
          ...input,
        ],
        5_000_000,
        90_000,
      ),
    );
  const meta = probe('stream=width,height,duration:format=duration,start_time');
  const video = meta.streams?.[0];
  const duration = Number(meta.format?.duration);
  if (
    !Number.isFinite(duration) ||
    duration <= 0 ||
    duration * 1e6 > maxDurationUs ||
    !Number.isInteger(video?.width) ||
    !Number.isInteger(video?.height) ||
    video.width < 64 ||
    video.height < 64 ||
    Math.max(video.width, video.height) > 4096 ||
    video.width * video.height > 4096 * 2160
  )
    throw Error('Expected a local 64 px to 4K video with a known duration of at most 120 seconds.');
  const frameInfo = probe('frame=best_effort_timestamp_time,duration_time,pkt_duration_time');
  const clock = videoClock(frameInfo.frames, video, meta.format);
  const remaining = excludeReviewedFrames(clock, clip);
  if (remaining.rows.length < minRows)
    throw Error(
      `Only ${remaining.rows.length} actual frame times remain after review exclusions; need ${minRows}.`,
    );
  const candidates = timeSample(remaining.rows, limit);
  const counts = {
    decodedFrames: clock.decodedFrames,
    distinctPts: clock.rows.length,
    excludedPts: remaining.excludedPts,
    eligiblePts: remaining.rows.length,
    sampled: candidates.length,
    exclusionRanges: clip.exclusions?.ranges.length ?? 0,
  };
  const frameBytes = size * size * 3;
  const rgb = run(
    'ffmpeg',
    rgbCommand(input, candidates, size),
    candidates.length * frameBytes + 1024,
    120_000,
  );
  if (rgb.length !== candidates.length * frameBytes)
    throw Error('Decoded pictures do not line up with the probed presentation timestamps.');
  return { rgb, frameBytes, candidates, counts };
}

async function prepare(kind, { subject, clips, photos }, output, size, maxRows, mouthDetail) {
  if (photos.length && size !== 512) throw Error('Training photos require --size 512.');
  const browser = await chromium.launch({
    ...(process.env.CREATOR_RENDERER_CHROMIUM
      ? { executablePath: process.env.CREATOR_RENDERER_CHROMIUM }
      : { channel: 'chrome' }),
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync'],
  });
  const appearance = kind === 'appearance';
  const written = [];
  async function writeNew(name, data) {
    const destination = resolve(output, name);
    const file = await open(destination, 'wx', 0o600);
    written.push(destination);
    try {
      await file.writeFile(data);
    } finally {
      await file.close();
    }
  }
  let created = false;
  let photoDir;
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    let pixels;
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/')
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
      if (url.pathname === '/pixels' && pixels)
        return route.fulfill({
          contentType: 'application/octet-stream',
          body: pixels,
        });
      const asset = url.pathname.slice(vendor.length);
      if (
        url.pathname.startsWith(vendor + '/') &&
        /^\/(?:vision-local\.mjs|face_landmarker\.task|wasm\/vision_wasm_(?:module_)?internal\.(?:js|wasm))$/.test(
          asset,
        )
      )
        return route.fulfill({ path: resolve(root, 'public', url.pathname.slice(1)) });
      return route.abort();
    });
    await page.goto(origin, { timeout: 15_000 });
    await deadline(
      page.evaluate(
        async ({ path, appearance }) => {
          const { FilesetResolver, FaceLandmarker } = await import(path + '/vision-local.mjs');
          window.landmarker = await FaceLandmarker.createFromOptions(
            await FilesetResolver.forVisionTasks(path + '/wasm'),
            {
              baseOptions: { modelAssetPath: path + '/face_landmarker.task', delegate: 'CPU' },
              runningMode: 'IMAGE',
              numFaces: 2,
              minFaceDetectionConfidence: 0.6,
              minFacePresenceConfidence: 0.6,
              outputFaceBlendshapes: !appearance,
              outputFacialTransformationMatrixes: !appearance,
            },
          );
        },
        { path: vendor, appearance },
      ),
      45_000,
    );

    await mkdir(output, { mode: 0o700 });
    created = true;
    const records = [];
    const metrics = [];
    for (const [clipIndex, clip] of clips.entries()) {
      // Clip data is only decoded into bounded process/browser memory. No
      // source frames from the motion lane are ever written to disk.
      const trials = Math.min(appearance ? 180 : 720, Math.ceil(1.5 * maxRows));
      const { candidates, rgb, frameBytes, counts } = extractCandidates(clip, size, trials);
      const accepted = [];
      for (let first = 0; first < candidates.length; first += stride) {
        const batch = candidates.slice(first, first + stride);
        pixels = rgb.subarray(first * frameBytes, (first + batch.length) * frameBytes);
        const found = await deadline(
          page.evaluate(
            async ({ size, count, landmarkIds, appearance, first }) => {
              const response = await fetch('/pixels?offset=' + first, { cache: 'no-store' });
              if (!response.ok) throw Error('Local pixels not available.');
              const rgb = new Uint8Array(await response.arrayBuffer());
              if (rgb.length !== size * size * 3 * count)
                throw Error('Incorrect local frame data size.');
              const image = new ImageData(size, size);
              const result = [];
              let offset = 0;
              for (let i = 0; i < count; i++) {
                for (let j = 0; j < image.data.length; j += 4) {
                  image.data[j] = rgb[offset++];
                  image.data[j + 1] = rgb[offset++];
                  image.data[j + 2] = rgb[offset++];
                  image.data[j + 3] = 255;
                }
                const detection = window.landmarker.detect(image);
                if (detection.faceLandmarks.length !== 1) continue;
                const face = detection.faceLandmarks[0];
                if (face.length !== 478) continue;
                const xy = landmarkIds.map((id) => [face[id].x, face[id].y]);
                if (
                  xy.some((pair) =>
                    pair.some((v) => !Number.isFinite(v) || v < 0.01 || v > 0.99),
                  ) ||
                  Math.hypot(xy[0][0] - xy[3][0], xy[0][1] - xy[3][1]) < 0.075
                )
                  continue;
                if (appearance) {
                  result.push({ i, xy });
                  continue;
                }
                const categories = detection.faceBlendshapes[0]?.categories;
                const m = detection.facialTransformationMatrixes[0]?.data;
                if (!categories || m?.length !== 16 || !Array.from(m).every(Number.isFinite))
                  continue;
                const scores = new Map(
                  categories.map((score) => [score.categoryName, score.score]),
                );
                const values = [
                  scores.get('jawOpen'),
                  Math.max(scores.get('mouthPucker'), scores.get('mouthFunnel')),
                  (scores.get('mouthStretchLeft') + scores.get('mouthStretchRight')) / 2,
                  scores.get('eyeBlinkLeft'),
                  scores.get('eyeBlinkRight'),
                  Math.atan2(m[8], m[10]),
                  -Math.atan2(m[9], Math.hypot(m[8], m[10])),
                  Math.atan2(m[1], m[0]),
                ];
                if (
                  values.every(Number.isFinite) &&
                  values.slice(0, 5).every((v) => v >= 0 && v <= 1)
                )
                  result.push({ i, values });
              }
              return result;
            },
            { size, count: batch.length, landmarkIds, appearance, first },
          ),
          30_000,
        );
        pixels = undefined;
        for (const { i, ...row } of found)
          accepted.push({ ...row, index: first + i, ptsUs: batch[i].ptsUs });
      }
      if (accepted.length < minRows)
        throw Error(
          `Clip ${clipIndex + 1}: accepted only ${accepted.length} single-face frames, need ${minRows}.`,
        );
      await assertClip(clip.path, clip);
      const final = timeSample(accepted, maxRows);
      const sourceSha256 = clip.sha256;
      const name = `clip-${String(clipIndex + 1).padStart(2, '0')}`;
      if (appearance) {
        const raw = name + '.rgb';
        await writeNew(
          raw,
          final.map(({ index }) => rgb.subarray(index * frameBytes, (index + 1) * frameBytes)),
        );
        if (mouthDetail && clip.role === 'target') {
          const detail = await extractMouthDetail(clip, videoInput(clip.path), candidates, final);
          await assertClip(clip.path, clip);
          await writeNew(name + '.mouth.rgb', detail.rgb);
          await writeNew(name + '.mouth.json', JSON.stringify(detail.metadata) + '\n');
        }
        records.push({
          role: clip.role === 'target' ? 'train' : 'test',
          rgb: raw,
          ...(clip.exclusions && {
            excludedUs: clip.exclusions.ranges.map((r) => [r.startUs, r.endUs]),
          }),
          sourceSha256,
          ...(clip.role === 'target-eval' && {
            evaluationScan: {
              sampled: candidates.length,
              accepted: accepted.length,
              firstSampledUs: candidates[0].ptsUs,
              lastSampledUs: candidates.at(-1).ptsUs,
            },
          }),
          rows: final.map(({ ptsUs, xy }) => ({ ptsUs, xy })),
        });
      } else {
        records.push({
          clip: name,
          role: clip.role,
          sourceSha256,
          ...(clip.exclusions && { exclusions: clip.exclusions }),
          rows: normalizeMotion(final),
        });
      }
      metrics.push({
        index: clipIndex + 1,
        role: clip.role,
        ...counts,
        accepted: accepted.length,
        written: final.length,
      });
      console.log(
        `Clip ${clipIndex + 1}: ${final.length} used / ${candidates.length} sampled decoded frames; ${counts.excludedPts} timestamps removed by review.`,
      );
    }
    // Review-only photos never enter the detector, sampler or reference selection.
    // Fail explicitly instead of silently turning a mixed export into video-only training.
    let trainingPhotos;
    if (photos.length) {
      photoDir = resolve(output, '.photos-' + randomUUID());
      const script = fileURLToPath(new URL('./prepare-creator-stills.mjs', import.meta.url));
      try {
        execFileSync(
          process.execPath,
          [script, photoDir, ...photos.flatMap((p) => ['--photo', p.path])],
          {
            windowsHide: true,
            stdio: 'inherit',
          },
        );
      } catch {
        throw Error('Training photo preparation failed.');
      }
      const report = JSON.parse(await readFile(resolve(photoDir, 'photo-report.json'), 'utf8'));
      if (report.accepted !== photos.length)
        throw Error(
          'Not all training photos passed. Check the photos and mark failed sources for review.',
        );
      trainingPhotos = [];
      for (const photo of photos) {
        await assertClip(photo.path, photo);
        trainingPhotos.push(photo.sha256);
      }
      const destination = resolve(output, 'photos');
      await rename(photoDir, destination);
      photoDir = destination;
    }
    const manifest = appearance
      ? {
          format: 'betaclaw.creator.avatar-frames',
          version: trainingPhotos ? 2 : 1,
          ...(trainingPhotos && { trainingPhotos }),
          kind: 'appearance',
          subject,
          width: size,
          height: size,
          landmarkIds,
          clips: records,
        }
      : { format: 'betaclaw.creator.avatar-motion', version: 1, channels, clips: records };
    await writeNew(appearance ? 'frames.json' : 'motion.json', JSON.stringify(manifest) + '\n');
    console.log(
      JSON.stringify({
        format: 'betaclaw.creator.avatar-preparation-report',
        version: 1,
        kind,
        clips: metrics,
      }),
    );
  } catch (error) {
    // Cleanup only newly created, fixed-name files. Never recursively remove
    // a dataset, a media directory, or files co-created by another process.
    if (photoDir && (await lstat(photoDir).catch(() => null))?.isDirectory()) {
      written.push(resolve(photoDir, 'photo-report.json'));
      for (const index of photos.keys()) {
        const name = 'reference-' + String(index + 1).padStart(2, '0');
        written.push(resolve(photoDir, name + '.rgb'), resolve(photoDir, name + '.json'));
      }
    }
    for (const path of written) await unlink(path).catch(() => {});
    if (photoDir) await rmdir(photoDir).catch(() => {});
    if (created) await rmdir(output).catch(() => {});
    throw error;
  } finally {
    await browser.close();
  }
}

export async function main(args) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      appearance: { type: 'boolean' },
      'mouth-detail': { type: 'boolean' },
      'motion-only': { type: 'boolean' },
      size: { type: 'string' },
      'max-frames': { type: 'string' },
    },
    allowPositionals: true,
  });
  const appearance = !!values.appearance;
  const mouthDetail = !!values['mouth-detail'];
  const maxRows = Number(values['max-frames'] ?? (appearance ? 96 : 360));
  const size = appearance ? Number(values.size ?? 512) : 256;
  if (
    positionals.length !== 2 ||
    appearance === Boolean(values['motion-only']) ||
    (mouthDetail && (!appearance || size !== 512)) ||
    (!appearance && values.size !== undefined) ||
    ![128, 256, 512].includes(size) ||
    !Number.isInteger(maxRows) ||
    maxRows < minRows ||
    maxRows > (appearance ? 120 : 720)
  )
    throw Error(
      'Usage: prepare-creator-renderer.mjs DATASET_JSON NEW_OUTPUT_DIR (--appearance [--size 128|256|512] [--mouth-detail] | --motion-only) [--max-frames N]. Mouth detail requires size 512 (default).',
    );
  const kind = appearance ? 'appearance' : 'motion';
  const dataset = await readDataset(positionals[0], kind);
  await prepare(kind, dataset, resolve(positionals[1]), size, maxRows, mouthDetail);
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    // ffmpeg may include a full private path in stderr; do not print stderr.
    console.error(
      error?.status !== undefined
        ? 'Local video decoder or timestamp probe failed.'
        : error?.code
          ? 'Local file or dependency unavailable: ' + error.code
          : error.message,
    );
    process.exitCode = 1;
  }
}
