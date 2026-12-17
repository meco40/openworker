import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import { main } from '../../../scripts/avatar/prepare-creator-renderer.mjs';
import { testArtifactsPath } from '../../helpers/testArtifacts';

const runStills = vi.hoisted(() => vi.fn<(program: string, args: string[]) => void>());
vi.mock('node:child_process', () => ({ execFileSync: runStills }));
vi.mock('../../../scripts/avatar/creator-renderer-prep.mjs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../scripts/avatar/creator-renderer-prep.mjs')>()),
  readDataset: async () => ({ clips: [], photos: [{ path: source, bytes: 5, sha256 }] }),
}));
vi.mock('playwright', () => ({
  chromium: {
    launch: async () => ({
      newPage: async () => ({
        route: async () => {},
        goto: async () => {},
        evaluate: async () => {},
      }),
      close: async () => {},
    }),
  },
}));

const sha256 = createHash('sha256').update('photo').digest('hex');
let root: string;
let output: string;
let source: string;

beforeEach(async () => {
  root = await mkdtemp(testArtifactsPath('creator-prep-'));
  output = join(root, 'prepared');
  source = join(root, 'source.jpg');
  await writeFile(source, 'photo');
  return () => rm(root, { recursive: true, force: true });
});

function stills(dir: string, accepted = 1) {
  mkdirSync(dir);
  writeFileSync(join(dir, 'reference-01.rgb'), 'rgb');
  writeFileSync(join(dir, 'reference-01.json'), '{}');
  writeFileSync(join(dir, 'photo-report.json'), JSON.stringify({ accepted }));
}

it.each([{ args: [] }, { args: ['--size', '512'] }])(
  'prepares 512px mouth detail with $args',
  async ({ args }) => {
    runStills.mockImplementationOnce((_, [, dir]) => stills(dir));
    await main(['dataset.json', output, '--appearance', '--mouth-detail', ...args]);
    expect((await readdir(output)).sort()).toEqual(['frames.json', 'photos']);
    expect(JSON.parse(await readFile(join(output, 'frames.json'), 'utf8'))).toMatchObject({
      width: 512,
      height: 512,
      version: 2,
      trainingPhotos: [sha256],
    });
    expect(await readFile(join(output, 'photos', 'reference-01.rgb'), 'utf8')).toBe('rgb');
  },
);

it.each([
  { args: ['--appearance', '--size', '128'] },
  { args: ['--appearance', '--size', '256'] },
  { args: ['--motion-only'] },
])('rejects mouth detail with $args', async ({ args }) => {
  await expect(main(['dataset.json', output, '--mouth-detail', ...args])).rejects.toThrow(/Usage/);
});

it.each(['child failure', 'rejected photo', 'changed source'])(
  'removes temporary photo files after %s',
  async (failure) => {
    runStills.mockImplementationOnce((_, [, dir]) => {
      stills(dir, failure === 'rejected photo' ? 0 : 1);
      if (failure === 'child failure') throw Error('failed');
      if (failure === 'changed source') writeFileSync(source, 'other');
    });
    await expect(main(['dataset.json', output, '--appearance'])).rejects.toThrow(/photo|SHA-256/);
    expect(await readdir(root)).toEqual(['source.jpg']);
  },
);

it('rolls back photos on manifest collision and preserves unrelated files', async () => {
  runStills.mockImplementationOnce((_, [, dir]) => {
    stills(dir);
    writeFileSync(join(dir, 'keep.txt'), 'keep');
    writeFileSync(join(output, 'frames.json'), 'existing');
  });
  await expect(main(['dataset.json', output, '--appearance'])).rejects.toMatchObject({
    code: 'EEXIST',
  });
  expect(await readFile(join(output, 'frames.json'), 'utf8')).toBe('existing');
  expect(await readdir(join(output, 'photos'))).toEqual(['keep.txt']);
});

it('preserves a concurrently created photo directory even with matching file names', async () => {
  const existing = join(output, 'photos');
  runStills.mockImplementationOnce((_, [, dir]) => {
    mkdirSync(existing);
    writeFileSync(join(existing, 'reference-01.rgb'), 'existing');
    stills(dir);
  });
  await expect(main(['dataset.json', output, '--appearance'])).rejects.toMatchObject({
    syscall: 'rename',
  });
  expect(await readdir(output)).toEqual(['photos']);
  expect(await readFile(join(existing, 'reference-01.rgb'), 'utf8')).toBe('existing');
});
