import { NextResponse } from 'next/server';
import {
  assertSafeDealFinderDatabaseUrl,
  loadPriceHistoryContext,
  recordProductPriceSnapshots,
  resolveDealFinderDatabaseUrl,
  withCurrentPriceContext,
  type PriceHistoryContext,
  type PriceHistorySnapshot,
} from '@/lib/deal-finder-db';
import { resolveFlipkartCookieEnv } from '@/lib/flipkart-cookie';
import {
  classifyDealPricingSignal,
  deriveMrpDiscountPercentage,
  deriveSuperCoinPercentage,
  flipkartCanonicalProductUrl,
  isFlipkartTrafficBlockHtml,
  matchSuperCoinBanner,
  pickFlipkartProductPageUrl,
  pickFlipkartProductTitle,
  readProductDealOffers,
  readProductHtmlOffer,
  type DealOffer,
  type DealPricingSignal,
} from '@/lib/flipkart-supercoins';
import {
  availabilityProbeAlternateLidLimit,
  isAvailableSomewhere,
  orderAlternateListingIds,
  readAvailabilitySignals,
  shouldProbeAlternateListings,
  collectProductListingIds,
} from '@/lib/manual-supercoin-availability-probe';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PAGE_FETCH_URL = 'https://www.flipkart.com/api/4/page/fetch';
const MAX_PIDS = 40;

function pageUriFromProductUrl(url: string) {
  try {
    const parsed = new URL(url);
    const uri = `${parsed.pathname}${parsed.search}`;
    return uri.length > 1 ? uri : null;
  } catch {
    return null;
  }
}

/**
 * Same page/fetch shape as availability probe workers:
 * require buy-box CTAs — SuperCoins text alone is not enough.
 */
