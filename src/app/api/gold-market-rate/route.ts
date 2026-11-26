import { NextResponse } from 'next/server';
import {
  fetchIndian24kGoldMarketRate,
  goldMarketRatePublicJson,
} from '@/lib/gold-market-rate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const result = await fetchIndian24kGoldMarketRate();
  if (!result.ok || !result.rate) {
    return NextResponse.json(
      {
        ok: false,
        ratePerGram: null,
        error: result.error ?? '24K gold market rate unavailable',
        note: 'Live rate could not be loaded — not showing a fabricated price.',
      },
      {
        status: 502,
        headers: { 'Cache-Control': 'no-store' },
      },
    );
  }

  return NextResponse.json(goldMarketRatePublicJson(result.rate), {
    headers: {
      // Clients may cache briefly; server memory cache is the source of truth.
      'Cache-Control': 'public, max-age=60, stale-while-revalidate=240',
    },
  });
}
