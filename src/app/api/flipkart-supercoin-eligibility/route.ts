import { NextResponse } from 'next/server';
import { deriveSuperCoinPercentage, flipkartPidFromUrl, normalizePincodeStockProductUrl, readProductHtmlOffer } from '@/lib/flipkart-supercoins';
import { flipkartCookieHeader } from '@/lib/manual-supercoin-watches';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function productUrl(input: string) {
  const target = normalizePincodeStockProductUrl(input);
  if (!target) throw new Error('Paste a Flipkart product URL.');
  const pid = flipkartPidFromUrl(target) ?? '';
  const hasItemPath = /\/p\/itm[a-z0-9]+/i.test(new URL(target).pathname);
  if (!hasItemPath && !/^[A-Z0-9]{16}$/.test(pid)) throw new Error('Paste a Flipkart product URL with pid.');
  return target;
}

export async function POST(request: Request) {
  let url = '';
  try {
    const body = await request.json() as { url?: unknown };
    url = typeof body.url === 'string' ? body.url.trim() : '';
    const target = productUrl(url);
    const header = await flipkartCookieHeader();
    const response = await fetch(target, { headers: { Accept: 'text/html', 'User-Agent': USER_AGENT, Cookie: header }, redirect: 'follow' });
    if (!response.ok) return NextResponse.json({ state: 'unknown', label: 'SuperCoins check failed' }, { headers: { 'Cache-Control': 'no-store' } });
    const offer = readProductHtmlOffer(await response.text());
    if (offer.session !== 'in') return NextResponse.json({ state: 'unknown', label: 'SuperCoins needs login' }, { headers: { 'Cache-Control': 'no-store' } });
    const percentage = deriveSuperCoinPercentage(offer.coinAmount, offer.price);
    // Same rules as Manual SuperCoins: login + yellow banner + cashback > 50% (no min price).
    const eligible = Boolean(
      offer.bannerText
      && offer.price !== null
      && percentage !== null
      && percentage > 50,
    );
    // Banner Fulfilled-by seller — UI must filter pincode hits to this seller only.
    const seller = offer.bannerText ? (offer.seller ?? null) : null;
    return NextResponse.json({
      state: eligible ? 'eligible' : 'ineligible',
      label: eligible
        ? `SuperCoins eligible · ${percentage}%`
        : offer.bannerText && percentage !== null
          ? `SuperCoins ${percentage}% (needs >50%)`
          : offer.bannerText
            ? 'SuperCoins banner present'
            : 'No SuperCoins offer',
      percentage,
      seller,
      bannerText: offer.bannerText,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'SuperCoins check failed';
    const clientError = /pid|product URL/i.test(message);
    return NextResponse.json({ state: 'unknown', label: clientError ? message : 'SuperCoins check failed' }, { status: clientError ? 400 : 200, headers: { 'Cache-Control': 'no-store' } });
  }
}
