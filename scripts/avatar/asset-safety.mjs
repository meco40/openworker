import { lstatSync } from 'node:fs';
import { extname, join, parse, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const tracker = fileURLToPath(new URL('../../public/vendor/master-tracking/', import.meta.url));
const assets = new Set([
  'vision-local.mjs',
  'face_landmarker.task',
  'pose_landmarker_lite.task',
  'wasm/vision_wasm_internal.js',
  'wasm/vision_wasm_internal.wasm',
  'wasm/vision_wasm_module_internal.js',
  'wasm/vision_wasm_module_internal.wasm',
]);

export function localPath(path, output = false) {
  if (
    typeof path !== 'string' ||
    !path.trim() ||
    /^[\\/]{2}/.test(path) ||
    /[:*?"<>|\p{Cc}]/u.test(process.platform === 'win32' ? path.replace(/^[a-z]:[\\/]/i, '') : path)
  )
    throw Error('Expected a local path');
  const full = resolve(path);
  let at = parse(full).root;
  for (const part of full.slice(at.length).split(sep)) {
    if (/[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))
      throw Error('Invalid path component');
    at = join(at, part);
    const stat = lstatSync(at, { throwIfNoEntry: false });
    if (!stat && output) continue;
    if (!stat || stat.isSymbolicLink() || !(at === full ? stat.isFile() : stat.isDirectory()))
      throw Error('Missing file or unsafe link');
  }
  return full;
}

// Manifest entries are relative to the selected directory, never to the process.
export function assetFile(root, name) {
  if (
    typeof name !== 'string' ||
    name.split(/[\\/]/).some((part) => !part || part === '.' || part === '..' || part.includes(':'))
  )
    throw Error('Invalid asset name');
  return localPath(join(root, name));
}

export function mediaInput(file) {
  const path = localPath(file);
  const extension = extname(path).toLowerCase();
  const format = new Map([
    ['.mp4', 'mov'],
    ['.mov', 'mov'],
    ['.m4v', 'mov'],
    ['.webm', 'matroska'],
    ['.mkv', 'matroska'],
    ['.png', 'png_pipe'],
  ]).get(extension);
  if (!format) throw Error('Unsupported media file');
  return [
    '-protocol_whitelist',
    'file',
    '-f',
    format,
    ...(format === 'mov' ? ['-enable_drefs', '0'] : []),
    '-i',
    path,
  ];
}

export function trackerRoute(extra) {
  return (route) => {
    const request = route.request();
    const origin = 'http://127.0.0.1';
    const raw = request.url();
    const url = new URL(raw);
    if (
      request.method() !== 'GET' ||
      url.origin !== origin ||
      raw !== origin + url.pathname + url.search
    )
      return route.abort();
    if (url.pathname === '/' && !url.search)
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    const prefix = '/vendor/master-tracking/';
    if (url.pathname.startsWith(prefix)) {
      const name = url.pathname.slice(prefix.length);
      if (url.search || !assets.has(name)) return route.abort();
      return route.fulfill({ path: assetFile(tracker, name) });
    }
    return extra(route, url) ?? route.abort();
  };
}
