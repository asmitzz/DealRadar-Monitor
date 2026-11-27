import { NextResponse } from 'next/server';
import { resolveFlipkartCookieEnv } from '@/lib/flipkart-cookie';
import { db } from '@/lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Flipkart search HTML soft-caps around page 25. */
const MAX_PAGE = 25;

/** Flipkart “Include Out of Stock” facet (same encoding as browser search URLs). */
const INCLUDE_OUT_OF_STOCK =
  'p%5B%5D=facets.availability%255B%255D%3DInclude%2BOut%2Bof%2BStock';

/** Open marketplace search (no category sid) — matches browser `?q=…&marketplace=FLIPKART` + OOS. */
function searchUrl(query: string, page: number) {
  const q = encodeURIComponent(query.trim()).replace(/%20/g, '+');
  const base = `https://www.flipkart.com/search?q=${q}&marketplace=FLIPKART&${INCLUDE_OUT_OF_STOCK}`;
  return page > 1 ? `${base}&page=${page}` : base;
}

function collectPidsFromHref(html: string) {
  const pids: string[] = [];
  const seen = new Set<string>();
  // href=…/p/itm…?pid=… and JSON-escaped \"/p/itm…?pid=…\"
  for (const match of html.matchAll(/(?:href="|\\?")[^"\\]*?\/p\/itm[^"\\]*?[?&]pid=([A-Z0-9]{16})/gi)) {
    const pid = match[1].toUpperCase();
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    pids.push(pid);
  }
  return pids;
}

/** Broader extract from SSR JSON — catches cards href regex can miss. */
function collectPidsFromInitialState(html: string) {
  const pids: string[] = [];
  const seen = new Set<string>();
  const match = html.match(/window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\});/);
  const blob = match?.[1] || html;
  for (const hit of blob.matchAll(/"productId"\s*:\s*"([A-Z0-9]{16})"/g)) {
    const pid = hit[1].toUpperCase();
    if (seen.has(pid)) continue;
    seen.add(pid);
    pids.push(pid);
  }
  return pids;
}

function mergeUnique(...lists: string[][]) {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const pid of list) {
      const id = pid.toUpperCase();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function catalogMatchTokens(query: string) {
  return query
    .toLowerCase()
    .split(/[^a-z0-9]+/i)
    .map((token) => token.trim())
    .filter((token) => token.length >= 3)
    .slice(0, 6);
}

/**
 * Flipkart search often drops long-OOS / delisted SKUs even with Include-Out-of-Stock.
 * Seed matching active catalogue PIDs (esp. OOS) so hunts still banner-scan them.
 * Token match (not full-phrase) — e.g. "lee cooper watch" hits "LEE COOPER … Watch".
 */
async function catalogSeedPids(query: string): Promise<string[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const tokens = catalogMatchTokens(q);
  if (!tokens.length) return [];
  try {
    const params: string[] = [];
    const tokenClauses: string[] = [];
    for (const token of tokens) {
      params.push(`%${token.replace(/[%_]/g, '')}%`);
      const idx = params.length;
      tokenClauses.push(
        `(title ILIKE $${idx} OR label ILIKE $${idx} OR coalesce(brand, '') ILIKE $${idx})`,
      );
    }
    const compact = q.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    let pidClause = '';
    if (compact.length === 16) {
      params.push(compact);
      pidClause = ` OR product_id = $${params.length}`;
    }
    const result = await db.query<{ productId: string }>(
      `SELECT product_id AS "productId"
       FROM flipkart_manual_supercoin_watches
       WHERE active IS TRUE
         AND ((${tokenClauses.join(' AND ')})${pidClause})
       ORDER BY
         CASE WHEN in_stock IS NOT TRUE THEN 0 ELSE 1 END,
         has_banner DESC NULLS LAST,
         updated_at DESC
       LIMIT 200`,
      params,
    );
    return result.rows.map((row) => row.productId.toUpperCase());
  } catch {
    // Local UI without tunnel / DB down — search-only still works.
    return [];
  }
}

export async function POST(request: Request) {
  let body: { query?: string; page?: number; seedCatalog?: boolean };
  try {
    body = await request.json() as { query?: string; page?: number; seedCatalog?: boolean };
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const query = typeof body.query === 'string' ? body.query.trim() : '';
  if (!query) {
    return NextResponse.json({ error: 'query is required' }, { status: 400 });
  }

  const pageRaw = typeof body.page === 'number' ? body.page : Number(body.page);
  const page = Number.isFinite(pageRaw) ? Math.floor(pageRaw) : 1;
  if (page < 1 || page > MAX_PAGE) {
    return NextResponse.json({ error: `page must be 1–${MAX_PAGE}` }, { status: 400 });
  }

  const seedCatalog = body.seedCatalog !== false;

  const cookie = resolveFlipkartCookieEnv();
  if (!cookie) {
    return NextResponse.json({ error: 'FLIPKART_COOKIE is not set' }, { status: 400 });
  }

  const url = searchUrl(query, page);
  const started = Date.now();
  try {
    const response = await fetch(url, {
      headers: {
        accept: 'text/html,application/xhtml+xml',
        'accept-language': 'en-IN,en;q=0.9',
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        cookie,
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(45_000),
    });
    const html = await response.text();
    if (!response.ok) {
      return NextResponse.json({ error: `Flipkart HTTP ${response.status}`, page }, { status: 502 });
    }
    const hrefPids = collectPidsFromHref(html);
    const statePids = collectPidsFromInitialState(html);
    const searchPids = mergeUnique(hrefPids, statePids);
    // Seed on every page response so single-page callers still get catalogue OOS;
    // multi-page hunters dedupe via their own seen set.
    const catalogPids = seedCatalog ? await catalogSeedPids(query) : [];
    const pids = mergeUnique(searchPids, catalogPids);
    return NextResponse.json({
      pids,
      searchPids,
      catalogSeedPids: catalogPids,
      count: pids.length,
      searchCount: searchPids.length,
      catalogSeedCount: catalogPids.length,
      includeOutOfStock: true,
      page,
      maxPage: MAX_PAGE,
      ms: Date.now() - started,
    });
  } catch (error) {
    return NextResponse.json({
      error: error instanceof Error ? error.message : 'Search fetch failed',
      page,
    }, { status: 502 });
  }
}
