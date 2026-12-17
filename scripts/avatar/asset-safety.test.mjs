import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assetFile, localPath, mediaInput, trackerRoute } from './asset-safety.mjs';

const { test } = process.env.VITEST ? await import('vitest') : await import('node:test');

function fixture(check) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'avatar-assets-'));
  try {
    const scan = join(root, 'scan');
    mkdirSync(scan);
    writeFileSync(join(scan, 'a b.mp4'), '');
    writeFileSync(join(root, 'private.png'), '');
    check(root, scan);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('only exact local GET requests can fetch tracking code and models', async () => {
  const handle = trackerRoute(() => undefined);
  const request = (url, method = 'GET') =>
    handle({
      request: () => ({ url: () => url, method: () => method }),
      fulfill: async (response) => response,
      abort: async () => false,
    });
  const prefix = 'http://127.0.0.1/vendor/master-tracking/';
  assert.equal((await request('http://127.0.0.1/')).contentType, 'text/html');
  assert.equal(await request(prefix + 'vision-local.mjs', 'POST'), false);
  for (const url of [
    'https://example.invalid/vendor/master-tracking/vision-local.mjs',
    prefix + 'unknown.js',
    prefix + 'LICENSE',
    prefix + '../private.png',
    prefix + '%2e%2e/private.png',
    prefix + 'wasm%2fvision_wasm_internal.js',
    prefix + 'wasm/../vision-local.mjs',
    prefix + 'vision-local.mjs?file=secret',
  ])
    assert.equal(await request(url), false);
});

test('portrait manifests cannot name absolute paths, streams, or parents', () => {
  fixture((root, scan) => {
    assert.equal(assetFile(scan, 'a b.mp4'), join(scan, 'a b.mp4'));
    for (const name of [
      join(root, 'private.png'),
      '../private.png',
      '..\\private.png',
      'C:\\private.png',
      '//server/private.png',
      'a b.mp4:hidden.png',
      null,
    ]) {
      assert.throws(() => assetFile(scan, name));
    }
  });
});

test('directory links cannot redirect reads or new writes', () => {
  fixture((root, scan) => {
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'photo.png'), '');
    symlinkSync(outside, join(scan, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => assetFile(scan, 'linked/photo.png'), /unsafe link/);
    assert.throws(() => localPath(join(scan, 'linked', 'new.json'), true), /unsafe link/);
    if (process.platform === 'win32') {
      execFileSync(
        'pwsh',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          [
            "$ErrorActionPreference='Stop'",
            '. ./asset-safety.ps1',
            'foreach ($check in {Resolve-AvatarPath $env:SCAN -Tree}, {Resolve-AvatarPath "$env:SCAN/linked/new.json"}) {',
            '  try { & $check } catch { if ($_.Exception.Message -match "Reparse") { continue }; throw }',
            "  throw 'Accepted a junction'",
            '}',
            'exit 0',
          ].join('\n'),
        ],
        { stdio: 'inherit', cwd: import.meta.dirname, env: { ...process.env, SCAN: scan } },
      );
    }
  });
});

test('local demuxers only, no network, playlists or device names', () => {
  fixture((root, scan) => {
    const file = join(scan, 'a b.mp4');
    assert.deepEqual(mediaInput(file), [
      '-protocol_whitelist',
      'file',
      '-f',
      'mov',
      '-enable_drefs',
      '0',
      '-i',
      file,
    ]);
    assert.equal(mediaInput(join(root, 'private.png'))[3], 'png_pipe');
    const list = join(scan, 'list.m3u8');
    writeFileSync(list, '');
    for (const path of [
      list,
      'http://example.invalid/a.mp4',
      'file:clip.mp4',
      'pipe:0',
      '//server/a.mp4',
      'NUL.mp4',
    ])
      assert.throws(() => mediaInput(path));
  });
});

test(
  'PowerShell repeats the local input restriction for each stream',
  { skip: process.platform !== 'win32' },
  () => {
    fixture((root, scan) => {
      execFileSync(
        'pwsh',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          [
            "$ErrorActionPreference='Stop'",
            '. ./asset-safety.ps1',
            'function ffmpeg { $args }',
            '$clip = Join-Path $env:SCAN "a b.mp4"',
            '$actual = Invoke-AvatarMedia ffmpeg -i $clip -i $clip -t 1 "-frames:v" 1 -f null -',
            '$expected = @("-protocol_whitelist","file","-f","mov","-enable_drefs","0","-i",$clip) * 2 + @("-t",1,"-frames:v",1,"-f","null","-")',
            'if (($actual -join "|") -ne ($expected -join "|")) { throw "Unsafe FFmpeg arguments" }',
          ].join('\n'),
        ],
        { stdio: 'inherit', cwd: import.meta.dirname, env: { ...process.env, SCAN: scan } },
      );
    });
  },
);
