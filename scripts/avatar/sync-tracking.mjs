// Only this provisioning step accesses the network. Camera processing uses local files.
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const target = 'public/vendor/master-tracking';
const assets = [
  [
    'face_landmarker',
    'face_landmarker',
    '64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff',
  ],
  [
    'pose_landmarker',
    'pose_landmarker_lite',
    '59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a',
  ],
];

await mkdir(target, { recursive: true });
for (const name of ['LICENSE', 'NOTICE']) {
  await cp(join('node_modules/@mediapipe/tasks-vision', name), join(target, name));
}
// MediaPipe 1.4.0 flushes usage metrics on close, even for local models.
// Remove only the transport in this pinned browser copy. Refuse unknown builds.
const bundle = await readFile('node_modules/@mediapipe/tasks-vision/vision_bundle.mjs', 'utf8');
const start = bundle.indexOf('this.u.send({url:"https://odml.pa.googleapis.com/v1/log"');
const end = bundle.indexOf(')}}};class yh', start);
if (
  createHash('sha256').update(bundle).digest('hex') !==
    '17897aaa970254b67480e15e574a07eefff881b837e64e686e0b09ccd1db80e6' ||
  start < 0 ||
  end <= start
)
  throw new Error('MediaPipe-Telemetrie muss vor dem Update erneut geprüft werden.');
const local = bundle.slice(0, start) + 't?.()' + bundle.slice(end + 1);
if (local.includes('odml.pa.googleapis.com'))
  throw new Error('Externe Telemetrie im lokalen Modul.');
await writeFile(
  join(target, 'vision-local.mjs'),
  '// MediaPipe Tasks Vision 1.4.0, Google, Apache-2.0. Modified to disable usage uploads.\n' +
    local,
);
for (const [family, name, digest] of assets) {
  const file = join(target, name + '.task');
  const matches = (data) => createHash('sha256').update(data).digest('hex') === digest;
  const existing = await readFile(file).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing && matches(existing)) continue;
  const response = await fetch(
    `https://storage.googleapis.com/mediapipe-models/${family}/${name}/float16/1/${name}.task`,
    { signal: AbortSignal.timeout(60000) },
  );
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!matches(bytes)) throw new Error('Unbekannte Modellversion für ' + name);
  await writeFile(file, bytes);
}
await cp('node_modules/@mediapipe/tasks-vision/wasm', join(target, 'wasm'), { recursive: true });
console.log('MediaPipe-Modelle geprüft und WASM bereitgestellt.');
