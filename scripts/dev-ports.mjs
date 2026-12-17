import net from 'node:net';
import { stripVTControlCharacters } from 'node:util';

// A port alone does not isolate a project from a previous localhost service worker.
const devHost = 'betaclaw.localhost';

export function devOrigin(port) {
  return `http://${devHost}:${port}`;
}

// Next advertises its private listener as the app URL in the startup banner.
export function formatDevServerLine(line, gatewayPort, uiPort) {
  const banner = /^-\s+(Local|Network):\s+https?:\/\/[^/\s]+:(\d+)\/?$/.exec(
    stripVTControlCharacters(line).trim(),
  );
  if (!banner || Number(banner[2]) !== uiPort) return line;
  return banner[1] === 'Local'
    ? `- BetaClaw:      ${devOrigin(gatewayPort)}`
    : `- Next.js intern: Port ${uiPort} (UI und HMR)`;
}

function canBind(port, host) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', (error) => {
      if (host === '::1' && ['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)) resolve(true);
      else if (error.code === 'EADDRINUSE' || error.code === 'EACCES') resolve(false);
      else reject(error);
    });
    probe.listen({ port, host, ipv6Only: host === '::1' }, () => probe.close(() => resolve(true)));
  });
}

// Windows can allow a loopback bind even though a wildcard listener already
// answers connections. Browsers can reach either family for *.localhost.
function answers(port, host) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const finish = (busy) => {
      socket.destroy();
      resolve(busy);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(500, () => finish(true));
  });
}

async function isFree(port) {
  for (const host of ['127.0.0.1', '::1']) {
    if ((await answers(port, host)) || !(await canBind(port, host))) return false;
  }
  return true;
}

async function findPort(preferred, reserved, probe) {
  if (!Number.isInteger(preferred) || preferred < 1 || preferred > 65535) {
    throw new Error(`Invalid development port: ${preferred}`);
  }
  for (let port = preferred; port < Math.min(preferred + 100, 65536); port++) {
    if (port !== reserved && (await probe(port))) return port;
  }
  throw new Error(`No available port starting at ${preferred}. Set GATEWAY_PORT or WEB_UI_PORT.`);
}

export async function resolveDevPorts(gateway, ui, isStatic, probe = isFree) {
  const gatewayPort = await findPort(gateway, isStatic || gateway === ui ? undefined : ui, probe);
  const uiPort = isStatic ? undefined : await findPort(ui, gatewayPort, probe);
  return { gatewayPort, uiPort };
}

export function updateLocalOrigins(env, preferred, port) {
  for (const key of ['NEXTAUTH_URL', 'APP_URL']) {
    if (!env[key] || !URL.canParse(env[key])) continue;
    const url = new URL(env[key]);
    if (!['localhost', '127.0.0.1', '[::1]', devHost].includes(url.hostname)) continue;
    if (![3000, preferred, port].includes(Number(url.port))) continue;
    url.hostname = devHost;
    url.port = String(port);
    env[key] = url.href;
  }
}
