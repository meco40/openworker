import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The GNM preview protocol is written three times: browser, gateway and GPU worker.
// Each side is correct on its own, so a one-sided change only breaks at runtime.
const source = (path: string) => readFileSync(path, 'utf8');
const browser = source('src/modules/master/avatar/gnm.ts');
const gateway = source('rust/crates/betaclaw-gateway/src/proxy/avatar_preview/gnm.rs');
const worker = source('avatar-engine/gnm-head/studio_preview.py');

function read(text: string, pattern: RegExp) {
  const match = pattern.exec(text);
  if (!match) throw Error(`Missing ${pattern}`);
  return match.slice(1).map(Number);
}

describe('GNM preview protocol', () => {
  it('uses the same frame counts in browser, gateway and worker', () => {
    const counts = [
      read(browser, /^const batch = (\d+);\r?\nconst lead = (\d+);\r?\nconst tail = (\d+);/m),
      read(
        gateway,
        /^const BATCH: usize = (\d+);\r?\nconst IDLE: usize = \d+;\r?\nconst LEAD: usize = (\d+);\r?\nconst TAIL: usize = (\d+);/m,
      ),
      read(worker, /^BATCH = (\d+)\r?\nLEAD = (\d+)\r?\nTAIL = (\d+)$/m),
    ];
    expect(counts[1]).toEqual(counts[0]);
    expect(counts[2]).toEqual(counts[0]);
    expect(read(gateway, /^const IDLE: usize = (\d+);/m)).toEqual(
      read(browser, /^const idleFrames = (\d+);/m),
    );
  });

  it('accepts the same control codes and viseme count on every side', () => {
    const [idle, speech] = read(gateway, /if data\.len\(\) == 2 \{ (\d+) \} else \{ (\d+) \}/);
    expect(read(worker, /limit = (\d+) if idle_req else (\d+)/)).toEqual([idle, speech]);
    expect(read(browser, /control >= (\d+)/)).toEqual([speech]);
    const [values] = read(gateway, /if count > (\d+) \|\|/);
    expect(read(browser, /marks\.length > (\d+)/)).toEqual([values / 3]);
  });
});
