// Pure sentence splitting and cleanup helpers for low-latency streaming TTS.

const ABBREVIATIONS =
  /(?:^|[\s(])(?:[a-zäöü]|z\.\s?B|d\.\s?h|u\.\s?a|v\.\s?a|o\.\s?Ä|s\.\s?o|s\.\s?u|bzw|ca|nr|dr|prof|usw|etc|ggf|inkl|exkl|max|min|vgl|abs|abb|st|mio|mrd|tel|str|mr|mrs|ms|vs|eg|ie)\.$/iu;

const ORDINAL_OR_NUMBER = /(?:^|\s)\d+\.$/;
const MIN_SENTENCE_CHARS = 16;

export function cleanForSpeech(raw: string): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(^|\n)\s{0,3}#{1,6}\s+/g, '$1')
    .replace(/(^|\n)\s*[-*•]\s+/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  // Skip symbol-only / emoji-only chunks so local TTS never throws Empty speech (422).
  return /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : '';
}

function insideOpenFence(text: string): boolean {
  const matches = text.match(/```/g);
  return !!matches && matches.length % 2 === 1;
}

/**
 * Extracts completed sentences from a growing LLM stream buffer starting at `offset`.
 * Returns cleaned sentences ready for TTS and the new raw character offset.
 */
export function extractCompleteSentences(
  buffer: string,
  offset: number,
): { sentences: string[]; nextOffset: number } {
  if (offset >= buffer.length) return { sentences: [], nextOffset: offset };
  const sentences: string[] = [];
  let cursor = offset;

  while (cursor < buffer.length) {
    const rest = buffer.slice(cursor);
    let boundary = -1;

    for (let i = 0; i < rest.length; i++) {
      const ch = rest[i];

      if (ch === '\n') {
        const end = i + 1;
        const chunk = rest.slice(0, i);
        if (chunk.trim().length > 0 && !insideOpenFence(buffer.slice(0, cursor + end))) {
          boundary = end;
          break;
        }
        continue;
      }

      if (ch === '.' || ch === '!' || ch === '?') {
        let end = i + 1;
        while (end < rest.length && (rest[end] === '.' || rest[end] === '!' || rest[end] === '?')) {
          end++;
        }
        while (
          end < rest.length &&
          (rest[end] === '"' || rest[end] === '”' || rest[end] === '»' || rest[end] === ')')
        ) {
          end++;
        }
        // Require trailing whitespace to be sure the token/number/URL has finished streaming.
        if (end >= rest.length || !/\s/.test(rest[end])) continue;

        const candidate = rest.slice(0, end);
        if (ch === '.') {
          // Skip decimals (3.14) and abbreviations (z. B., Dr., 1.)
          if (ABBREVIATIONS.test(candidate) || ORDINAL_OR_NUMBER.test(candidate)) continue;
        }
        if (insideOpenFence(buffer.slice(0, cursor + end))) continue;

        const cleaned = cleanForSpeech(candidate);
        if (cleaned.length < MIN_SENTENCE_CHARS) continue;

        boundary = end + 1;
        break;
      }
    }

    if (boundary === -1) break;

    const cleaned = cleanForSpeech(rest.slice(0, boundary));
    cursor += boundary;
    if (cleaned) sentences.push(cleaned);
  }

  return { sentences, nextOffset: cursor };
}

/**
 * Splits a completed text into natural sentence chunks for pipelined local TTS playback.
 * Keeps the first chunk concise so speech begins immediately.
 */
export function splitForSpeech(text: string, maxChunkChars = 180): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= 140) {
    const cleaned = cleanForSpeech(trimmed);
    return cleaned ? [cleaned] : [];
  }

  const { sentences, nextOffset } = extractCompleteSentences(trimmed + ' ', 0);
  const tail = cleanForSpeech(trimmed.slice(Math.min(nextOffset, trimmed.length)));
  if (tail) sentences.push(tail);
  if (!sentences.length) {
    const cleaned = cleanForSpeech(trimmed);
    return cleaned ? [cleaned] : [];
  }

  // Keep the first sentence solo for lowest time-to-first-audio; group subsequent short sentences.
  const chunks: string[] = [sentences[0]];
  for (let i = 1; i < sentences.length; i++) {
    const current = sentences[i];
    const prev = chunks[chunks.length - 1];
    if (chunks.length > 1 && prev.length + 1 + current.length <= maxChunkChars) {
      chunks[chunks.length - 1] = `${prev} ${current}`;
    } else {
      chunks.push(current);
    }
  }
  return chunks;
}
