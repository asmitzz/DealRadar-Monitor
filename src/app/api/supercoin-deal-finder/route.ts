import { NextResponse } from 'next/server';
import { resolveFlipkartCookieEnv } from '@/lib/flipkart-cookie';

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

function collectPids(html: string) {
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

export async function POST(request: Request) {
  let body: { query?: string; page?: number };
  try {
    body = await request.json() as { query?: string; page?: number };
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
    const pids = collectPids(html);
    return NextResponse.json({
      pids,
      count: pids.length,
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
