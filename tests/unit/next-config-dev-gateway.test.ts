import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, expect, it, vi } from 'vitest';
import nextConfig from '../../next.config';
import { resolveDevPorts } from '../../scripts/dev-ports.mjs';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('isolates dev assets from other local apps without changing static export paths', async () => {
  vi.stubEnv('BETACLAW_DEV_CHILD', 'web-ui');
  vi.stubEnv('NEXT_EXPORT', 'false');
  vi.resetModules();
  expect((await import('../../next.config')).default.assetPrefix).toBe('/_betaclaw');
  vi.stubEnv('NEXT_EXPORT', 'true');
  vi.resetModules();
  expect((await import('../../next.config')).default.assetPrefix).toBeUndefined();
});

it.each([
  [[], 3000, 3001],
  [[3000], 3002, 3001],
  [[3000, 3001], 3002, 3003],
] as const)(
  'redirects only the internal listener with busy ports %j',
  async (busy, gateway, ui) => {
    const taken = new Set<number>(busy);
    const ports = await resolveDevPorts(
      3000,
      3001,
      false,
      async (port: number) => !taken.has(port),
    );
    vi.stubEnv('BETACLAW_DEV_CHILD', 'web-ui');
    vi.stubEnv('WEB_UI_PORT', String(ports.uiPort));
    vi.stubEnv('GATEWAY_PORT', String(ports.gatewayPort));

    const [route] = (await nextConfig.redirects?.()) ?? [];
    expect(route).toMatchObject({
      source: '/:path*',
      has: [{ type: 'header', key: 'host' }],
      destination: `http://betaclaw.localhost:${gateway}/:path*`,
      permanent: false,
    });
    vi.stubGlobal('AsyncLocalStorage', AsyncLocalStorage);
    const { unstable_getResponseFromNextConfig } = await import('next/experimental/testing/server');
    const request = (host: string) =>
      unstable_getResponseFromNextConfig({
        url: `http://${host}/login?from=test`,
        nextConfig,
      });
    expect((await request(`127.0.0.1:${ui}`)).status).toBe(307);
    expect((await request(`localhost:${ui}`)).status).toBe(307);
    expect((await request(`betaclaw.localhost:${ui}`)).status).toBe(307);
    expect((await request(`betaclaw.localhost:${gateway}`)).status).toBe(200);
    expect((await request(`127.0.0.1:${gateway}`)).status).toBe(200);
    expect((await request(`example.org:${ui}`)).status).toBe(200);
  },
);

it('does not redirect a standalone Next process or guess an unresolved gateway', async () => {
  vi.stubEnv('NEXTAUTH_URL', '');
  vi.stubEnv('BETACLAW_DEV_CHILD', 'gateway');
  vi.stubEnv('WEB_UI_PORT', '3001');
  vi.stubEnv('GATEWAY_PORT', '3000');
  expect(await nextConfig.redirects?.()).toEqual([]);
  vi.stubEnv('BETACLAW_DEV_CHILD', 'web-ui');
  for (const port of [undefined, '3001', '65536', '3000/path']) {
    vi.stubEnv('GATEWAY_PORT', port);
    expect(await nextConfig.redirects?.()).toEqual([]);
  }
});

const health = (upstream: string) =>
  Response.json({ ok: true, service: 'betaclaw-gateway', upstream });

it('recovers the gateway of a running dev stack after Next reloads its config', async () => {
  vi.stubEnv('BETACLAW_DEV_CHILD', 'web-ui');
  vi.stubEnv('WEB_UI_PORT', '');
  vi.stubEnv('GATEWAY_PORT', '');
  vi.stubEnv('PORT', '3001');
  vi.stubEnv('NEXTAUTH_URL', 'http://localhost:3002/api/auth');
  const probe = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(health('http://127.0.0.1:3001'))
    .mockResolvedValueOnce(health('http://127.0.0.1:3003'))
    .mockResolvedValueOnce(new Response('<!DOCTYPE html>', { status: 404 }))
    .mockRejectedValueOnce(new Error('offline'));
  vi.stubGlobal('fetch', probe);

  expect(await nextConfig.redirects?.()).toMatchObject([
    { destination: 'http://betaclaw.localhost:3002/:path*', permanent: false },
  ]);
  expect(probe).toHaveBeenCalledWith(
    'http://127.0.0.1:3002/__rust/health',
    expect.objectContaining({ redirect: 'error' }),
  );
  expect(await nextConfig.redirects?.()).toEqual([]);
  expect(await nextConfig.redirects?.()).toEqual([]);
  expect(await nextConfig.redirects?.()).toEqual([]);
  vi.stubEnv('NEXTAUTH_URL', 'https://example.org:3002');
  expect(await nextConfig.redirects?.()).toEqual([]);
  expect(probe).toHaveBeenCalledTimes(4);
});
