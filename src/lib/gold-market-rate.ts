/**
 * Indian 24K (999) gold market rate — IBJA via free api.dharun.dev bullion feed.
 * Prefer this over USD spot APIs (xaus) or estimated retail markups (goldprice.earth).
 */

/** India GST on gold jewellery / coins — IBJA publishes ex-GST. */
export const GOLD_GST_RATE = 0.03;

export const GOLD_MARKET_RATE_SOURCE = {
  name: 'IBJA + 3% GST',
  api: 'https://api.dharun.dev/v1/bullion',
  url: 'https://ibjarates.com/',
  attribution:
    'IBJA 24K benchmark (ibjarates.com) + 3% GST for retail comparison. Making charges not included.',
} as const;

export function applyGoldGst(ratePerGramExGst: number): number {
  return Math.round(ratePerGramExGst * (1 + GOLD_GST_RATE) * 10) / 10;
}

/** Build a rate object when only a single ₹/g figure is known (already comparison-ready). */
export function goldMarketRateFromValue(
  ratePerGram: number,
  options: {
    sourceName?: string;
    sourceUrl?: string;
    attribution?: string;
    includesGst?: boolean;
  } = {},
): GoldMarketRate {
  const includesGst = options.includesGst !== false;
  const exGst = includesGst
    ? Math.round((ratePerGram / (1 + GOLD_GST_RATE)) * 10) / 10
    : ratePerGram;
  const withGst = includesGst ? ratePerGram : applyGoldGst(ratePerGram);
  return {
    ratePerGram: withGst,
    ratePerGramExGst: exGst,
    gstRate: GOLD_GST_RATE,
    purity: '999',
    karat: '24K',
    currency: 'INR',
    rateDate: null,
    session: null,
    fetchedAt: new Date().toISOString(),
    sourceName: options.sourceName ?? GOLD_MARKET_RATE_SOURCE.name,
    sourceUrl: options.sourceUrl ?? GOLD_MARKET_RATE_SOURCE.url,
    attribution: options.attribution ?? GOLD_MARKET_RATE_SOURCE.attribution,
    cached: false,
    stale: false,
  };
}

/** Fresh cache window — IBJA posts AM/PM; avoid hammering the free API. */
export const GOLD_MARKET_CACHE_TTL_MS = 5 * 60 * 1000;
/** Beyond this, never show the cached figure as live. */
export const GOLD_MARKET_MAX_STALE_MS = 6 * 60 * 60 * 1000;
/** Sanity band for ₹/g 24K in India. */
const RATE_MIN = 8_000;
const RATE_MAX = 30_000;

export type GoldMarketRate = {
  /** Comparison rate — IBJA + GST (what we show as live market). */
  ratePerGram: number;
  /** Raw IBJA ₹/g before GST. */
  ratePerGramExGst: number;
  gstRate: number;
  purity: string;
  karat: string;
  currency: 'INR';
  rateDate: string | null;
  session: string | null;
  fetchedAt: string;
  sourceName: string;
  sourceUrl: string;
  attribution: string;
  cached: boolean;
  stale: boolean;
};

export type GoldMarketRateResult =
  | { ok: true; rate: GoldMarketRate; error: null }
  | { ok: false; rate: null; error: string };

export type VsMarketComparison = {
  productRatePerFineGram: number;
  marketRatePerGram: number;
  /** product − market (negative = below market). */
  deltaPerGram: number;
  pctVsMarket: number;
  belowMarket: boolean;
  atMarket: boolean;
  label: 'BELOW MARKET' | 'ABOVE MARKET' | 'AT MARKET';
};

type CacheEntry = {
  atMs: number;
  rate: Omit<GoldMarketRate, 'cached' | 'stale'>;
};

let memoryCache: CacheEntry | null = null;

type BullionRow = {
  metal?: string;
  purity?: string;
  karat?: string;
  session?: string;
  perGram?: number;
  rupees?: number;
  unit?: string;
};

type BullionPayload = {
  data?: {
    date?: string;
    rates?: BullionRow[];
  };
  meta?: {
    source?: {
      name?: string;
      url?: string;
      attribution?: string;
    };
  };
};

function isFinitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function pick24kRow(rates: BullionRow[]): BullionRow | null {
  const gold = rates.filter((row) => String(row.metal || '').toLowerCase() === 'gold');
  const by999 = gold.find((row) => String(row.purity || '') === '999' || String(row.karat || '').toUpperCase() === '24K');
  return by999 ?? null;
}

function perGramFromRow(row: BullionRow): number | null {
  if (isFinitePositive(row.perGram)) return row.perGram;
  if (isFinitePositive(row.rupees) && String(row.unit || '').toLowerCase().includes('10')) {
    return row.rupees / 10;
  }
  return null;
}

export function parseDharunBullion24k(
  payload: unknown,
  fetchedAt = new Date().toISOString(),
): GoldMarketRate | null {
  if (!payload || typeof payload !== 'object') return null;
  const body = payload as BullionPayload;
  const rates = Array.isArray(body.data?.rates) ? body.data!.rates! : [];
  const row = pick24kRow(rates);
  if (!row) return null;
  const perGram = perGramFromRow(row);
  if (perGram == null || perGram < RATE_MIN || perGram > RATE_MAX) return null;

  const exGst = Math.round(perGram * 10) / 10;
  return {
    ratePerGramExGst: exGst,
    ratePerGram: applyGoldGst(exGst),
    gstRate: GOLD_GST_RATE,
    purity: String(row.purity || '999'),
    karat: String(row.karat || '24K'),
    currency: 'INR',
    rateDate: typeof body.data?.date === 'string' ? body.data.date : null,
    session: typeof row.session === 'string' ? row.session : null,
    fetchedAt,
    // Always credit IBJA + GST for the comparison figure we publish.
    sourceName: GOLD_MARKET_RATE_SOURCE.name,
    sourceUrl: GOLD_MARKET_RATE_SOURCE.url,
    attribution: GOLD_MARKET_RATE_SOURCE.attribution,
    cached: false,
    stale: false,
  };
}

