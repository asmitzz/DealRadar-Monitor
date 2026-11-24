/**
 * One-shot local Mac scan: probe Flipkart catalogue products for SuperCoins
 * banner with cashback strictly > 50% (same gate as availability probe).
 *
 * Reads unique product_ids from flipkart_catalog_observations → products
 * (local Docker DB). No Telegram, no watch-table writes.
 *
 *   npx tsx --env-file=.env scripts/flipkart-catalog-supercoin-probe.ts
 *   npx tsx --env-file=.env scripts/flipkart-catalog-supercoin-probe.ts --limit 50
 *   npx tsx --env-file=.env scripts/flipkart-catalog-supercoin-probe.ts --concurrency 96 --resume
 *   npx tsx --env-file=.env scripts/flipkart-catalog-supercoin-probe.ts --pids-file .tmp/flipkart-discovered-pids.jsonl
 */
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Pool } from 'pg';
import {
  AVAILABILITY_BANNER_MIN_PERCENT,
  readAvailabilitySignals,
} from '../src/lib/manual-supercoin-availability-probe';
import {
  deriveSuperCoinPercentage,
  matchSuperCoinBanner,
  readProductHtmlOffer,
  readProductPageSeller,
} from '../src/lib/flipkart-supercoins';
import { resolveFlipkartCookieEnv } from '../src/lib/flipkart-cookie';

type CatalogProduct = {
  productId: string;
  listingId: string | null;
  title: string | null;
  brand: string | null;
  canonicalUrl: string;
  price: number | null;
};

type ProbeHit = {
  productId: string;
  listingId: string | null;
  title: string | null;
  brand: string | null;
  url: string;
  banner: boolean;
  bannerText: string | null;
  percent: number | null;
  coinAmount: number | null;
  price: number | null;
  notify: boolean;
  availableSomewhere: boolean;
  seller: string | null;
  source: 'page_fetch' | 'html' | 'err';
  ms: number;
  error: string | null;
};

function rowKey(productId: string, listingId?: string | null, url?: string | null) {
  if (listingId) return `${productId}|${listingId}`;
  if (url && /[?&]lid=/.test(url)) return `${productId}|${url}`;
  return productId;
}

const OUT_DIR = path.join(process.cwd(), '.tmp');
const ALL_PATH = path.join(OUT_DIR, 'catalog-supercoin-probe-all.jsonl');
const HITS_PATH = path.join(OUT_DIR, 'catalog-supercoin-probe-hits.jsonl');
const HITS_CSV = path.join(OUT_DIR, 'catalog-supercoin-probe-hits.csv');
const SUMMARY_PATH = path.join(OUT_DIR, 'catalog-supercoin-probe-summary.json');

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PAGE_FETCH_URL = 'https://www.flipkart.com/api/4/page/fetch';
const FETCH_TIMEOUT_MS = 20_000;
const DEFAULT_CONCURRENCY = 96;
const MAX_CONCURRENCY = 128;
const DEFAULT_RETRIES = 3;

function argValue(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  if (idx < 0) return null;
  return process.argv[idx + 1] ?? null;
}

function hasFlag(flag: string) {
  return process.argv.includes(flag);
}

function concurrency() {
  const raw = Number(argValue('--concurrency') || process.env.CATALOG_PROBE_CONCURRENCY || DEFAULT_CONCURRENCY);
  if (!Number.isFinite(raw)) return DEFAULT_CONCURRENCY;
  return Math.max(1, Math.min(MAX_CONCURRENCY, Math.trunc(raw)));
}

function limit() {
  const raw = Number(argValue('--limit') || '');
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return Math.trunc(raw);
}

function retries() {
  const raw = Number(argValue('--retries') || process.env.CATALOG_PROBE_RETRIES || DEFAULT_RETRIES);
  if (!Number.isFinite(raw)) return DEFAULT_RETRIES;
  return Math.max(1, Math.min(8, Math.trunc(raw)));
}

function isRetryableError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /fetch failed|aborted due to timeout|ETIMEDOUT|ECONNRESET|EAI_AGAIN|socket|HTTP 429|HTTP 5\d\d/i.test(message);
}

async function sleep(ms: number) {
  await new Promise(resolve => setTimeout(resolve, ms));
}

