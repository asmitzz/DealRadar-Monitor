import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { db } from '../src/lib/db';
import { deriveSuperCoinPercentage, readProductHtmlOffer } from '../src/lib/flipkart-supercoins';

const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PROFILE = path.resolve(process.env.FLIPKART_SCRAPLING_PROFILE_DIR ?? '.scrapling/flipkart-profile');
const MIN_PRICE = 1200;
const DEAL_PERCENT = 50;
const TARGET_SNAPSHOT = path.resolve('.dealradar/flipkart-target-supercoins.json');
const STOP_FILE = path.resolve('.dealradar/flipkart-supercoin-scan.stop');
const REPEAT_WAIT_MS = 60_000;
let stopSignal = false;
process.on('SIGTERM', () => { stopSignal = true; });
process.on('SIGINT', () => { stopSignal = true; });

function shouldStop() {
  return stopSignal || existsSync(STOP_FILE);
}

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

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
  imageUrl: string | null;
};

function argValue(flag: string) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function usage() {
  console.log('Usage: npx tsx --env-file=.env scripts/flipkart-supercoin-refresh.ts --brand Titan [--limit 20] [--workers 4]');
  console.log('       npx tsx --env-file=.env scripts/flipkart-supercoin-refresh.ts --all [--limit 20] [--workers 4]');
  console.log('       npx tsx --env-file=.env scripts/flipkart-supercoin-refresh.ts --targets data/flipkart-watch-targets.json [--workers 4]');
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

type SnapshotItem = {
  id: string;
  title: string;
  brand: string | null;
  url: string;
  imageUrl: string | null;
  price: number;
  coinAmount: number;
  supercoinPercentage: number;
  bannerText: string;
  observedAt: string;
};
type SnapshotCoverage = { total: number; checked: number; failed: number; deals: number };

function priorImageIndex() {
  try {
    const existing = JSON.parse(readFileSync(TARGET_SNAPSHOT, 'utf8')) as {
      items?: SnapshotItem[];
      publishedItems?: SnapshotItem[];
      live?: { items?: SnapshotItem[] } | null;
    };
    const index = new Map<string, string>();
    for (const item of [...(existing.publishedItems ?? []), ...(existing.items ?? []), ...(existing.live?.items ?? [])]) {
      if (item?.id && item.imageUrl) index.set(item.id, item.imageUrl);
    }
    return index;
  } catch {
    return new Map<string, string>();
  }
}

function snapshotItems(deals: CheckResult[]): SnapshotItem[] {
  const priorImages = priorImageIndex();
  return deals
    .filter(deal => deal.price !== null && deal.coinAmount !== null && deal.percentage !== null && deal.bannerText)
    .map(deal => ({
      id: deal.productId,
      title: deal.title,
      brand: deal.brand,
      url: deal.url,
      imageUrl: deal.imageUrl ?? priorImages.get(deal.productId) ?? null,
      price: deal.price as number,
      coinAmount: deal.coinAmount as number,
      supercoinPercentage: deal.percentage as number,
      bannerText: deal.bannerText as string,
      observedAt: new Date().toISOString(),
    }));
}

function readPublishedSnapshot() {
  try {
    const existing = JSON.parse(readFileSync(TARGET_SNAPSHOT, 'utf8')) as {
      status?: string;
      items?: SnapshotItem[];
      coverage?: SnapshotCoverage;
      publishedItems?: SnapshotItem[];
      publishedCoverage?: SnapshotCoverage;
    };
    if (existing.status === 'running' && Array.isArray(existing.publishedItems)) {
      return { items: existing.publishedItems, coverage: existing.publishedCoverage ?? { total: 0, checked: 0, failed: 0, deals: existing.publishedItems.length } };
    }
    if (existing.status !== 'running' && Array.isArray(existing.items)) {
      return { items: existing.items, coverage: existing.coverage ?? { total: existing.items.length, checked: existing.items.length, failed: 0, deals: existing.items.length } };
    }
  } catch {
    // The first scan has no previous results to keep on screen.
  }
  return { items: [] as SnapshotItem[], coverage: { total: 0, checked: 0, failed: 0, deals: 0 } };
}

function writeTargetSnapshot(status: 'running' | 'complete' | 'failed' | 'waiting', total: number, checked: number, failed: number, deals: CheckResult[], message?: string, nextRunAt?: string) {
  const liveItems = snapshotItems(deals);
  const liveCoverage: SnapshotCoverage = { total, checked, failed, deals: liveItems.length };
  const checkedAt = new Date().toISOString();
  const published = status === 'complete' ? { items: liveItems, coverage: liveCoverage } : readPublishedSnapshot();
  const payload = {
    status: status === 'complete' ? 'complete' : status,
    checkedAt,
    sourceFile: 'data/flipkart-watch-targets.json',
    thresholdPercentage: DEAL_PERCENT,
    message: status === 'complete' ? null : (message ?? null),
    coverage: published.coverage,
    items: published.items,
    publishedItems: published.items,
    publishedCoverage: published.coverage,
    live: status === 'complete' ? null : { status, checkedAt, message: message ?? null, nextRunAt: nextRunAt ?? null, coverage: liveCoverage, items: liveItems },
  };
  mkdirSync(path.dirname(TARGET_SNAPSHOT), { recursive: true });
  const temporary = `${TARGET_SNAPSHOT}.tmp`;
  writeFileSync(temporary, JSON.stringify(payload));
  renameSync(temporary, TARGET_SNAPSHOT);
}

function writeWaiting(nextRunAt: string) {
  const published = readPublishedSnapshot();
  writeTargetSnapshot('waiting', published.coverage.total, published.coverage.checked, published.coverage.failed, [], 'Next scan starts in 1 minute.', nextRunAt);
}

function clearWaiting() {
  try {
    const existing = JSON.parse(readFileSync(TARGET_SNAPSHOT, 'utf8')) as { status?: string; items?: SnapshotItem[]; coverage?: SnapshotCoverage; publishedItems?: SnapshotItem[]; publishedCoverage?: SnapshotCoverage };
    if (existing.status !== 'waiting') return;
    const items = existing.publishedItems ?? existing.items ?? [];
    const coverage = existing.publishedCoverage ?? existing.coverage ?? { total: items.length, checked: items.length, failed: 0, deals: items.length };
    const payload = {
      status: 'complete',
      checkedAt: new Date().toISOString(),
      sourceFile: 'data/flipkart-watch-targets.json',
      thresholdPercentage: DEAL_PERCENT,
      message: 'Automatic scanning is off.',
      coverage,
      items,
      publishedItems: items,
      publishedCoverage: coverage,
      live: null,
    };
    const temporary = `${TARGET_SNAPSHOT}.tmp`;
    writeFileSync(temporary, JSON.stringify(payload));
    renameSync(temporary, TARGET_SNAPSHOT);
  } catch {
    // A missing snapshot has nothing to mark as stopped.
  }
}

async function waitForNextScan() {
  const nextRunAt = new Date(Date.now() + REPEAT_WAIT_MS).toISOString();
  writeWaiting(nextRunAt);
  const deadline = Date.now() + REPEAT_WAIT_MS;
  while (Date.now() < deadline) {
    if (shouldStop()) {
      clearWaiting();
      return true;
    }
    await sleep(Math.min(1000, deadline - Date.now()));
  }
  return shouldStop();
}

const LOGGED_OUT = 'Flipkart session is logged out. The banner is hidden until that Chrome profile is signed in again.';

function createSessionGuard() {
  let streak = 0;
  let stopped: Error | null = null;
  return {
    get stopped() { return stopped; },
    recover() { streak = 0; },
    fail(error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== LOGGED_OUT) return false;
      streak += 1;
      if (streak >= 3) stopped = error instanceof Error ? error : new Error(message);
      return stopped !== null;
    },
  };
}