async function probePageFetch(url: string, cookie: string) {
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
    signal: AbortSignal.timeout(25_000),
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

async function probeHtml(url: string, cookie: string) {
  const response = await fetch(url, {
    headers: {
      Accept: 'text/html',
      'User-Agent': USER_AGENT,
      Cookie: cookie,
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

/**
 * Deal-finder: page/fetch only for the happy path.
 * No HTML “confirm” when SuperCoins text is missing — if page/fetch has buy-box
 * and no cashback, treat as no banner (same truth as gold-coin scans on this login).
 * HTML only if page/fetch itself fails.
 */
async function probeOne(
  url: string,
  cookie: string,
): Promise<{ html: string; ms: number; source: 'page_fetch' | 'html'; pageFetch: string | null }> {
  const started = Date.now();
  try {
    const html = await probePageFetch(url, cookie);
    return { html, pageFetch: html, ms: Date.now() - started, source: 'page_fetch' };
  } catch {
    const html = await probeHtml(url, cookie);
    return { html, pageFetch: null, ms: Date.now() - started, source: 'html' };
  }
}

async function fetchSellersListingIds(productId: string, cookie: string): Promise<string[]> {
  try {
    const response = await fetch(`https://www.flipkart.com/sellers?pid=${encodeURIComponent(productId)}`, {
      headers: {
        Accept: 'text/html',
        'User-Agent': USER_AGENT,
        Cookie: cookie,
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return [];
    return collectProductListingIds(await response.text(), productId);
  } catch {
    return [];
  }
}

/**
 * Pid-only buyable without high-SC banner → try other lids (probe worker parity).
 * This pass only — does not persist lid.
 */
async function probeAlternateListings(input: {
  productId: string;
  seedHtml: string;
  cookie: string;
  startedMs: number;
}): Promise<{
  html: string;
  pageFetch: string | null;
  ms: number;
  source: 'page_fetch' | 'html';
  listingId: string;
} | null> {
  const sellerLids = await fetchSellersListingIds(input.productId, input.cookie);
  const ordered = orderAlternateListingIds({
    productId: input.productId,
    seedHtml: input.seedHtml,
    sellerLids,
  });
  const limit = availabilityProbeAlternateLidLimit();
  for (const listingId of ordered.slice(0, limit)) {
    const url = flipkartCanonicalProductUrl(input.productId, listingId);
    try {
      const probed = await probeOne(url, input.cookie);
      const signals = readAvailabilitySignals(probed.html);
      if (!isAvailableSomewhere(signals)) continue;
      return {
        html: probed.html,
        pageFetch: probed.pageFetch,
        ms: Date.now() - input.startedMs,
        source: probed.source,
        listingId,
      };
    } catch {
      // try next lid
    }
  }
  return null;
}

function pickBetterOffer(primaryHtml: string, secondaryHtml: string | null) {
  const primary = readProductHtmlOffer(primaryHtml);
  if (!secondaryHtml) return primary;
  const secondary = readProductHtmlOffer(secondaryHtml);
  return {
    loggedIn: primary.loggedIn || secondary.loggedIn,
    session: primary.session !== 'unknown' ? primary.session : secondary.session,
    coinAmount: primary.coinAmount ?? secondary.coinAmount,
    bannerText: primary.bannerText ?? secondary.bannerText,
    price: primary.price ?? secondary.price,
    mrp: primary.mrp ?? secondary.mrp,
    nepPrice: primary.nepPrice ?? secondary.nepPrice,
    imageUrl: primary.imageUrl ?? secondary.imageUrl,
    seller: primary.seller ?? secondary.seller,
  };
}

export type BannerProbeRow = {
  productId: string;
  hasBanner: boolean;
  coinAmount: number | null;
  price: number | null;
  mrp: number | null;
  nepPrice: number | null;
  percentage: number | null;
  mrpDiscountPct: number | null;
  signal: DealPricingSignal | null;
  seller: string | null;
  offers: DealOffer[];
  prevPrice: number | null;
  dropPctVsPrev: number | null;
  minPrice7d: number | null;
  isNewLow7d: boolean;
  title: string | null;
  imageUrl: string | null;
  productUrl: string;
  ms: number;
  source: 'page_fetch' | 'html' | null;
  error: string | null;
};

function emptyHistory(): PriceHistoryContext {
  return {
    prevPrice: null,
    prevSeenAt: null,
    dropPctVsPrev: null,
    minPrice7d: null,
    isNewLow7d: false,
  };
}

function emptyRow(productId: string, productUrl: string, error: string | null): BannerProbeRow {
  return {
    productId,
    hasBanner: false,
    coinAmount: null,
    price: null,
    mrp: null,
    nepPrice: null,
    percentage: null,
    mrpDiscountPct: null,
    signal: null,
    seller: null,
    offers: [],
    ...emptyHistory(),
    title: null,
    imageUrl: null,
    productUrl,
    ms: 0,
    source: null,
    error,
  };
}

export async function POST(request: Request) {
  let body: { pids?: unknown };
  try {
    body = await request.json() as { pids?: unknown };
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const rawPids = Array.isArray(body.pids) ? body.pids : [];
  const pids: string[] = [];
  const seen = new Set<string>();
  for (const item of rawPids) {
    const pid = String(item || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{16}$/.test(pid) || seen.has(pid)) continue;
    seen.add(pid);
    pids.push(pid);
    if (pids.length >= MAX_PIDS) break;
  }
  if (!pids.length) {
    return NextResponse.json({ error: 'pids required' }, { status: 400 });
  }

  const cookie = resolveFlipkartCookieEnv();
  if (!cookie) {
    return NextResponse.json({ error: 'FLIPKART_COOKIE is not set' }, { status: 400 });
  }

  const started = Date.now();
  let historyConfigured = false;
  let historyOk = false;
  let historyError: string | null = null;
  let historyByPid = new Map<string, PriceHistoryContext>();
  const rawHistoryUrl = resolveDealFinderDatabaseUrl();
  if (rawHistoryUrl) {
    try {
      assertSafeDealFinderDatabaseUrl(rawHistoryUrl);
      historyConfigured = true;
      historyByPid = await loadPriceHistoryContext(pids);
      historyOk = true;
    } catch (error) {
      historyError = error instanceof Error ? error.message : String(error);
      console.warn('[deal-finder] local history unavailable (scan continues):', historyError);
    }
  }

  const pendingSnapshots: PriceHistorySnapshot[] = [];
  const rows = await Promise.all(pids.map(async (productId): Promise<BannerProbeRow> => {
    const productUrl = flipkartCanonicalProductUrl(productId);
    try {
      const startedMs = Date.now();
      let probed = await probeOne(productUrl, cookie);
      let signals = readAvailabilitySignals(probed.html);
      let listingId: string | null = null;

      // Probe-worker parity: buyable pid-only without high-SC → try other lids.
      if (shouldProbeAlternateListings(signals, probed.html)) {
        const alt = await probeAlternateListings({
          productId,
          seedHtml: probed.html,
          cookie,
          startedMs,
        });
        if (alt) {
          probed = {
            html: alt.html,
            pageFetch: alt.pageFetch,
            ms: alt.ms,
            source: alt.source,
          };
          signals = readAvailabilitySignals(probed.html);
          listingId = alt.listingId;
        }
      }

      const blocked = isFlipkartTrafficBlockHtml(probed.html);
      if (blocked) {
        const history = withCurrentPriceContext(historyByPid.get(productId), null);
        return {
          ...emptyRow(productId, productUrl, 'Flipkart traffic block'),
          prevPrice: history.prevPrice,
          minPrice7d: history.minPrice7d,
          ms: probed.ms,
          source: probed.source,
        };
      }

      // Offers: keep page/fetch blob when present (bank/NEP live there) + final HTML.
      const offer = pickBetterOffer(probed.html, probed.pageFetch && probed.pageFetch !== probed.html
        ? probed.pageFetch
        : null);
      // Banner / SC% — same gate as availability probe workers (>50% + banner text).
      const hasBanner = signals.banner;
      const bannerMatch = matchSuperCoinBanner(probed.html);
      const coinAmount = hasBanner
        ? (offer.coinAmount ?? (bannerMatch
          ? Number(String(bannerMatch[1]).replace(/,/g, ''))
          : null))
        : (offer.coinAmount ?? null);
      const percentage = deriveSuperCoinPercentage(
        coinAmount != null && Number.isFinite(coinAmount) ? coinAmount : null,
        offer.price,
      );
      const mrpDiscountPct = deriveMrpDiscountPercentage(offer.mrp, offer.price);
      const offers = readProductDealOffers(probed.pageFetch || probed.html);
      if (probed.pageFetch && probed.pageFetch !== probed.html) {
        for (const extra of readProductDealOffers(probed.html)) {
          if (!offers.some((row) => row.title === extra.title && row.amountText === extra.amountText)) {
            offers.push(extra);
          }
        }
      }
      const exactUrl = listingId
        ? flipkartCanonicalProductUrl(productId, listingId)
        : (pickFlipkartProductPageUrl(probed.html, productId, productUrl) || productUrl);
      const history = withCurrentPriceContext(historyByPid.get(productId), offer.price);
      if (historyOk) {
        pendingSnapshots.push({
          productId,
          price: offer.price,
          mrp: offer.mrp,
          seller: offer.seller,
          hasBanner,
          coinAmount: coinAmount != null && Number.isFinite(coinAmount) ? coinAmount : null,
          scPercentage: percentage,
          mrpDiscountPct,
        });
      }
      return {
        productId,
        hasBanner,
        coinAmount: coinAmount != null && Number.isFinite(coinAmount) ? coinAmount : null,
        price: offer.price,
        mrp: offer.mrp,
        nepPrice: offer.nepPrice,
        percentage,
        mrpDiscountPct,
        signal: classifyDealPricingSignal({ mrpDiscountPct }),
        seller: offer.seller,
        offers: offers.slice(0, 12),
        prevPrice: history.prevPrice,
        dropPctVsPrev: history.dropPctVsPrev,
        minPrice7d: history.minPrice7d,
        isNewLow7d: history.isNewLow7d,
        title: pickFlipkartProductTitle(probed.html),
        imageUrl: offer.imageUrl,
        productUrl: exactUrl,
        ms: probed.ms,
        source: probed.source,
        error: null,
      };
    } catch (error) {
      return emptyRow(
        productId,
        productUrl,
        error instanceof Error ? error.message : 'probe failed',
      );
    }
  }));

  if (historyOk && pendingSnapshots.length) {
    try {
      await recordProductPriceSnapshots(pendingSnapshots);
    } catch (error) {
      historyOk = false;
      historyError = error instanceof Error ? error.message : String(error);
      console.warn('[deal-finder] local history write failed:', historyError);
    }
  }

  return NextResponse.json({
    rows,
    count: rows.length,
    bannerCount: rows.filter((row) => row.hasBanner).length,
    historyConfigured,
    historyEnabled: historyOk,
    historyError,
    ms: Date.now() - started,
  });
}
