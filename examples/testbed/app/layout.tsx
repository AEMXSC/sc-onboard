import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { Footer, Header } from '@/components/SiteChrome';
import './globals.css';

export const metadata: Metadata = {
  title: 'Ridgeline Supply Co.',
  description: 'Farm, ranch and garden supplies (a fictional store for testing SC Onboard).',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <Header />
        <main>{children}</main>
        <Footer />
      </body>
    </html>
  );
}
