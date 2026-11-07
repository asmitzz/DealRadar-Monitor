import { NextRequest, NextResponse } from 'next/server';
import { dealRadarGoldSites, dealRadarGoldSorts, getDealRadarGoldDeals, type DealRadarGoldSite, type DealRadarGoldSort } from '@/lib/dealradar-gold-provider';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const sort = request.nextUrl.searchParams.get('sort') ?? 'rate';
  const order = request.nextUrl.searchParams.get('order') ?? (sort === 'discount' || sort === 'newest' ? 'desc' : 'asc');
  const limit = Math.min(50, Math.max(1, Number(request.nextUrl.searchParams.get('limit') ?? 50) || 50));
  const offset = Math.max(0, Number(request.nextUrl.searchParams.get('offset') ?? 0) || 0);
  const sites = request.nextUrl.searchParams.getAll('site').flatMap(value => value.split(',')).filter(Boolean);
  if (!dealRadarGoldSorts.includes(sort as DealRadarGoldSort)) return NextResponse.json({ error: 'Unsupported sort.' }, { status: 400 });
  if (order !== 'asc' && order !== 'desc') return NextResponse.json({ error: 'Unsupported order.' }, { status: 400 });
  if (sites.some(site => !dealRadarGoldSites.includes(site as DealRadarGoldSite))) return NextResponse.json({ error: 'Unsupported marketplace.' }, { status: 400 });
  try {
    const result = await getDealRadarGoldDeals({ sort: sort as DealRadarGoldSort, order, limit, offset, sites: [...new Set(sites)] as DealRadarGoldSite[] });
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Could not read DealRadar gold scan.' }, { status: 500 });
  }
}
