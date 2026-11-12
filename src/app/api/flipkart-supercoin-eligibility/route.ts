import path from 'node:path';
import { chromium } from 'playwright';
import { NextResponse } from 'next/server';
import { deriveSuperCoinPercentage, normalizeFlipkartProductUrl, readProductHtmlOffer } from '@/lib/flipkart-supercoins';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PROFILE = path.resolve(process.env.FLIPKART_SCRAPLING_PROFILE_DIR ?? '.scrapling/flipkart-profile');

function productUrl(input: string) {
  const normalized = normalizeFlipkartProductUrl(input);
  if (!normalized) throw new Error('Paste a Flipkart product URL.');
  const url = new URL(normalized);
  const pid = (url.searchParams.get('pid') ?? '').trim().toUpperCase();
  const hasItemPath = /\/p\/itm[a-z0-9]+/i.test(url.pathname);
  if (!hasItemPath && !/^[A-Z0-9]{16}$/.test(pid)) throw new Error('Paste a Flipkart product URL with pid.');
  if (/^[A-Z0-9]{16}$/.test(pid)) url.searchParams.set('pid', pid);
  return url.toString();
}

async function cookieHeader() {
  const context = await chromium.launchPersistentContext(PROFILE, { channel: 'chrome', headless: true });
  try {
    const cookies = await context.cookies('https://www.flipkart.com');
    const header = cookies.filter(cookie => cookie.domain.includes('flipkart.com')).map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
    if (!header) throw new Error('The Flipkart Chrome profile has no Flipkart cookies.');
    return header;
  } finally {
    await context.close();
  }
}

export async function POST(request: Request) {
  let url = '';
  try {
    const body = await request.json() as { url?: unknown };
    url = typeof body.url === 'string' ? body.url.trim() : '';
    const target = productUrl(url);
    const header = await cookieHeader();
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
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'SuperCoins check failed';
    const clientError = /pid|product URL/i.test(message);
    return NextResponse.json({ state: 'unknown', label: clientError ? message : 'SuperCoins check failed' }, { status: clientError ? 400 : 200, headers: { 'Cache-Control': 'no-store' } });
  }
}
