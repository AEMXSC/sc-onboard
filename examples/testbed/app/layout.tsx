import type { Metadata } from 'next';
import Script from 'next/script';
import type { ReactNode } from 'react';
import { Footer, Header } from '@/components/SiteChrome';
import './globals.css';

export const metadata: Metadata = {
  title: 'Ridgeline Supply Co.',
  description: 'Farm, ranch and garden supplies (a fictional store for testing SC Onboard).',
  other: { 'sc:site': 'aemxsc/sc-onboard-testbed' },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <Header />
        <main>{children}</main>
        <Footer />
        <Script src="https://main--sc-studio--aemxsc.aem.live/bridge.js" strategy="afterInteractive" defer />
      </body>
    </html>
  );
}
