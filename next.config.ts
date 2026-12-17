import type { NextConfig } from 'next';
import createBundleAnalyzer from '@next/bundle-analyzer';

const withBundleAnalyzer = createBundleAnalyzer({
  enabled: process.env.ANALYZE === 'true',
});

const isExport = process.env.NEXT_EXPORT === 'true';

// On a config reload an already running dev launcher may predate the two
// resolved port variables. Use its local callback port only if the Rust
// gateway confirms that it proxies this exact Next listener.
async function runningGatewayPort(ui: number) {
  const callback = process.env.NEXTAUTH_URL;
  if (!callback || !URL.canParse(callback)) return;
  const { hostname, port } = new URL(callback);
  if (
    !['localhost', '127.0.0.1', '[::1]', 'betaclaw.localhost'].includes(hostname) ||
    !port ||
    Number(port) === ui
  )
    return;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/__rust/health`, {
      redirect: 'error',
      signal: AbortSignal.timeout(1000),
    });
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) return;
    const status = await response.json();
    if (
      status.ok &&
      status.service === 'betaclaw-gateway' &&
      status.upstream === `http://127.0.0.1:${ui}`
    )
      return port;
  } catch {
    // Never redirect to an unverified listener.
  }
}

const nextConfig: NextConfig = {
  // Turbopack development chunks can have identical names across local
  // projects. Keep them out of other apps' /_next/static service worker caches.
  ...(process.env.BETACLAW_DEV_CHILD === 'web-ui' && !isExport
    ? { assetPrefix: '/_betaclaw' }
    : {}),
  ...(isExport ? { output: 'export', pageExtensions: ['tsx'] } : {}),
  images: { unoptimized: true },
  reactStrictMode: true,
  allowedDevOrigins: ['127.0.0.1', 'localhost', 'betaclaw.localhost'],
  // The Rust reverse proxy preserves Host. Only a direct visit to Next's
  // internal listener needs to move to the origin that owns /api and /ws.
  async redirects() {
    if (process.env.BETACLAW_DEV_CHILD !== 'web-ui') return [];
    const ui = Number(process.env.WEB_UI_PORT || process.env.PORT);
    const gateway = Number(process.env.GATEWAY_PORT || (await runningGatewayPort(ui)));
    if (
      ui === gateway ||
      ![ui, gateway].every((port) => Number.isInteger(port) && port > 0 && port <= 65535)
    )
      return [];

    return [
      {
        source: '/:path*',
        has: [
          {
            type: 'header',
            key: 'host',
            value: `(?:127\\.0\\.0\\.1|localhost|betaclaw\\.localhost|\\[::1\\]|0\\.0\\.0\\.0):${ui}`,
          },
        ],
        destination: `http://betaclaw.localhost:${gateway}/:path*`,
        permanent: false,
      },
    ];
  },
  async headers() {
    // Deliberately no script-src/style-src/connect-src: Next inline scripts, HMR and
    // three.js/mermaid would break. No Permissions-Policy: audio/microphone features are used.
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          {
            key: 'Content-Security-Policy',
            value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
          },
        ],
      },
    ];
  },
  webpack(config, { dev }) {
    if (dev) {
      config.watchOptions = {
        ...config.watchOptions,
        ignored: [
          '**/.local/**',
          '**/.playwright-cli/**',
          '**/coverage/**',
          '**/output/**',
          '**/playwright-report/**',
          '**/test-results/**',
        ],
      };
    }
    return config;
  },
  outputFileTracingExcludes: {
    '/*': [
      '.local/**',
      '.local/**/*.db',
      '.local/**/*.db-journal',
      '.local/**/*.db-shm',
      '.local/**/*.db-wal',
      '**/.codex/**',
      '**/.betaclaw/**',
      'demo/**',
      'backups/**',
      'workspaces/**',
      'coverage/**',
      'playwright-report/**',
      'test-results/**',
      'dist/**',
      'tests/**',
      'docs/**',
    ],
  },
};

// Exported files receive their security headers from the Rust gateway.
if (isExport) {
  delete nextConfig.headers;
  delete nextConfig.redirects;
}
export default withBundleAnalyzer(nextConfig);
