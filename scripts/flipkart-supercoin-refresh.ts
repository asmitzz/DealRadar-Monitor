import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { db } from '../src/lib/db';
import { deriveSuperCoinPercentage, readProductHtmlOffer } from '../src/lib/flipkart-supercoins';

const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PROFILE = path.resolve(process.env.FLIPKART_SCRAPLING_PROFILE_DIR ?? '.scrapling/flipkart-profile');
const MIN_PRICE = 1200;
const DEAL_PERCENT = 50;
const TARGET_SNAPSHOT = path.resolve('.dealradar/flipkart-target-supercoins.json');

type ProductRow = { product_id: string; canonical_url: string; title: string; brand: string | null; price: string | null };
type CheckResult = {
  productId: string;
  title: string;
  brand: string | null;
  price: number | null;
  coinAmount: number | null;
  percentage: number | null;
  deal: boolean;
  bannerText: string | null;
  url: string;
};

function argValue(flag: string) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function usage() {
  console.log('Usage: npm run scan:flipkart-supercoins:http -- --brand Titan [--limit 20] [--workers 4]');
  console.log('       npm run scan:flipkart-supercoins:http -- --all [--limit 20] [--workers 4]');
  console.log('       npm run scan:flipkart-supercoins:http -- --targets data/flipkart-watch-targets.json [--workers 4]');
}

function productUrl(canonical: string, productId: string) {
  const parsed = new URL(canonical);
  const url = new URL(`https://www.flipkart.com${parsed.pathname}`);
  url.searchParams.set('pid', productId);
  return url.toString();
}

async function loadCookieHeader() {
  const context = await chromium.launchPersistentContext(PROFILE, { channel: 'chrome', headless: true });
  try {
    const cookies = await context.cookies('https://www.flipkart.com');
    const header = cookies.filter(cookie => cookie.domain.includes('flipkart.com')).map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
    if (!header) throw new Error('The Flipkart Chrome profile has no Flipkart cookies. Log in once in that profile, then rerun.');
    return header;
  } finally {
    await context.close();
  }
}

async function fetchHtml(url: string, cookieHeader: string) {
  let lastError = 'request failed';
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const response = await fetch(url, {
      headers: { Accept: 'text/html', 'User-Agent': USER_AGENT, Cookie: cookieHeader },
      redirect: 'follow',
    });
    if (response.status === 429 || response.status >= 500) {
      lastError = `HTTP ${response.status}`;
      await new Promise(resolve => setTimeout(resolve, 800 * attempt));
      continue;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.text();
  }
  throw new Error(lastError);
}

function loadTargets(file: string): ProductRow[] {
  const payload = JSON.parse(readFileSync(path.resolve(file), 'utf8')) as { products?: Array<Record<string, unknown>> };
  const products = Array.isArray(payload.products) ? payload.products : [];
  return products.flatMap(product => {
    const productId = typeof product.pid === 'string' ? product.pid : '';
    const url = typeof product.url === 'string' ? product.url : '';
    const title = typeof product.title === 'string' ? product.title : productId;
    const brand = typeof product.brand === 'string' ? product.brand : null;
    const price = typeof product.price === 'number' ? String(product.price) : null;
    if (!/^[A-Z0-9]{16}$/.test(productId) || !url.startsWith('https://www.flipkart.com/')) return [];
    return [{ product_id: productId, canonical_url: url, title, brand, price }];
  });
}

function writeTargetSnapshot(status: 'running' | 'complete' | 'failed', total: number, checked: number, failed: number, deals: CheckResult[], message?: string) {
  const payload = {
    status,
    checkedAt: new Date().toISOString(),
    sourceFile: 'data/flipkart-watch-targets.json',
    thresholdPercentage: DEAL_PERCENT,
    message: message ?? null,
    coverage: { total, checked, failed, deals: deals.length },
    items: deals
      .filter(deal => deal.price !== null && deal.coinAmount !== null && deal.percentage !== null && deal.bannerText)
      .map(deal => ({
        id: deal.productId,
        title: deal.title,
        brand: deal.brand,
        url: deal.url,
        price: deal.price,
        coinAmount: deal.coinAmount,
        supercoinPercentage: deal.percentage,
        bannerText: deal.bannerText,
        observedAt: new Date().toISOString(),
      })),
  };
  mkdirSync(path.dirname(TARGET_SNAPSHOT), { recursive: true });
  const temporary = `${TARGET_SNAPSHOT}.tmp`;
  writeFileSync(temporary, JSON.stringify(payload));
  renameSync(temporary, TARGET_SNAPSHOT);
}

async function checkProduct(product: ProductRow, cookieHeader: string, persist: boolean): Promise<CheckResult> {
  const html = await fetchHtml(productUrl(product.canonical_url, product.product_id), cookieHeader);
  const offer = readProductHtmlOffer(html);
  if (!offer.loggedIn) throw new Error('Flipkart session is logged out. The banner is hidden until that Chrome profile is signed in again.');
  const price = offer.price ?? (product.price === null ? null : Number(product.price));
  const percentage = deriveSuperCoinPercentage(offer.coinAmount, price);
  const deal = Boolean(offer.bannerText && price !== null && price >= MIN_PRICE && percentage !== null && percentage > DEAL_PERCENT);
  const url = productUrl(product.canonical_url, product.product_id);
  if (!persist) return { productId: product.product_id, title: product.title, brand: product.brand, price, coinAmount: offer.coinAmount, percentage, deal, bannerText: offer.bannerText, url };
  await db.query(
    `UPDATE flipkart_catalog_products
     SET price = COALESCE($2, price), supercoin_amount = $3, supercoin_percentage = $4, supercoin_applicable = $5,
         evidence = $6::jsonb, last_scanned_at = now(), last_seen_at = now()
     WHERE product_id = $1`,
    [
      product.product_id,
      offer.price,
      offer.coinAmount,
      percentage,
      offer.coinAmount !== null,
      JSON.stringify({ type: 'http_html', endpoint: null, jsonPath: null, bannerText: offer.bannerText }),
    ],
  );
  await db.query(
    `INSERT INTO flipkart_catalog_observations
       (product_id, price, supercoin_amount, supercoin_percentage, supercoin_applicable)
     VALUES ($1, $2, $3, $4, $5)`,
    [product.product_id, price, offer.coinAmount, percentage, offer.coinAmount !== null],
  );
  return { productId: product.product_id, title: product.title, brand: product.brand, price, coinAmount: offer.coinAmount, percentage, deal, bannerText: offer.bannerText, url };
}

