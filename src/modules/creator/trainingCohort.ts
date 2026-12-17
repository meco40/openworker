import type { Example, Source } from './training';

// Keep proof of the split in this browser only. Immutable take/row identities
// survive preview and selection updates; a fresh tracker pass gets new tokens.
// Neither the tokens nor any media, hashes or measurements enter a file.
type Batch = {
  train: Example[];
  test: Example[];
  trainEnds?: number[];
  testEnds?: number[];
};
type Clip = { take: symbol; role: 'train' | 'test'; start?: number; end?: number };
const tokens = new WeakMap<object, symbol>();
const prepared = new WeakMap<Batch, Clip[]>();
const fitted = new WeakMap<
  object,
  { clips: Clip[]; train: symbol[]; test: symbol[]; trainEnds: number[]; testEnds: number[] }
>();

function token(item: object) {
  let value = tokens.get(item);
  if (!value) {
    value = Symbol();
    tokens.set(item, value);
  }
  return value;
}

export function bindSources(batch: Batch, sources: Source[]) {
  const clips: Clip[] = [];
  for (const { role, take, segment } of sources) {
    if (!role || role === 'off' || !take) continue;
    const [start, end] = role === 'train' && segment ? segment : [];
    clips.push({ take: token(take), role, start, end });
  }
  prepared.set(batch, clips);
}

export function bindScores<T extends object>(batch: Batch, scores: T): T {
  const clips = prepared.get(batch);
  if (clips) {
    fitted.set(scores, {
      clips,
      train: batch.train.map(token),
      test: batch.test.map(token),
      trainEnds: batch.trainEnds?.slice() ?? [],
      testEnds: batch.testEnds?.slice() ?? [],
    });
  }
  return scores;
}

export function matchesCohort(scores: object, batch: Batch) {
  const measured = fitted.get(scores);
  const clips = prepared.get(batch);
  if (!measured || !clips || clips.length !== measured.clips.length) return false;
  for (const [i, clip] of clips.entries()) {
    const { take, role, start, end } = measured.clips[i];
    if (clip.take !== take || clip.role !== role || clip.start !== start || clip.end !== end)
      return false;
  }
  for (const group of ['train', 'test'] as const) {
    const key = group === 'train' ? 'trainEnds' : 'testEnds';
    const ends = batch[key];
    if (
      !ends ||
      ends.length !== measured[key].length ||
      ends.some((end, i) => end !== measured[key][i]) ||
      batch[group].length !== measured[group].length ||
      batch[group].some((row, i) => tokens.get(row) !== measured[group][i])
    )
      return false;
  }
  return true;
}