async function loadOffer(url: string, cookieHeader: string) {
  let loggedOutReads = 0;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const offer = readProductHtmlOffer(await fetchHtml(url, cookieHeader));
    if (offer.session === 'in') return offer;
    if (offer.session === 'out') loggedOutReads += 1;
    if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
  }
  if (loggedOutReads === 3) throw new Error(LOGGED_OUT);
  throw new Error('Flipkart returned an incomplete page for this product.');
}

async function checkProduct(product: ProductRow, cookieHeader: string, persist: boolean): Promise<CheckResult> {
  const offer = await loadOffer(productUrl(product.canonical_url, product.product_id), cookieHeader);
  const price = offer.price ?? (product.price === null ? null : Number(product.price));
  const percentage = deriveSuperCoinPercentage(offer.coinAmount, price);
  const deal = Boolean(offer.bannerText && price !== null && price >= MIN_PRICE && percentage !== null && percentage > DEAL_PERCENT);
  const url = productUrl(product.canonical_url, product.product_id);
  const imageUrl = offer.imageUrl;
  if (!persist) return { productId: product.product_id, title: product.title, brand: product.brand, price, coinAmount: offer.coinAmount, percentage, deal, bannerText: offer.bannerText, url, imageUrl };
  await db.query(
    `UPDATE flipkart_catalog_products
     SET price = COALESCE($2, price), supercoin_amount = $3, supercoin_percentage = $4, supercoin_applicable = $5,
         image_urls = CASE WHEN $7::text IS NULL THEN image_urls ELSE jsonb_build_array($7::text) END,
         evidence = $6::jsonb, last_scanned_at = now(), last_seen_at = now()
     WHERE product_id = $1`,
    [
      product.product_id,
      offer.price,
      offer.coinAmount,
      percentage,
      offer.coinAmount !== null,
      JSON.stringify({ type: 'http_html', endpoint: null, jsonPath: null, bannerText: offer.bannerText }),
      imageUrl,
    ],
  );
  await db.query(
    `INSERT INTO flipkart_catalog_observations
       (product_id, price, supercoin_amount, supercoin_percentage, supercoin_applicable)
     VALUES ($1, $2, $3, $4, $5)`,
    [product.product_id, price, offer.coinAmount, percentage, offer.coinAmount !== null],
  );
  return { productId: product.product_id, title: product.title, brand: product.brand, price, coinAmount: offer.coinAmount, percentage, deal, bannerText: offer.bannerText, url, imageUrl };
}

