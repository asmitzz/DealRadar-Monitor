import { Pool, type QueryResultRow } from 'pg';

declare global {
  var dealFinderPool: Pool | undefined;
}

/**
 * Mac Docker ONLY for Supercoin deal-finder price history.
 * - Uses DEAL_FINDER_DATABASE_URL exclusively (no DATABASE_URL / DATABASE_URL_LOCAL fallback).
 * - Never touches the VM Postgres (tunnel :5433 or remote host).
 */
export function resolveDealFinderDatabaseUrl(): string | null {
  const dedicated = process.env.DEAL_FINDER_DATABASE_URL?.trim();
  return dedicated || null;
}

/** True when hostname is loopback / Docker-on-Mac only. */
export function isLocalDealFinderHost(hostname: string) {
  const host = hostname.trim().toLowerCase();
  return host === 'localhost'
    || host === '127.0.0.1'
    || host === '::1'
    || host === '[::1]'
    || host === 'host.docker.internal';
}

/**
 * Refuse anything that could be the VM / shared app DB.
 * Throws if unsafe; returns the URL when safe.
 */
export function assertSafeDealFinderDatabaseUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Deal-finder history URL is not a valid connection string.');
  }
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error('Deal-finder history URL must be a postgres:// connection string.');
  }
  if (!isLocalDealFinderHost(parsed.hostname)) {
    throw new Error(
      `Deal-finder history must use Mac Docker (localhost/127.0.0.1), not host "${parsed.hostname}".`,
    );
  }
  // docker-compose.yml maps Mac Docker Postgres to host :5432 only.
  const port = parsed.port || '5432';
  if (port !== '5432') {
    throw new Error(
      `Deal-finder history must use Mac Docker port 5432 (got :${port}). :5433 is the VM tunnel — refused.`,
    );
  }
  const appUrl = process.env.DATABASE_URL?.trim();
  if (appUrl && normalizeDbUrl(appUrl) === normalizeDbUrl(url)) {
    throw new Error(
      'Deal-finder history must not reuse DATABASE_URL (that may be the VM). Set a separate DEAL_FINDER_DATABASE_URL.',
    );
  }
  return url;
}

function normalizeDbUrl(value: string) {
  try {
    const parsed = new URL(value);
    return `${parsed.protocol}//${parsed.hostname}:${parsed.port || '5432'}${parsed.pathname}`.toLowerCase();
  } catch {
    return value.trim().toLowerCase();
  }
}

export function requireDealFinderDatabaseUrl(): string {
  const url = resolveDealFinderDatabaseUrl();
  if (!url) {
    throw new Error(
      'Deal-finder history needs DEAL_FINDER_DATABASE_URL=postgresql://dealradar:dealradar@127.0.0.1:5432/dealradar (Mac Docker). Never use DATABASE_URL / VM.',
    );
  }
  return assertSafeDealFinderDatabaseUrl(url);
}

function getDealFinderPool() {
  if (!global.dealFinderPool) {
    const pool = new Pool({ connectionString: requireDealFinderDatabaseUrl(), max: 5 });
    pool.on('error', (error) => {
      console.error(JSON.stringify({
        level: 'error',
        event: 'deal_finder_pg_pool_error',
        at: new Date().toISOString(),
        error: error instanceof Error ? error.message : String(error),
      }));
    });
    global.dealFinderPool = pool;
  }
  return global.dealFinderPool;
}

export async function dealFinderQuery<T extends QueryResultRow = QueryResultRow>(
  text: string,
  values?: unknown[],
) {
  return getDealFinderPool().query<T>(text, values);
}

export type PriceHistorySnapshot = {
  productId: string;
  price: number | null;
  mrp: number | null;
  seller: string | null;
  hasBanner: boolean;
  coinAmount: number | null;
  scPercentage: number | null;
  mrpDiscountPct: number | null;
};

export type PriceHistoryContext = {
  prevPrice: number | null;
  prevSeenAt: string | null;
  dropPctVsPrev: number | null;
  minPrice7d: number | null;
  isNewLow7d: boolean;
};

function finiteOrNull(value: number | null | undefined) {
  return value != null && Number.isFinite(value) ? value : null;
}

export async function recordProductPriceSnapshots(rows: PriceHistorySnapshot[]) {
  if (!rows.length) return;
  const values: unknown[] = [];
  const placeholders: string[] = [];
  let i = 1;
  for (const row of rows) {
    placeholders.push(
      `($${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++})`,
    );
    values.push(
      row.productId,
      finiteOrNull(row.price),
      finiteOrNull(row.mrp),
      row.seller,
      row.hasBanner,
      finiteOrNull(row.coinAmount),
      finiteOrNull(row.scPercentage),
      finiteOrNull(row.mrpDiscountPct),
    );
  }
  await dealFinderQuery(
    `INSERT INTO flipkart_product_price_history(
       product_id, price, mrp, seller, has_banner, coin_amount, sc_percentage, mrp_discount_pct
     ) VALUES ${placeholders.join(',')}`,
    values,
  );
}

export async function loadPriceHistoryContext(
  productIds: string[],
): Promise<Map<string, PriceHistoryContext>> {
  const out = new Map<string, PriceHistoryContext>();
  if (!productIds.length) return out;

  const { rows } = await dealFinderQuery<{
    product_id: string;
    prev_price: string | null;
    prev_seen_at: Date | null;
    min_price_7d: string | null;
  }>(
    `SELECT DISTINCT ON (product_id)
       product_id,
       price::text AS prev_price,
       seen_at AS prev_seen_at,
       (
         SELECT MIN(h2.price)
         FROM flipkart_product_price_history h2
         WHERE h2.product_id = h.product_id
           AND h2.price IS NOT NULL
           AND h2.seen_at >= now() - interval '7 days'
       )::text AS min_price_7d
     FROM flipkart_product_price_history h
     WHERE product_id = ANY($1::text[])
     ORDER BY product_id, seen_at DESC`,
    [productIds],
  );

  for (const row of rows) {
    const prevPrice = row.prev_price != null ? Number(row.prev_price) : null;
    const minPrice7d = row.min_price_7d != null ? Number(row.min_price_7d) : null;
    out.set(row.product_id, {
      prevPrice: prevPrice != null && Number.isFinite(prevPrice) ? prevPrice : null,
      prevSeenAt: row.prev_seen_at ? row.prev_seen_at.toISOString() : null,
      dropPctVsPrev: null,
      minPrice7d: minPrice7d != null && Number.isFinite(minPrice7d) ? minPrice7d : null,
      isNewLow7d: false,
    });
  }
  return out;
}

export function withCurrentPriceContext(
  history: PriceHistoryContext | undefined,
  currentPrice: number | null,
): PriceHistoryContext {
  const base: PriceHistoryContext = history ?? {
    prevPrice: null,
    prevSeenAt: null,
    dropPctVsPrev: null,
    minPrice7d: null,
    isNewLow7d: false,
  };
  const price = finiteOrNull(currentPrice);
  const prev = finiteOrNull(base.prevPrice);
  let dropPctVsPrev: number | null = null;
  if (price != null && prev != null && prev > 0 && price < prev) {
    dropPctVsPrev = Math.round(((prev - price) / prev) * 10_000) / 100;
  }
  const min7 = finiteOrNull(base.minPrice7d);
  // Only flag when we already have 7d samples — first sighting is not a "new low".
  const isNewLow7d = price != null && min7 != null && price < min7 - 0.5;
  return { ...base, dropPctVsPrev, isNewLow7d };
}
