import { LipsyncDe } from '../vendor/talkinghead/lipsync-de.mjs';

// SpeechSynthesis exposes word boundaries but no PCM. Start each German
// word at its reported offset, estimating only the timing inside the word.
export function createBrowserVisemes() {
  const converter = new LipsyncDe();
  let cues: { start: number; end: number; offset: number; key: string }[] = [];
  let origin = Infinity;
  let cursor = 0;
  function clear() {
    cues = [];
    cursor = 0;
    origin = Infinity;
  }
  function prepare(text: string) {
    clear();
    let t = 0;
    for (const match of text.matchAll(/[\p{L}\p{N}]+|[.,!?:;…]/gu)) {
      const word = match[0];
      if (/^[.,!?:;…]$/.test(word)) {
        t += word === ',' ? 120 : 225;
        continue;
      }
      const { visemes, durations } = converter.wordsToVisemes(converter.preProcessText(word)) as {
        visemes: string[];
        durations: number[];
      };
      for (const [i, name] of visemes.entries()) {
        const end = t + durations[i] * 67;
        cues.push({ start: t, end, offset: match.index, key: 'viseme_' + name });
        t = end;
      }
      t += 24;
    }
  }
  function boundary(offset: number) {
    const index = cues.findIndex((c) => c.offset >= offset);
    if (index < 0) return;
    cursor = index;
    origin = performance.now() - cues[index].start;
  }
  function current() {
    const time = performance.now() - origin;
    while (cursor < cues.length && cues[cursor].end <= time) cursor++;
    const cue = cues[cursor];
    return cue && time >= cue.start ? cue.key : 'viseme_sil';
  }
  return { prepare, clear, boundary, currentViseme: current, subscribe: () => () => {} };
}
