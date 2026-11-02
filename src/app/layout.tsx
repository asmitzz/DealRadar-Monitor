import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'DealRadar Monitor — Source intelligence',
  description: 'Monitor deal sources, review posts and shortlist products in one workspace.',
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en-IN"><body>{children}</body></html>;
}
