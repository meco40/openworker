// @vitest-environment-options {"url":"http://betaclaw.localhost:3002/"}
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import HomePage from '../../../app/page';
import Sidebar from '@/components/Sidebar';
import { UITab } from '@/components/config/components/tabs/UITab';
import { useMasterPreview, useViewNavigation } from '@/modules/app-shell/navigation';
import type { ConnectionState } from '@/modules/gateway/ws-client';
import { resolveInitialNavigation } from '@/shared/config/uiRuntimeConfig';
import { View } from '@/shared/domain/types';

vi.mock('@/modules/app-shell/AppShell', () => ({ default: Shell }));
const listeners = new Set<(state: ConnectionState) => void>();
vi.mock('@/modules/gateway/ws-client', () => ({
  getGatewayClient: () => ({
    onStateChange(listener: (state: ConnectionState) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  }),
}));

async function gatewayState(state: ConnectionState) {
  await act(async () => listeners.forEach((listener) => listener(state)));
}

function Shell({ initialView }: { initialView: View }) {
  const { currentView, navigate } = useViewNavigation(initialView);
  return (
    <>
      <output data-testid="view" data-preview={useMasterPreview()}>
        {currentView}
      </output>
      <Sidebar activeView={currentView} onViewChange={navigate} />
      <button onClick={() => navigate(View.CREATOR)}>Go</button>
      <UITab
        parsedConfig={null}
        simpleModeDisabled={false}
        fieldErrorFor={() => null}
        updateConfigDraft={() => {}}
      />
    </>
  );
}

const capabilities = { creatorPreview: true };
const config = { ui: { defaultView: 'creator' }, capabilities };
const enabled = { ok: true, config, capabilities };
const request = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('NEXT_PUBLIC_MASTER_PREVIEW', 'lam');
  vi.stubGlobal('fetch', request.mockReset());
  history.replaceState(null, '', '/?view=creator&creatorPreview=true');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
});

