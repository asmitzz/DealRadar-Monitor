import { NextRequest, NextResponse } from 'next/server';
import { fetchGoldDeals, goldDealOrders, goldDealSites, goldDealSorts, type GoldDealOrder, type GoldDealSite, type GoldDealSort } from '@/lib/gold-deals-provider';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const sort = request.nextUrl.searchParams.get('sort') ?? 'price';
  const order = request.nextUrl.searchParams.get('order') ?? 'asc';
  const limit = Math.min(50, Math.max(1, Number(request.nextUrl.searchParams.get('limit') ?? 50) || 50));
  const offset = Math.max(0, Number(request.nextUrl.searchParams.get('offset') ?? 0) || 0);
  const sites = request.nextUrl.searchParams.getAll('site').flatMap(value => value.split(',')).filter(Boolean);

  if (!goldDealSorts.includes(sort as GoldDealSort)) {
    return NextResponse.json({ error: 'Unsupported gold-deal sort.' }, { status: 400 });
  }
  if (!goldDealOrders.includes(order as GoldDealOrder)) {
    return NextResponse.json({ error: 'Unsupported gold-deal order.' }, { status: 400 });
  }
  if (sites.some(site => !goldDealSites.includes(site as GoldDealSite))) {
    return NextResponse.json({ error: 'Unsupported gold-deal platform.' }, { status: 400 });
  }

  try {
    const result = await fetchGoldDeals({ sort: sort as GoldDealSort, order: order as GoldDealOrder, limit, offset, sites: [...new Set(sites)] as GoldDealSite[] });
    const items = result.items.map(item => {
      const sanitized = { ...item };
      delete sanitized.affiliateUrl;
      delete sanitized.affiliated;
      return sanitized;
    });
    return NextResponse.json({ ...result, items }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Could not load gold deals.' }, { status: 502 });
  }
}