async function probeOneWithRetry(
  url: string,
  cookie: string,
  pageFetchOnly: boolean,
  maxAttempts: number,
  productId: string,
): Promise<{ html: string; ms: number; source: 'page_fetch' | 'html'; attempts: number }> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const probed = await probeOne(url, cookie, pageFetchOnly);
      return { ...probed, attempts: attempt };
    } catch (error) {
      lastError = error;
      if (!isRetryableError(error) || attempt >= maxAttempts) break;
      const waitMs = 400 * attempt + Math.floor(Math.random() * 250);
      console.log(JSON.stringify({
        event: 'catalog_probe_retry',
        productId,
        attempt,
        maxAttempts,
        waitMs,
        error: error instanceof Error ? error.message : String(error),
      }));
      await sleep(waitMs);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function localDatabaseUrl() {
  const url = (process.env.DATABASE_URL_LOCAL || '').trim();
  if (!url) throw new Error('DATABASE_URL_LOCAL is required (local Docker).');
  return url;
}

function flipkartCookie() {
  const cookie = resolveFlipkartCookieEnv();
  if (!cookie) throw new Error('FLIPKART_COOKIE (or FLIPKART_COOKIE_HEADER) is required.');
  return cookie;
}

function pageUriFromProductUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    const uri = `${parsed.pathname}${parsed.search}`;
    return uri.length > 1 ? uri : null;
  } catch {
    return null;
  }
}