describe('Creator preview gate', () => {
  it.each([
    ['editable config only', { ok: true, config }],
    ['string', { ...enabled, capabilities: { creatorPreview: 'true' } }],
    ['false', { ...enabled, capabilities: { creatorPreview: false } }],
    ['failed config', { ...enabled, ok: false }],
    ['missing config', { ok: true, capabilities }],
    ['production', enabled],
    ['401', enabled],
    ['bad JSON', null],
    ['offline', null],
  ] as const)('blocks direct, default and programmatic entry for %s', async (reason, body) => {
    if (reason === 'production') vi.stubEnv('NODE_ENV', 'production');
    if (reason === 'offline') request.mockRejectedValueOnce(Error('offline'));
    else
      request.mockResolvedValueOnce(
        new Response(reason === 'bad JSON' ? '{' : JSON.stringify(body), {
          status: reason === '401' ? 401 : 200,
        }),
      );
    render(<HomePage />);
    const view = await screen.findByTestId('view');
    expect(view).toHaveTextContent('dashboard');
    expect(view).toHaveAttribute('data-preview', 'false');
    expect(screen.queryByRole('option', { name: 'creator' })).toBeNull();
    fireEvent.click(screen.getByText('Master'));
    const url = location.href;
    fireEvent.click(screen.getByText('Go'));
    expect(view).toHaveTextContent('master');
    expect(location.href).toBe(url);
    fireEvent.click(screen.getByRole('button', { name: 'Navigation öffnen' }));
    expect(screen.queryByText('Creator')).toBeNull();
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/config', { cache: 'no-store' });
  });

  it('allows dev navigation in both menus but keeps Creator out of saved defaults', async () => {
    request.mockResolvedValueOnce(Response.json(enabled));
    render(<HomePage />);
    const view = await screen.findByTestId('view');
    expect(view).toHaveTextContent('creator');
    expect(view).toHaveAttribute('data-preview', 'true');
    const defaults = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Default view' });
    expect(Array.from(defaults.options, (option) => option.value)).toEqual(
      Object.values(View).filter((value) => value !== View.CREATOR),
    );
    fireEvent.click(screen.getByText('Master'));
    fireEvent.click(screen.getByRole('button', { name: 'Navigation öffnen' }));
    expect(screen.getAllByText('Creator')).toHaveLength(2);
    fireEvent.click(screen.getAllByText('Creator')[1]);
    expect(view).toHaveTextContent('creator');
    expect(location.search).toContain('view=creator');
  });

  it('keeps Creator mounted through a short reconnect and cancels expiry on revalidation', async () => {
    request
      .mockResolvedValueOnce(Response.json(enabled))
      .mockResolvedValueOnce(Response.json(enabled));
    render(<HomePage />);
    const view = await screen.findByTestId('view');
    vi.useFakeTimers();
    await gatewayState('reconnecting');
    act(() => vi.advanceTimersByTime(1200));
    await gatewayState('connecting');
    expect(view).toHaveTextContent('creator');
    await gatewayState('connected');
    expect(request).toHaveBeenCalledTimes(2);
    act(() => vi.advanceTimersByTime(5000));
    expect(view).toHaveTextContent('creator');
  });

  it('bounds the grace period across retries and revokes immediately on disconnect', async () => {
    request
      .mockResolvedValueOnce(Response.json(enabled))
      .mockResolvedValueOnce(Response.json(enabled));
    render(<HomePage />);
    const view = await screen.findByTestId('view');
    vi.useFakeTimers();
    await gatewayState('reconnecting');
    act(() => vi.advanceTimersByTime(3000));
    await gatewayState('connecting');
    await gatewayState('reconnecting');
    expect(view).toHaveTextContent('creator');
    act(() => vi.advanceTimersByTime(2000));
    expect(view).toHaveTextContent('dashboard');
    await gatewayState('connected');
    expect(view).toHaveTextContent('creator');
    await gatewayState('disconnected');
    expect(view).toHaveTextContent('dashboard');
  });

  it('revokes on failed recheck and checks once per reconnect without resetting navigation', async () => {
    request
      .mockResolvedValueOnce(Response.json(enabled))
      .mockResolvedValueOnce(Response.json(enabled, { status: 401 }))
      .mockResolvedValueOnce(Response.json(enabled));
    const ui = render(<HomePage />);
    const view = await screen.findByTestId('view');
    await gatewayState('connecting');
    await gatewayState('connected');
    expect(view).toHaveTextContent('creator');
    await gatewayState('reconnecting');
    expect(view).toHaveTextContent('creator');
    await gatewayState('connecting');
    expect(request).toHaveBeenCalledTimes(1);
    await gatewayState('connected');
    expect(request).toHaveBeenCalledTimes(2);
    expect(view).toHaveAttribute('data-preview', 'false');
    fireEvent.click(screen.getByText('Go'));
    expect(view).toHaveTextContent('dashboard');
    fireEvent.click(screen.getByText('Master'));
    await gatewayState('disconnected');
    await gatewayState('connected');
    expect(request).toHaveBeenCalledTimes(3);
    expect(view).toHaveAttribute('data-preview', 'true');
    expect(view).toHaveTextContent('master');
    ui.unmount();
    expect(listeners.size).toBe(0);
  });

  it('ignores a late grant from a previous connection', async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    request
      .mockResolvedValueOnce(Response.json(enabled))
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(Response.json({ ok: true, config }));
    render(<HomePage />);
    const view = await screen.findByTestId('view');
    await gatewayState('reconnecting');
    await gatewayState('connected');
    expect(view).toHaveAttribute('data-preview', 'true');
    await gatewayState('reconnecting');
    await gatewayState('connected');
    await act(async () => finish(Response.json(enabled)));
    expect(request).toHaveBeenCalledTimes(3);
    expect(view).toHaveAttribute('data-preview', 'false');
    expect(view).toHaveTextContent('dashboard');
  });

  it('keeps Master and other defaults available independently of preview assets', () => {
    vi.stubEnv('NEXT_PUBLIC_MASTER_PREVIEW', '');
    const chat = { ok: true, config: { ui: { defaultView: 'chat' } } };
    expect(resolveInitialNavigation('master', null).initialView).toBe(View.MASTER);
    expect(resolveInitialNavigation('creator', chat).initialView).toBe(View.CHAT);
    expect(resolveInitialNavigation('creator', { ...chat, capabilities }).initialView).toBe(
      View.CREATOR,
    );
  });
});
