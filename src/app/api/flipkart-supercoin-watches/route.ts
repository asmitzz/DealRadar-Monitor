import { NextResponse } from 'next/server';
import { readFlipkartSupercoinWatchSnapshot } from '@/lib/flipkart-supercoin-watch-snapshot';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const serviceUrl = process.env.FLIPKART_SCRAPLING_API_URL?.replace(/\/$/, '');
    if (serviceUrl) {
      try {
        const response = await fetch(`${serviceUrl}/v1/deals/watches`, {
          cache: 'no-store',
          signal: AbortSignal.timeout(Number(process.env.FLIPKART_SCRAPLING_API_TIMEOUT_MS ?? 5000)),
        });
        if (response.ok) return NextResponse.json(await response.json(), { headers: { 'Cache-Control': 'no-store' } });
      } catch {
        // A local snapshot keeps the dashboard useful during a Python service restart.
      }
    }
    const snapshot = await readFlipkartSupercoinWatchSnapshot();
    if (!snapshot) return NextResponse.json({
      status: 'not_started', query: 'watches', thresholdPercentage: 50, items: [],
      message: 'Run .venv/bin/python scripts/flipkart-supercoin-watches.py to collect verified watch offers.',
    }, { headers: { 'Cache-Control': 'no-store' } });
    return NextResponse.json(snapshot, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Could not read the Flipkart SuperCoins snapshot.' }, { status: 500 });
  }
}
