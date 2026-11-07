import { NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const allowed = new Set(['supercoin_only', 'min_supercoin_percentage', 'brand', 'availability', 'q', 'offer', 'limit', 'offset']);

export async function GET(request: NextRequest) {
  const serviceUrl = process.env.FLIPKART_SCRAPLING_API_URL?.replace(/\/$/, '');
  if (!serviceUrl) return NextResponse.json({ error: 'Flipkart catalogue service is not configured.' }, { status: 503 });
  const params = new URLSearchParams();
  request.nextUrl.searchParams.forEach((value, key) => { if (allowed.has(key)) params.append(key, value); });
  try {
    const response = await fetch(`${serviceUrl}/v1/catalog/products?${params}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(Number(process.env.FLIPKART_SCRAPLING_API_TIMEOUT_MS ?? 5000)),
    });
    const body = await response.json();
    return NextResponse.json(body, { status: response.status, headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Flipkart catalogue service is unavailable.' }, { status: 503 });
  }
}