/**
 * Compare a product's ₹/fine-gram (already purity-normalized) to 24K IBJA ₹/g.
 * Do not pass raw ₹/g of 22K stock without fineness normalization.
 */
export function compareProductRateToMarket(
  productRatePerFineGram: number | null | undefined,
  marketRatePerGram: number | null | undefined,
): VsMarketComparison | null {
  if (!isFinitePositive(productRatePerFineGram) || !isFinitePositive(marketRatePerGram)) {
    return null;
  }
  const delta = productRatePerFineGram - marketRatePerGram;
  const pct = (delta / marketRatePerGram) * 100;
  const atMarket = Math.abs(delta) < 0.5;
  const belowMarket = delta < -0.5;
  return {
    productRatePerFineGram,
    marketRatePerGram,
    deltaPerGram: delta,
    pctVsMarket: pct,
    belowMarket,
    atMarket,
    label: atMarket ? 'AT MARKET' : belowMarket ? 'BELOW MARKET' : 'ABOVE MARKET',
  };
}

export function formatInrPerGram(value: number, fractionDigits = 0): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: fractionDigits,
    minimumFractionDigits: fractionDigits,
  }).format(Math.round(value * 10 ** fractionDigits) / 10 ** fractionDigits);
}

/** Screenshot / TG order: `₹800/g BELOW MARKET (6.15%)`. */
export function formatVsMarketSummary(vs: VsMarketComparison): string {
  const absDelta = formatInrPerGram(Math.abs(vs.deltaPerGram));
  const pct = Math.abs(vs.pctVsMarket).toFixed(2);
  if (vs.atMarket) return `${absDelta}/g AT MARKET (0.00%)`;
  const side = vs.belowMarket ? 'BELOW MARKET' : 'ABOVE MARKET';
  return `${absDelta}/g ${side} (${pct}%)`;
}

export function clearGoldMarketRateCache(): void {
  memoryCache = null;
}

function fromCache(nowMs: number): GoldMarketRateResult | null {
  if (!memoryCache) return null;
  const age = nowMs - memoryCache.atMs;
  if (age > GOLD_MARKET_MAX_STALE_MS) {
    memoryCache = null;
    return null;
  }
  const stale = age > GOLD_MARKET_CACHE_TTL_MS;
  // Within max-stale we may serve while refreshing; callers decide via `stale`.
  // For display-as-live we only auto-return fresh hits here.
  if (stale) return null;
  return {
    ok: true,
    error: null,
    rate: {
      ...memoryCache.rate,
      cached: true,
      stale: false,
    },
  };
}

function storeCache(rate: GoldMarketRate, atMs: number): void {
  const { cached: _c, stale: _s, ...rest } = rate;
  memoryCache = { atMs, rate: rest };
}

/** Last good cache even if TTL expired — only when still under MAX_STALE. */
function staleCache(nowMs: number): GoldMarketRate | null {
  if (!memoryCache) return null;
  const age = nowMs - memoryCache.atMs;
  if (age > GOLD_MARKET_MAX_STALE_MS) {
    memoryCache = null;
    return null;
  }
  return {
    ...memoryCache.rate,
    cached: true,
    stale: age > GOLD_MARKET_CACHE_TTL_MS,
  };
}

export async function fetchIndian24kGoldMarketRate(
  fetcher: typeof fetch = fetch,
  options: { bypassCache?: boolean } = {},
): Promise<GoldMarketRateResult> {
  const nowMs = Date.now();
  if (!options.bypassCache) {
    const hit = fromCache(nowMs);
    if (hit) return hit;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const response = await fetcher(GOLD_MARKET_RATE_SOURCE.api, {
        signal: controller.signal,
        cache: 'no-store',
        headers: {
          accept: 'application/json',
          'user-agent': 'DealRadar/0.1 (+indian-24k-gold-rate)',
        },
      });
      if (!response.ok) {
        const stale = staleCache(nowMs);
        if (stale) {
          return { ok: true, rate: stale, error: null };
        }
        return { ok: false, rate: null, error: `HTTP ${response.status}` };
      }
      const payload = await response.json();
      const fetchedAt = new Date().toISOString();
      const parsed = parseDharunBullion24k(payload, fetchedAt);
      if (!parsed) {
        const stale = staleCache(nowMs);
        if (stale) return { ok: true, rate: stale, error: null };
        return { ok: false, rate: null, error: '24K IBJA rate missing from bullion feed' };
      }
      storeCache(parsed, Date.now());
      return { ok: true, rate: { ...parsed, cached: false, stale: false }, error: null };
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    const stale = staleCache(nowMs);
    if (stale) return { ok: true, rate: stale, error: null };
    return {
      ok: false,
      rate: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function goldMarketRatePublicJson(rate: GoldMarketRate) {
  return {
    ok: true as const,
    ratePerGram: rate.ratePerGram,
    ratePerGramExGst: rate.ratePerGramExGst,
    gstRate: rate.gstRate,
    gstPct: Math.round(rate.gstRate * 100),
    purity: rate.purity,
    karat: rate.karat,
    currency: rate.currency,
    rateDate: rate.rateDate,
    session: rate.session,
    fetchedAt: rate.fetchedAt,
    cached: rate.cached,
    stale: rate.stale,
    source: {
      name: rate.sourceName,
      url: rate.sourceUrl,
      api: GOLD_MARKET_RATE_SOURCE.api,
      attribution: rate.attribution,
    },
  };
}