async function probePageFetch(url: string, cookie: string): Promise<string> {
  const pageUri = pageUriFromProductUrl(url);
  if (!pageUri) throw new Error('bad pageUri');
  const response = await fetch(PAGE_FETCH_URL, {
    method: 'POST',
    headers: {
      Accept: '*/*',
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      'X-User-Agent': `${USER_AGENT} FKUA/website/42/website/Desktop`,
      Origin: 'https://www.flipkart.com',
      Referer: url,
      Cookie: cookie,
    },
    body: JSON.stringify({
      pageUri,
      pageContext: { trackingContext: { context: {} }, networkSpeed: 10000 },
    }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = await response.json() as unknown;
  if (!payload || typeof payload !== 'object') throw new Error('empty page/fetch');
  const raw = JSON.stringify(payload);
  if (!raw.includes('productActionButtonType')) {
    throw new Error('page/fetch missing buy-box signals');
  }
  return raw;
}

async function probeHtml(url: string, cookie: string): Promise<string> {
  const response = await fetch(url, {
    headers: { Accept: 'text/html', 'User-Agent': USER_AGENT, Cookie: cookie },
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

async function probeOne(
  url: string,
  cookie: string,
  pageFetchOnly: boolean,
): Promise<{ html: string; ms: number; source: 'page_fetch' | 'html' }> {
  const started = Date.now();
  try {
    let html = await probePageFetch(url, cookie);
    if (!pageFetchOnly && !matchSuperCoinBanner(html)) {
      try {
        html = await probeHtml(url, cookie);
        return { html, ms: Date.now() - started, source: 'html' };
      } catch {
        return { html, ms: Date.now() - started, source: 'page_fetch' };
      }
    }
    return { html, ms: Date.now() - started, source: 'page_fetch' };
  } catch (error) {
    if (pageFetchOnly) throw error;
    const html = await probeHtml(url, cookie);
    return { html, ms: Date.now() - started, source: 'html' };
  }
}

async function loadProductsFromPidsFile(pidsFile: string, max: number | null): Promise<CatalogProduct[]> {
  const raw = await readFile(pidsFile, 'utf8');
  const products: CatalogProduct[] = [];
  const seen = new Set<string>();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as {
        productId?: string;
        listingId?: string | null;
        url?: string;
        title?: string;
      };
      const productId = row.productId?.trim();
      const url = row.url?.trim();
      if (!productId || !url) continue;
      let listingId = row.listingId?.trim() || null;
      if (!listingId) {
        try {
          listingId = new URL(url).searchParams.get('lid');
        } catch {
          listingId = null;
        }
      }
      const key = rowKey(productId, listingId, url);
      if (seen.has(key)) continue;
      seen.add(key);
      products.push({
        productId,
        listingId,
        title: row.title ?? null,
        brand: null,
        canonicalUrl: url,
        price: null,
      });
      if (max != null && products.length >= max) break;
    } catch {
      // skip bad line
    }
  }
  return products;
}

async function loadProducts(pool: Pool, max: number | null): Promise<CatalogProduct[]> {
  // 17.8k observation rows → distinct catalogue products (same set as products table).
  const result = await pool.query<{
    product_id: string;
    title: string | null;
    brand: string | null;
    canonical_url: string;
    price: string | null;
  }>(
    `
    select distinct on (p.product_id)
      p.product_id,
      p.title,
      p.brand,
      p.canonical_url,
      p.price::text
    from flipkart_catalog_observations o
    join flipkart_catalog_products p on p.product_id = o.product_id
    where p.canonical_url is not null and p.canonical_url <> ''
    order by p.product_id, o.observed_at desc
    ${max != null ? 'limit $1' : ''}
    `,
    max != null ? [max] : [],
  );
  return result.rows.map(row => ({
    productId: row.product_id,
    listingId: null,
    title: row.title,
    brand: row.brand,
    canonicalUrl: row.canonical_url,
    price: row.price != null ? Number(row.price) : null,
  }));
}

async function loadDoneIds(resume: boolean): Promise<Set<string>> {
  if (!resume) return new Set();
  try {
    const raw = await readFile(ALL_PATH, 'utf8');
    const done = new Set<string>();
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as { productId?: string; listingId?: string | null; url?: string };
        if (row.productId) done.add(rowKey(row.productId, row.listingId, row.url));
      } catch {
        // skip bad line
      }
    }
    return done;
  } catch {
    return new Set();
  }
}

function csvEscape(value: string | number | boolean | null | undefined) {
  if (value == null) return '';
  const text = String(value);
  if (/[",\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

async function main() {
  const workers = concurrency();
  const max = limit();
  const maxAttempts = retries();
  const resume = hasFlag('--resume');
  const pageFetchOnly = hasFlag('--page-fetch-only');
  const pidsFile = argValue('--pids-file');
  const cookie = flipkartCookie();

  await mkdir(OUT_DIR, { recursive: true });
  let products: CatalogProduct[];
  if (pidsFile) {
    products = await loadProductsFromPidsFile(pidsFile, max);
  } else {
    const pool = new Pool({ connectionString: localDatabaseUrl() });
    products = await loadProducts(pool, max);
    await pool.end();
  }

  const done = await loadDoneIds(resume);
  const queue = products.filter(p => !done.has(rowKey(p.productId, p.listingId, p.canonicalUrl)));

  console.log(JSON.stringify({
    event: 'catalog_probe_start',
    db: pidsFile ? 'pids-file' : 'DATABASE_URL_LOCAL',
    pidsFile: pidsFile || undefined,
    observationsDistinct: products.length,
    alreadyDone: done.size,
    remaining: queue.length,
    concurrency: workers,
    retries: maxAttempts,
    pageFetchOnly,
    bannerMinPercent: AVAILABILITY_BANNER_MIN_PERCENT,
    cookieLen: cookie.length,
    cookieHasSession: cookie.includes(';'),
    outDir: OUT_DIR,
  }));

  if (!queue.length) {
    console.log(JSON.stringify({ event: 'catalog_probe_nothing_to_do' }));
    return;
  }

  const allStream = createWriteStream(ALL_PATH, { flags: resume ? 'a' : 'w' });
  const hitsStream = createWriteStream(HITS_PATH, { flags: resume ? 'a' : 'w' });
  const hits: ProbeHit[] = [];

  let cursor = 0;
  let finished = 0;
  let hitCount = 0;
  let errors = 0;
  let retriedOk = 0;
  const startedAt = Date.now();

  async function worker() {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= queue.length) return;
      const product = queue[index];
      let row: ProbeHit;
      try {
        const probed = await probeOneWithRetry(
          product.canonicalUrl,
          cookie,
          pageFetchOnly,
          maxAttempts,
          product.productId,
        );
        if (probed.attempts > 1) retriedOk += 1;
        const signals = readAvailabilitySignals(probed.html);
        const offer = readProductHtmlOffer(probed.html);
        const percent = deriveSuperCoinPercentage(offer.coinAmount, offer.price);
        row = {
          productId: product.productId,
          listingId: product.listingId,
          title: product.title,
          brand: product.brand,
          url: product.canonicalUrl,
          banner: signals.banner,
          bannerText: signals.bannerText,
          percent,
          coinAmount: offer.coinAmount,
          price: offer.price ?? product.price,
          notify: signals.notify,
          availableSomewhere: signals.banner && !signals.notify,
          seller: readProductPageSeller(probed.html),
          source: probed.source,
          ms: probed.ms,
          error: null,
        };
      } catch (error) {
        errors += 1;
        row = {
          productId: product.productId,
          listingId: product.listingId,
          title: product.title,
          brand: product.brand,
          url: product.canonicalUrl,
          banner: false,
          bannerText: null,
          percent: null,
          coinAmount: null,
          price: product.price,
          notify: false,
          availableSomewhere: false,
          seller: null,
          source: 'err',
          ms: 0,
          error: error instanceof Error ? error.message : String(error),
        };
      }

      const line = `${JSON.stringify(row)}\n`;
      allStream.write(line);
      if (row.banner) {
        hitCount += 1;
        hits.push(row);
        hitsStream.write(line);
      }

      finished += 1;
      if (finished % 25 === 0 || finished === queue.length) {
        const elapsed = (Date.now() - startedAt) / 1000;
        const rate = finished / Math.max(elapsed, 0.001);
        console.log(JSON.stringify({
          event: 'catalog_probe_progress',
          done: finished,
          total: queue.length,
          hits: hitCount,
          errors,
          retriedOk,
          ratePerSec: Number(rate.toFixed(2)),
          etaSec: Math.round((queue.length - finished) / Math.max(rate, 0.001)),
        }));
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(workers, queue.length) }, () => worker()));
  await new Promise<void>((resolve, reject) => {
    allStream.end(() => resolve());
    allStream.on('error', reject);
  });
  await new Promise<void>((resolve, reject) => {
    hitsStream.end(() => resolve());
    hitsStream.on('error', reject);
  });

  // Rebuild CSV from full hits jsonl (supports --resume).
  const allHitsRaw = await readFile(HITS_PATH, 'utf8').catch(() => '');
  const allHits: ProbeHit[] = [];
  for (const line of allHitsRaw.split('\n')) {
    if (!line.trim()) continue;
    try {
      allHits.push(JSON.parse(line) as ProbeHit);
    } catch {
      // skip
    }
  }
  const csvLines = [
    [
      'productId',
      'listingId',
      'percent',
      'coinAmount',
      'price',
      'notify',
      'availableSomewhere',
      'seller',
      'brand',
      'title',
      'url',
      'source',
      'ms',
    ].join(','),
  ];
  for (const hit of allHits) {
    csvLines.push([
      csvEscape(hit.productId),
      csvEscape(hit.listingId),
      csvEscape(hit.percent),
      csvEscape(hit.coinAmount),
      csvEscape(hit.price),
      csvEscape(hit.notify),
      csvEscape(hit.availableSomewhere),
      csvEscape(hit.seller),
      csvEscape(hit.brand),
      csvEscape(hit.title),
      csvEscape(hit.url),
      csvEscape(hit.source),
      csvEscape(hit.ms),
    ].join(','));
  }
  await writeFile(HITS_CSV, `${csvLines.join('\n')}\n`);

  const summary = {
    finishedAt: new Date().toISOString(),
    scannedThisRun: finished,
    hitsThisRun: hitCount,
    hitsBannerGt50Total: allHits.length,
    errors,
    retriedOk,
    retries: maxAttempts,
    elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
    concurrency: workers,
    pageFetchOnly,
    hitsPath: HITS_PATH,
    hitsCsv: HITS_CSV,
    allPath: ALL_PATH,
    topHits: allHits
      .slice()
      .sort((a, b) => (b.percent ?? 0) - (a.percent ?? 0))
      .slice(0, 50)
      .map(h => ({
        productId: h.productId,
        percent: h.percent,
        notify: h.notify,
        availableSomewhere: h.availableSomewhere,
        title: h.title,
        url: h.url,
      })),
  };
  await writeFile(SUMMARY_PATH, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify({ event: 'catalog_probe_done', ...summary }));
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
