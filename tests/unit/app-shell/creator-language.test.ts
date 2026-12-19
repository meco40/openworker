// @vitest-environment jsdom
import { createElement } from 'react';
import { cleanup, fireEvent, render, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Sidebar, { shellLanguage } from '@/components/Sidebar';
import { CreatorPreview } from '@/modules/app-shell/navigation';
import AppShellHeader from '@/modules/app-shell/components/AppShellHeader';
import { View } from '@/shared/domain/types';

afterEach(cleanup);

const header = (view: View, connected: boolean, stale = false) =>
  createElement(AppShellHeader, {
    lang: shellLanguage(view),
    gatewayConnectionState: connected ? 'connected' : 'disconnected',
    metricsState: { metrics: null, loading: true, stale, error: null },
  });

describe('Creator and Master shell language', () => {
  it.each([View.CREATOR, View.MASTER])(
    'localizes both menus for %s and switches back',
    (activeView) => {
      const onViewChange = vi.fn<(view: View) => void>();
      const sidebar = (view: View) =>
        createElement(Sidebar, {
          activeView: view,
          onViewChange,
          gatewayConnectionState: 'reconnecting',
        });
      const ui = render(sidebar(activeView), {
        wrapper: ({ children }) =>
          createElement(CreatorPreview.Provider, { value: true }, children),
      });
      const menu = ui.getByRole('navigation', { name: 'BetaClaw-Bereiche' });
      expect(menu.closest<HTMLElement>('[lang]')?.lang).toBe('de');
      expect(menu.querySelector('[aria-current="page"]')?.getAttribute('data-view')).toBe(
        activeView,
      );
      expect(ui.getByRole('status').textContent).toContain('Verbinde erneut');
      fireEvent.click(ui.getByRole('button', { name: 'Navigation öffnen' }));
      const drawer = within(ui.getByRole('dialog', { name: 'BetaClaw-Menü' }));
      expect(drawer.getByRole('button', { name: 'Navigation schließen' })).toBe(
        document.activeElement,
      );
      const inbox = drawer.getByRole('button', { name: 'Posteingang' });
      expect(inbox.title).toBe(inbox.textContent);
      fireEvent.click(inbox);
      expect(onViewChange).toHaveBeenCalledWith(View.CHAT);
      ui.rerender(sidebar(View.CHAT));
      expect(ui.getByRole('button', { name: 'Multi-Channel Inbox' }).title).toBe(
        'Multi-Channel Inbox',
      );
      expect(ui.getByRole('status').textContent).toContain('Reconnecting');
    },
  );

  it('distinguishes gateway and metrics status and keeps English labels elsewhere', () => {
    const ui = render(header(View.CREATOR, false));
    expect(ui.getByRole('banner').lang).toBe('de');
    expect(ui.getByRole('status').textContent).toBe('Getrennt');
    for (const label of ['Aktive Sitzungen', 'Vektorknoten', 'RAM-Belegung']) {
      expect(ui.getByText(label)).toBeTruthy();
    }
    ui.rerender(header(View.MASTER, true));
    expect(ui.getByRole('status').textContent).toBe('Prüfe Verbindung');
    ui.rerender(header(View.MASTER, true, true));
    expect(ui.getByRole('status').textContent).toBe('Eingeschränkt');
    ui.rerender(header(View.DASHBOARD, true));
    expect(ui.getByRole('status').textContent).toBe('Checking Bridge');
    expect(ui.getByText('Active Sessions')).toBeTruthy();
  });
});
