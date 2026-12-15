import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function read(relativePath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relativePath), 'utf8');
}

describe('master architecture guards', () => {
  it('keeps the Master view available from the app shell', () => {
    const source = read('src/modules/app-shell/components/AppShellViewContent.tsx');
    expect(source).toContain('currentView === View.MASTER');
  });
});
