import { NextRequest, NextResponse } from 'next/server';
import { getEnv } from '@/lib/env';
import { convertSupercoinAffiliateLinks } from '@/lib/supercoin-affiliate-service';
import { fetchWealthyDimesDeals } from '@/lib/wealthydimes-provider';
import { affiliateConversionCandidates, latestSupercoinSync, listCachedSupercoinDeals, recordSupercoinSyncFailure, syncSupercoinDeals } from '@/lib/supercoin-repository';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const allowedCategories = new Set(['mens_watches', 'womens_watches', 'kids_watches']);
const inFlight = new Map<string, Promise<void>>();

export async function GET(request: NextRequest) {
  const category = request.nextUrl.searchParams.get('category') ?? 'mens_watches';
  const page = Math.min(100, Math.max(1, Number(request.nextUrl.searchParams.get('page') ?? 1) || 1));
  if (!allowedCategories.has(category)) return NextResponse.json({ error: 'Unsupported SuperCoin deal category.' }, { status: 400 });
  const env = getEnv();
  let cached = await listCachedSupercoinDeals(category, page);
  const latest = await latestSupercoinSync(category, page);
  const fresh = latest && Date.now() - new Date(latest.completedAt).getTime() < env.WEALTHYDIMES_CACHE_TTL_SECONDS * 1000;
  if (!fresh) {
    const key = `${category}:${page}`;
    let refresh = inFlight.get(key);
    if (!refresh) {
      refresh = (async () => {
        const startedAt = Date.now();
        try {
          const deals = await fetchWealthyDimesDeals({ category, page, noCoins: true });
          const candidates = await affiliateConversionCandidates(deals.map((deal) => deal.productId));
          const conversions = await convertSupercoinAffiliateLinks(deals, candidates);
          await syncSupercoinDeals({ category, page, deals, conversions, startedAt });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await recordSupercoinSyncFailure({ category, page, startedAt, error: message });
          throw error;
        }
      })().finally(() => inFlight.delete(key));
      inFlight.set(key, refresh);
    }
    try { await refresh; cached = await listCachedSupercoinDeals(category, page); }
    catch (error) {
      if (!cached.length) return NextResponse.json({ error: error instanceof Error ? error.message : 'Could not load SuperCoin deals.' }, { status: 502 });
      return NextResponse.json({ deals: cached, category, page, stale: true, warning: error instanceof Error ? error.message : 'Upstream refresh failed.' });
    }
  }
  return NextResponse.json({ deals: cached, category, page, stale: false, syncedAt: latest?.completedAt ?? new Date().toISOString() }, { headers: { 'Cache-Control': 'no-store' } });
}
