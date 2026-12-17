import { createServer } from 'node:net';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import {
  formatDevServerLine,
  resolveDevPorts,
  updateLocalOrigins,
} from '../../../scripts/dev-ports.mjs';

for (const host of ['::1', '::']) {
  it(`avoids a second app listening on IPv6 ${host} only`, async (ctx) => {
    const other = createServer((socket) => socket.end());
    try {
      other.listen({ host, port: 0, ipv6Only: true });
      await once(other, 'listening');
      const address = other.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP');
      const ports = await resolveDevPorts(address.port, 3001, true);
      expect(ports.gatewayPort).toBeGreaterThan(address.port);
      expect(other.listening).toBe(true);
    } catch (error) {
      if (['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes((error as NodeJS.ErrnoException).code ?? ''))
        ctx.skip();
      throw error;
    } finally {
      other.close();
    }
  });
}

it('advertises only the selected gateway URL in the Next.js banner', () => {
  expect(
    formatDevServerLine('\x1b[1m- Local:         http://127.0.0.1:3001\x1b[0m', 3002, 3001),
  ).toBe('- BetaClaw:      http://betaclaw.localhost:3002');
  expect(formatDevServerLine('- Network:       http://127.0.0.1:3001', 3002, 3001)).toBe(
    '- Next.js intern: Port 3001 (UI und HMR)',
  );
  for (const line of [
    '- Local: http://localhost:9000',
    'Error: http://127.0.0.1:3001',
    '✓ Ready',
  ]) {
    expect(formatDevServerLine(line, 3002, 3001)).toBe(line);
  }
});

it.each([
  [[], 3000, 3001],
  [[3000], 3002, 3001],
  [[3001], 3000, 3002],
  [[3000, 3001], 3002, 3003],
] as const)('skips busy ports %j', async (busy, gatewayPort, uiPort) => {
  const occupied = new Set<number>(busy);
  expect(
    await resolveDevPorts(3000, 3001, false, async (port: number) => !occupied.has(port)),
  ).toEqual({ gatewayPort, uiPort });
});

it('keeps the gateway preference when both ports are identical', async () => {
  expect(await resolveDevPorts(3100, 3100, false, async () => true)).toEqual({
    gatewayPort: 3100,
    uiPort: 3101,
  });
});

it('does not reserve a UI port in static mode', async () => {
  expect(await resolveDevPorts(3000, 3001, true, async (port: number) => port !== 3000)).toEqual({
    gatewayPort: 3001,
    uiPort: undefined,
  });
});

it('only adjusts local callback URLs', () => {
  const env = {
    NEXTAUTH_URL: 'http://localhost:3000/api/auth',
    APP_URL: 'https://example.org:3000',
  };
  updateLocalOrigins(env, 3000, 3002);
  expect(env.NEXTAUTH_URL).toBe('http://betaclaw.localhost:3002/api/auth');
  expect(env.APP_URL).toBe('https://example.org:3000');
});

it('isolates the browser origin even when the preferred port is free', () => {
  const env = {
    NEXTAUTH_URL: 'http://127.0.0.1:3000',
    APP_URL: 'http://localhost:8300',
  };
  updateLocalOrigins(env, 3000, 3000);
  expect(env.NEXTAUTH_URL).toBe('http://betaclaw.localhost:3000/');
  expect(env.APP_URL).toBe('http://localhost:8300');
});
