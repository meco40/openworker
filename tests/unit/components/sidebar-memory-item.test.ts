import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import Sidebar from '@/components/Sidebar';
import { View } from '@/shared/domain/types';

describe('Sidebar memory navigation', () => {
  it('keeps Memory available without an operator profile', () => {
    const html = renderToStaticMarkup(
      createElement(Sidebar, {
        activeView: View.DASHBOARD,
        onViewChange: () => {},
      }),
    );
    const navLabels = Array.from(
      html.matchAll(/<span class="font-medium[^"]*">([^<]+)<\/span>/g),
      ([, label]) => label,
    );

    expect(navLabels).toContain('Memory');
    expect(navLabels).not.toContain('Operator Profile');
    expect(navLabels).not.toContain('SaaS Identity');
    expect(navLabels).not.toContain('Team Collaboration');
  });
});
