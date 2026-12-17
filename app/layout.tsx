import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { AppClientProviders } from '@/components/providers/AppClientProviders';
import './globals.css';

export const metadata: Metadata = {
  title: 'BetaClaw Gateway',
  description: 'BetaClaw Gateway Control Plane',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: ReactNode;
}>) {
  return (
    <html lang="en">
      {process.env.BETACLAW_DEV_CHILD === 'web-ui' && process.env.NODE_ENV === 'development' && (
        <head>
          {/* A previous localhost worker can forward a navigation as a plain fetch.
              Move the document before hydration even when the HTTP redirect was lost. */}
          <script>{`
            if (['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(location.hostname)) {
              const target = new URL(location.href);
              target.hostname = 'betaclaw.localhost';
              location.replace(target.href);
            }
          `}</script>
        </head>
      )}
      <body>
        <AppClientProviders>{children}</AppClientProviders>
      </body>
    </html>
  );
}
