/**
 * Expand Flipkart search PIDs into listing/variant URLs (pid + lid).
 *
 * SuperCoins cashback is often buy-box / listing specific — probing bare pid
 * URLs can miss the banner entirely.
 *
 *   npx tsx --env-file=.env scripts/flipkart-expand-variants.ts \
 *     --pids-file .tmp/flipkart-titan-watch-pids.jsonl \
 *     --out .tmp/flipkart-titan-variant-pids.jsonl
 */
import { createWriteStream } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveFlipkartCookieEnv } from '../src/lib/flipkart-cookie';

const PAGE_FETCH_URL = 'https://www.flipkart.com/api/4/page/fetch';
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const FETCH_TIMEOUT_MS = 20_000;
const DEFAULT_CONCURRENCY = 48;

type Seed = { productId: string; url: string };
type VariantRow = {
  productId: string;
  listingId: string | null;
  url: string;
  parentProductId: string;
  source: 'seed' | 'listing_pair' | 'sibling_pid';
};

function argValue(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  if (idx < 0) return null;
  return process.argv[idx + 1] ?? null;
}

function concurrency() {
  const raw = Number(argValue('--concurrency') || DEFAULT_CONCURRENCY);
  if (!Number.isFinite(raw)) return DEFAULT_CONCURRENCY;
  return Math.max(1, Math.min(96, Math.trunc(raw)));
}

function flipkartCookie() {
  const cookie = resolveFlipkartCookieEnv();
  if (!cookie) throw new Error('FLIPKART_COOKIE is required');
  return cookie;
}

function canonicalUrl(productId: string, listingId?: string | null, pathHint?: string) {
  const pathname = pathHint && pathHint.includes('/p/')
    ? pathHint
    : `/${productId.toLowerCase()}/p/itm`;
  const url = new URL(`https://www.flipkart.com${pathname}`);
  // Keep a stable short path if hint is messy.
  if (!pathname.includes('/p/')) {
    url.pathname = `/${productId.toLowerCase()}/p/itm`;
  }
  url.search = '';
  url.searchParams.set('pid', productId);
  if (listingId) url.searchParams.set('lid', listingId);
  return url.toString();
}

function pathFromUrl(url: string) {
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}

async function loadSeeds(file: string): Promise<Seed[]> {
  const raw = await readFile(file, 'utf8');
  const out: Seed[] = [];
  const seen = new Set<string>();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as { productId?: string; url?: string; product_id?: string };
      const productId = String(row.productId || row.product_id || '').trim().toUpperCase();
      const url = String(row.url || '').trim();
      if (!/^[A-Z0-9]{16}$/.test(productId) || seen.has(productId)) continue;
      seen.add(productId);
      out.push({
        productId,
        url: url || canonicalUrl(productId),
      });
    } catch {
      // skip
    }
  }
  return out;
}

async function pageFetch(url: string, cookie: string): Promise<unknown> {
  const parsed = new URL(url);
  const pageUri = `${parsed.pathname}${parsed.search}`;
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
  return response.json();
}