async function scanTargets(file: string, workers: number) {
  const rows = loadTargets(file);
  if (!rows.length) throw new Error(`No Flipkart pids found in ${file}`);
  const cookieHeader = await loadCookieHeader();
  const deals: CheckResult[] = [];
  let checked = 0;
  let failed = 0;
  let cursor = 0;
  const session = createSessionGuard();
  let writeChain = Promise.resolve();
  const publish = (status: 'running' | 'complete' | 'failed', message?: string) => {
    const snapshotDeals = deals.slice();
    writeChain = writeChain.then(() => writeTargetSnapshot(status, rows.length, checked, failed, snapshotDeals, message));
  };
  publish('running');
  console.log(JSON.stringify({ event: 'scan_started', mode: 'targets', products: rows.length, workers }));
  await Promise.all(Array.from({ length: Math.min(workers, rows.length) }, async () => {
    while (!session.stopped && !shouldStop()) {
      const index = cursor;
      cursor += 1;
      if (index >= rows.length) return;
      const product = rows[index];
      try {
        const result = await checkProduct(product, cookieHeader, false);
        session.recover();
        checked += 1;
        if (result.deal) deals.push(result);
        if (checked % 20 === 0 || result.deal) publish('running');
        console.log(JSON.stringify({ event: 'product_checked', current: index + 1, total: rows.length, productId: result.productId, brand: result.brand, price: result.price, coinAmount: result.coinAmount, percentage: result.percentage, deal: result.deal }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failed += 1;
        console.log(JSON.stringify({ event: 'product_failed', current: index + 1, total: rows.length, productId: product.product_id, error: message }));
        if (session.fail(error)) return;
      }
    }
  }));
  if (session.stopped || shouldStop()) {
    publish('failed', session.stopped?.message ?? 'Scan stopped. Automatic scanning is off.');
    await writeChain;
    return;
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
    for (;;) {
      if (shouldStop()) break;
      await scanTargets(targets, workers);
      if (shouldStop()) break;
      const stopped = await waitForNextScan();
      if (stopped) break;
      console.log(JSON.stringify({ event: 'scan_repeat', waitMs: REPEAT_WAIT_MS }));
    }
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
  const session = createSessionGuard();
  const rows = products.rows;
  await Promise.all(Array.from({ length: Math.min(workers, rows.length) }, async () => {
    while (!session.stopped) {
      const index = cursor;
      cursor += 1;
      if (index >= rows.length) return;
      const product = rows[index];
      try {
        const result = await checkProduct(product, cookieHeader, true);
        session.recover();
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
        failed += 1;
        console.log(JSON.stringify({ event: 'product_failed', current: index + 1, total: rows.length, productId: product.product_id, error: message }));
        if (session.fail(error)) return;
      }
    }
  }));
  if (session.stopped) throw session.stopped;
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
