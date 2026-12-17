import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createAvatarDataset,
  readAvatarDataset,
  saveAvatarDataset,
} from '@/modules/creator/avatarDataset';
import { hashBlob } from '@/modules/creator/hashBlob';
import { mediaFiles } from '@/modules/creator/media';
import { analyzeVoice } from '@/modules/creator/training';

const chunk = 1024 * 1024;
const name = 'Test.bcdataset';
const options = { kind: 'motion', rights: true, separateRecordings: true } as const;
const video = (data: BlobPart) => new File([data], 'test.mp4', { type: 'video/mp4' });
const clips = [
  { role: 'motion-train', file: video(new Uint8Array(chunk + 57)) },
  { role: 'motion-eval', file: video('test') },
] as const;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('matches SHA-256 across padding and chunk boundaries without reading the whole source', async () => {
  const data = Uint8Array.from({ length: chunk * 2 + 57 }, (_, i) => i % 251);
  for (const size of [0, 1, 55, 56, 63, 64, 65, chunk, data.length]) {
    const bytes = data.subarray(0, size);
    const file = new Blob([bytes]);
    const read = vi.spyOn(file, 'arrayBuffer');
    const slice = vi.spyOn(file, 'slice');
    expect(await hashBlob(file)).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(read).not.toHaveBeenCalled();
    expect(slice).toHaveBeenCalledTimes(Math.ceil(size / chunk));
  }
});

it('stops hashing after an in-flight read is cancelled', async () => {
  const controller = new AbortController();
  const file = clips[0].file;
  const slice = vi.spyOn(file, 'slice');
  const pending = hashBlob(file, controller.signal);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(slice).toHaveBeenCalledTimes(1);
});

function installPicker() {
  const write = vi.fn<(part: Blob) => Promise<void>>(async () => {});
  const close = vi.fn<() => Promise<void>>(async () => {});
  const abort = vi.fn<() => Promise<void>>(async () => {});
  const createWritable = async () => ({ write, close, abort });
  const picker = vi
    .fn<() => Promise<{ createWritable: typeof createWritable }>>()
    .mockResolvedValue({ createWritable });
  vi.stubGlobal('window', { showSaveFilePicker: picker });
  Object.assign(window, { top: window });
  return { write, close, abort, picker };
}

it('streams bounded chunks and re-imports the exact same archive as the Blob fallback', async () => {
  const fallback = await saveAvatarDataset(name, clips, options);
  expect(fallback).toBeInstanceOf(Blob);
  const { write, close, picker } = installPicker();
  const pending = saveAvatarDataset(name, clips, options);
  expect(picker).toHaveBeenCalledWith(expect.objectContaining({ suggestedName: name }));
  await expect(pending).resolves.toBeUndefined();
  expect(close).toHaveBeenCalledOnce();
  const parts = write.mock.calls.map(([part]) => part);
  expect(parts.every((part) => part.size <= chunk)).toBe(true);
  const saved = new Blob(parts);
  const restored = await readAvatarDataset(saved, new AbortController().signal);
  expect(restored.clips.map(({ file }) => file.size)).toEqual([chunk + 57, 4]);
  const again = await createAvatarDataset(restored.clips, options);
  const expected = await hashBlob(fallback!);
  expect(await hashBlob(saved)).toBe(expected);
  expect(await hashBlob(again)).toBe(expected);
});

it('propagates picker cancellation before hashing or writing', async () => {
  const { picker, write } = installPicker();
  picker.mockRejectedValueOnce(new DOMException('Cancel', 'AbortError'));
  const slice = vi.spyOn(clips[0].file, 'slice');
  await expect(saveAvatarDataset(name, clips, options)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(slice).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

it('aborts instead of committing a partial archive on cancellation or write failure', async () => {
  const { write, abort, close } = installPicker();
  const controller = new AbortController();
  write.mockImplementationOnce(async () => controller.abort());
  await expect(
    saveAvatarDataset(name, clips, { ...options, signal: controller.signal }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(write).toHaveBeenCalledOnce();
  write.mockRejectedValueOnce(Error('full'));
  await expect(saveAvatarDataset(name, clips, options)).rejects.toThrow('full');
  expect(abort).toHaveBeenCalledTimes(2);
  expect(close).not.toHaveBeenCalled();
});

it('filters over 150 MB before MIME inference or scanning', () => {
  const ok = video('ok');
  const large = new File(['large'], 'clip.mp4');
  Object.defineProperty(ok, 'size', { value: 150_000_000 });
  Object.defineProperty(large, 'size', { value: 150_000_001 });
  for (const videosOnly of [false, true]) expect(mediaFiles([large, ok], videosOnly)).toEqual([ok]);
  const photo = new File(['photo'], 'photo.jpg');
  Object.defineProperty(photo, 'size', { value: 20 * 1024 * 1024 + 1 });
  expect(mediaFiles([photo, ok])).toEqual([ok]);
});

it('preserves the original Float32 downmix digest for distinct channels', async () => {
  const channels = [0.2, 0.3, 0.5].map((rate) =>
    Float32Array.from({ length: 24000 }, (_, i) => Math.sin(i * rate)),
  );
  const mono = new Float32Array(24000);
  for (const channel of channels)
    for (let i = 0; i < mono.length; i++) mono[i] += channel[i] / channels.length;
  const pcm = Int16Array.from(mono, (sample) => Math.round(sample * 32767));
  vi.stubGlobal(
    'OfflineAudioContext',
    class {
      async decodeAudioData() {
        return {
          duration: 1,
          length: mono.length,
          numberOfChannels: channels.length,
          getChannelData: (i: number) => channels[i],
        };
      }
    },
  );
  const take = await analyzeVoice(video('audio'), [], 640, 1, new AbortController().signal);
  expect(take.hash).toBe(createHash('sha256').update(pcm).digest('hex'));
});