function collectPairs(value: unknown): Array<{ productId: string; listingId: string }> {
  const out: Array<{ productId: string; listingId: string }> = [];
  const seen = new Set<string>();

  const visit = (node: unknown, depth = 0) => {
    if (depth > 28 || node == null) return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    const productIdRaw = record.productId ?? record.pid;
    const listingIdRaw = record.listingId ?? record.lid;
    if (typeof productIdRaw === 'string' && typeof listingIdRaw === 'string') {
      const productId = productIdRaw.trim().toUpperCase();
      const listingId = listingIdRaw.trim();
      if (/^[A-Z0-9]{16}$/.test(productId) && listingId.startsWith('LST')) {
        const key = `${productId}|${listingId}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({ productId, listingId });
        }
      }
    }
    for (const child of Object.values(record)) visit(child, depth + 1);
  };

  visit(value);
  return out;
}

function collectSiblingPids(raw: string, parentProductId: string): string[] {
  const found = new Set<string>();
  for (const match of raw.matchAll(/[?&]pid=([A-Z0-9]{16})/gi)) {
    const pid = match[1].toUpperCase();
    if (pid !== parentProductId) found.add(pid);
  }
  // LST{pid}... often encodes the product id inside the listing id.
  for (const match of raw.matchAll(/LST([A-Z0-9]{16})[A-Z0-9]+/g)) {
    const pid = match[1].toUpperCase();
    if (pid !== parentProductId) found.add(pid);
  }
  return [...found];
}

async function expandOne(seed: Seed, cookie: string): Promise<VariantRow[]> {
  const pathHint = pathFromUrl(seed.url) || undefined;
  const rows: VariantRow[] = [];
  const seen = new Set<string>();

  const push = (row: VariantRow) => {
    const key = `${row.productId}|${row.listingId || ''}|${row.url}`;
    if (seen.has(key)) return;
    seen.add(key);
    rows.push(row);
  };

  // Always keep the seed pid (with lid once known).
  push({
    productId: seed.productId,
    listingId: null,
    url: canonicalUrl(seed.productId, null, pathHint),
    parentProductId: seed.productId,
    source: 'seed',
  });

  let payload: unknown;
  try {
    payload = await pageFetch(seed.url.includes('pid=') ? seed.url : canonicalUrl(seed.productId, null, pathHint), cookie);
  } catch (error) {
    return rows;
  }

  const raw = JSON.stringify(payload);
  const pairs = collectPairs(payload);
  for (const pair of pairs) {
    push({
      productId: pair.productId,
      listingId: pair.listingId,
      url: canonicalUrl(pair.productId, pair.listingId, pair.productId === seed.productId ? pathHint : undefined),
      parentProductId: seed.productId,
      source: pair.productId === seed.productId ? 'listing_pair' : 'sibling_pid',
    });
  }

  // LST{pid}... lids for this seed even if pair walk missed them.
  for (const match of raw.matchAll(new RegExp(`LST${seed.productId}[A-Z0-9]+`, 'g'))) {
    const listingId = match[0];
    push({
      productId: seed.productId,
      listingId,
      url: canonicalUrl(seed.productId, listingId, pathHint),
      parentProductId: seed.productId,
      source: 'listing_pair',
    });
  }

  for (const sibling of collectSiblingPids(raw, seed.productId)) {
    push({
      productId: sibling,
      listingId: null,
      url: canonicalUrl(sibling),
      parentProductId: seed.productId,
      source: 'sibling_pid',
    });
  }

  return rows;
}

async function main() {
  const pidsFile = argValue('--pids-file') || '.tmp/flipkart-titan-watch-pids.jsonl';
  const outFile = argValue('--out') || '.tmp/flipkart-titan-variant-pids.jsonl';
  const workers = concurrency();
  const cookie = flipkartCookie();
  const seeds = await loadSeeds(pidsFile);

  await mkdir(path.dirname(path.resolve(outFile)), { recursive: true });
  const stream = createWriteStream(outFile, { flags: 'w' });

  console.log(JSON.stringify({
    event: 'variant_expand_start',
    seeds: seeds.length,
    concurrency: workers,
    pidsFile,
    outFile,
  }));

  let cursor = 0;
  let finished = 0;
  let written = 0;
  let errors = 0;
  const dedupe = new Set<string>();
  const started = Date.now();

  async function worker() {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= seeds.length) return;
      const seed = seeds[index];
      try {
        const rows = await expandOne(seed, cookie);
        for (const row of rows) {
          const key = `${row.productId}|${row.listingId || ''}`;
          if (dedupe.has(key)) continue;
          dedupe.add(key);
          stream.write(`${JSON.stringify(row)}\n`);
          written += 1;
        }
      } catch {
        errors += 1;
      }
      finished += 1;
      if (finished % 50 === 0 || finished === seeds.length) {
        const elapsed = (Date.now() - started) / 1000;
        console.log(JSON.stringify({
          event: 'variant_expand_progress',
          done: finished,
          total: seeds.length,
          written,
          uniqueKeys: dedupe.size,
          errors,
          ratePerSec: Number((finished / Math.max(elapsed, 0.001)).toFixed(2)),
        }));
      }
    }
  }

  await Promise.all(Array.from({ length: workers }, () => worker()));
  await new Promise<void>((resolve, reject) => {
    stream.end(() => resolve());
    stream.on('error', reject);
  });

  console.log(JSON.stringify({
    event: 'variant_expand_done',
    seeds: seeds.length,
    written,
    uniqueKeys: dedupe.size,
    errors,
    outFile,
    next: `npx tsx --env-file=.env scripts/flipkart-catalog-supercoin-probe.ts --pids-file ${outFile}`,
  }));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