async function scanTargets(file: string, workers: number) {
  const rows = loadTargets(file);
  if (!rows.length) throw new Error(`No Flipkart pids found in ${file}`);
  const cookieHeader = await loadCookieHeader();
  const deals: CheckResult[] = [];
  let checked = 0;
  let failed = 0;
  let cursor = 0;
  let sessionError: Error | null = null;
  let writeChain = Promise.resolve();
  const publish = (status: 'running' | 'complete' | 'failed', message?: string) => {
    const snapshotDeals = deals.slice();
    writeChain = writeChain.then(() => writeTargetSnapshot(status, rows.length, checked, failed, snapshotDeals, message));
  };
  publish('running');
  console.log(JSON.stringify({ event: 'scan_started', mode: 'targets', products: rows.length, workers }));
  await Promise.all(Array.from({ length: Math.min(workers, rows.length) }, async () => {
    while (!sessionError) {
      const index = cursor;
      cursor += 1;
      if (index >= rows.length) return;
      const product = rows[index];
      try {
        const result = await checkProduct(product, cookieHeader, false);
        checked += 1;
        if (result.deal) deals.push(result);
        if (checked % 20 === 0 || result.deal) publish('running');
        console.log(JSON.stringify({ event: 'product_checked', current: index + 1, total: rows.length, productId: result.productId, brand: result.brand, price: result.price, coinAmount: result.coinAmount, percentage: result.percentage, deal: result.deal }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('logged out')) {
          sessionError = error instanceof Error ? error : new Error(message);
          return;
        }
        failed += 1;
        console.log(JSON.stringify({ event: 'product_failed', current: index + 1, total: rows.length, productId: product.product_id, error: message }));
      }
    }
  }));
  if (sessionError) {
    publish('failed', sessionError.message);
    await writeChain;
    throw sessionError;
  }
  publish('complete');
  await writeChain;
  console.log(JSON.stringify({ event: 'scan_complete', mode: 'targets', checked, failed, deals: deals.length, output: TARGET_SNAPSHOT }));
}

async function main() {
  const brand = argValue('--brand');
  const targets = argValue('--targets');
  const fullScan = process.argv.includes('--all');
  const limit = Number(argValue('--limit') ?? 0);
  const workers = Math.max(1, Number(argValue('--workers') ?? 4));
  if (targets) {
    await scanTargets(targets, workers);
    return;
  }
  if ((!brand && !fullScan) || (brand && fullScan)) {
    usage();
    process.exitCode = 2;
    return;
  }
  const cookieHeader = await loadCookieHeader();
  const values: unknown[] = [];
  const filters = ['(price IS NULL OR price >= 1200)'];
  if (brand) {
    values.push(brand);
    filters.push(`brand ILIKE $${values.length}`);
  }
  const limitSql = limit > 0 ? `LIMIT ${Math.floor(limit)}` : '';
  const products = await db.query<ProductRow>(
    `SELECT product_id, canonical_url, title, brand, price::text
     FROM flipkart_catalog_products
     WHERE ${filters.join(' AND ')}
     ORDER BY last_scanned_at ASC
     ${limitSql}`,
    values,
  );
  console.log(JSON.stringify({ event: 'scan_started', mode: fullScan ? 'all' : 'brand', brand: brand ?? null, products: products.rowCount, workers }));
  const deals: CheckResult[] = [];
  let checked = 0;
  let failed = 0;
  let cursor = 0;
  let sessionError: Error | null = null;
  const rows = products.rows;
  await Promise.all(Array.from({ length: Math.min(workers, rows.length) }, async () => {
    while (!sessionError) {
      const index = cursor;
      cursor += 1;
      if (index >= rows.length) return;
      const product = rows[index];
      try {
        const result = await checkProduct(product, cookieHeader, true);
        checked += 1;
        if (result.deal) deals.push(result);
        console.log(JSON.stringify({
          event: 'product_checked',
          current: index + 1,
          total: rows.length,
          productId: result.productId,
          brand: result.brand,
          price: result.price,
          coinAmount: result.coinAmount,
          percentage: result.percentage,
          deal: result.deal,
          bannerText: result.bannerText,
        }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('logged out')) {
          sessionError = error instanceof Error ? error : new Error(message);
          return;
        }
        failed += 1;
        console.log(JSON.stringify({ event: 'product_failed', current: index + 1, total: rows.length, productId: product.product_id, error: message }));
      }
    }
  }));
  if (sessionError) throw sessionError;
  console.log(JSON.stringify({
    event: 'scan_complete',
    mode: fullScan ? 'all' : 'brand',
    brand: brand ?? null,
    checked,
    failed,
    deals: deals.length,
    dealProducts: deals.map(deal => ({ productId: deal.productId, title: deal.title, price: deal.price, coinAmount: deal.coinAmount, percentage: deal.percentage })),
  }));
}

main()
  .catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.end();
  });
