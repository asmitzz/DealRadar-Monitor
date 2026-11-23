/**
 * One-off: check SuperCoins eligibility for .dealradar/retailnet-watch-products.json
 * Does not overwrite the Assured SuperCoins UI snapshot.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { deriveSuperCoinPercentage, readProductHtmlOffer } from '../src/lib/flipkart-supercoins';

const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PROFILE = path.resolve(process.env.FLIPKART_SCRAPLING_PROFILE_DIR ?? '.scrapling/flipkart-profile');
const INPUT = path.resolve('.dealradar/retailnet-watch-products.json');
const OUTPUT = path.resolve('.dealradar/retailnet-supercoins.json');
const MIN_PRICE = 1200;
const DEAL_PERCENT = 50;
const WORKERS = Math.max(1, Number(process.env.WORKERS ?? 4));

type Product = { pid: string; title: string; brand: string | null; price: number | null; url: string; listingId?: string | null };
type Row = {
  pid: string;
  title: string;
  brand: string | null;
  catalogPrice: number | null;
  price: number | null;
  coinAmount: number | null;
  percentage: number | null;
  eligible: boolean;
  hasBanner: boolean;
  bannerText: string | null;
  session: string | null;
  url: string;
  error?: string;
};

async function cookieHeader() {
  const context = await chromium.launchPersistentContext(PROFILE, { channel: 'chrome', headless: true });
  try {
    const cookies = await context.cookies('https://www.flipkart.com');
    const header = cookies.filter(cookie => cookie.domain.includes('flipkart.com')).map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
    if (!header) throw new Error('Flipkart profile has no cookies. Log in once, then rerun.');
    return header;
  } finally {
    await context.close();
  }
}

async function fetchHtml(url: string, cookie: string) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const response = await fetch(url, {
      headers: { Accept: 'text/html', 'User-Agent': USER_AGENT, Cookie: cookie },
      redirect: 'follow',
    });
    if (response.status === 429 || response.status >= 500) {
      await new Promise(resolve => setTimeout(resolve, 800 * attempt));
      continue;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.text();
  }
  throw new Error('request failed');
}

function loadProducts(): Product[] {
  const payload = JSON.parse(readFileSync(INPUT, 'utf8')) as { products?: Product[] };
  return (payload.products ?? []).filter(product => /^[A-Z0-9]{16}$/.test(product.pid) && product.url?.startsWith('https://www.flipkart.com/'));
}

async function main() {
  const products = loadProducts();
  const cookie = await cookieHeader();
  const rows: Row[] = [];
  let cursor = 0;
  let checked = 0;
  let failed = 0;
  let eligible = 0;
  console.log(JSON.stringify({ event: 'scan_started', products: products.length, workers: WORKERS }));

  await Promise.all(Array.from({ length: Math.min(WORKERS, products.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= products.length) return;
      const product = products[index];
      try {
        const html = await fetchHtml(product.url, cookie);
        const offer = readProductHtmlOffer(html);
        const price = offer.price ?? product.price;
        const percentage = deriveSuperCoinPercentage(offer.coinAmount, price);
        const hasBanner = Boolean(offer.bannerText);
        const isEligible = Boolean(
          offer.session === 'in'
          && hasBanner
          && price != null
          && price >= MIN_PRICE
          && percentage != null
          && percentage > DEAL_PERCENT,
        );
        const row: Row = {
          pid: product.pid,
          title: product.title,
          brand: product.brand,
          catalogPrice: product.price,
          price,
          coinAmount: offer.coinAmount,
          percentage,
          eligible: isEligible,
          hasBanner,
          bannerText: offer.bannerText,
          session: offer.session,
          url: product.url,
        };
        rows.push(row);
        checked += 1;
        if (isEligible) eligible += 1;
        console.log(JSON.stringify({
          event: 'product_checked',
          current: index + 1,
          total: products.length,
          pid: product.pid,
          brand: product.brand,
          price,
          coinAmount: offer.coinAmount,
          percentage,
          eligible: isEligible,
          session: offer.session,
        }));
      } catch (error) {
        failed += 1;
        const message = error instanceof Error ? error.message : String(error);
        rows.push({
          pid: product.pid,
          title: product.title,
          brand: product.brand,
          catalogPrice: product.price,
          price: product.price,
          coinAmount: null,
          percentage: null,
          eligible: false,
          hasBanner: false,
          bannerText: null,
          session: null,
          url: product.url,
          error: message,
        });
        console.log(JSON.stringify({ event: 'product_failed', current: index + 1, total: products.length, pid: product.pid, error: message }));
      }
    }
  }));

  const deals = rows.filter(row => row.eligible).sort((a, b) => (b.percentage ?? 0) - (a.percentage ?? 0));
  const withBanner = rows.filter(row => row.hasBanner && !row.eligible);
  mkdirSync(path.dirname(OUTPUT), { recursive: true });
  writeFileSync(OUTPUT, `${JSON.stringify({
    checkedAt: new Date().toISOString(),
    source: INPUT,
    thresholdPercentage: DEAL_PERCENT,
    minPrice: MIN_PRICE,
    coverage: { total: products.length, checked, failed, eligible: deals.length, bannerButBelowThreshold: withBanner.length },
    eligible: deals,
    bannerBelowThreshold: withBanner.slice(0, 50),
    failed: rows.filter(row => row.error).slice(0, 50),
  }, null, 2)}\n`);
  console.log(JSON.stringify({
    event: 'scan_complete',
    checked,
    failed,
    eligible: deals.length,
    bannerBelowThreshold: withBanner.length,
    output: OUTPUT,
  }));
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
