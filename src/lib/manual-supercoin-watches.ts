import path from 'node:path';
import { chromium } from 'playwright';
import { db } from './db';
import { resolveFlipkartCookieEnv } from './flipkart-cookie';

export { resolveFlipkartCookieEnv } from './flipkart-cookie';
import {
  ManualSupercoinScanLeaseLostError,
  currentManualSupercoinScanLease,
  manualSupercoinScanLeaseGuardSql,
} from './manual-supercoin-scan-lease';
import {
  cleanFlipkartProductTitle,
  deriveSuperCoinPercentage,
  flipkartCanonicalProductUrl,
  isStubFlipkartProductTitle,
  isStubFlipkartProductUrl,
  normalizeFlipkartProductUrl,
  resolveFlipkartWatchPageUrl,
  withFlipkartListingId,
  pickFlipkartProductTitle,
  readProductHtmlOffer,
} from './flipkart-supercoins';

export {
  cleanFlipkartProductTitle,
  flipkartCanonicalProductUrl,
  isStubFlipkartProductTitle,
  isStubFlipkartProductUrl,
  pickFlipkartProductTitle,
  resolveFlipkartWatchPageUrl,
  withFlipkartListingId,
} from './flipkart-supercoins';

export const MANUAL_SUPERCOIN_DEAL_PERCENT = 50;
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PROFILE = path.resolve(process.env.FLIPKART_SCRAPLING_PROFILE_DIR ?? '.scrapling/flipkart-profile');

export type ManualSupercoinWatch = {
  productId: string;
  label: string;
  sourceShortUrl: string | null;
  productUrl: string;
  listingId: string | null;
  title: string | null;
  brand: string | null;
  imageUrl: string | null;
  price: number | null;
  coinAmount: number | null;
  supercoinPercentage: number | null;
  bannerText: string | null;
  hasBanner: boolean;
  eligible: boolean;
  session: string | null;
  seller: string | null;
  inStock: boolean | null;
  stockDeliverableCount: number | null;
  stockChecked: number | null;
  stockCheckedAt: string | null;
  stockError: string | null;
  stockPins: unknown;
  /** True when last stock pass early-exited / timed out — View locations should full-refresh. */
  stockPinsPartial: boolean;
  /** Last confident non-empty pin list (kept across restock NULL / OOS []). */
  lastStockAvailablePins: unknown;
  lastStockAvailablePinsAt: string | null;
  lastStockAvailablePinsSeller: string | null;
  previouslyInStock: boolean;
  lastStockNotifiedAt: string | null;
  /** Last stock-alert Telegram message_id in the channel (for delete-before-repost). */
  lastTelegramMessageId: number | null;
  /** Bot-specific cached sendPhoto file_id; avoids Telegram re-fetching image_url. */
  telegramPhotoFileId: string | null;
  /** Stable Telegram-side id for debugging/dedupe only; not sendable. */
  telegramPhotoFileUniqueId: string | null;
  /** image_url normalized to https: when the file_id cache was stored. */
  telegramPhotoSourceUrl: string | null;
  telegramPhotoCachedAt: string | null;
  affiliateUrl: string | null;
  affiliateProvider: string | null;
  affiliateStatus: 'pending' | 'ready' | 'failed';
  affiliateLastAttemptedAt: string | null;
  affiliateError: string | null;
  earnlyAffiliateUrl: string | null;
  earnlyAffiliateStatus: 'pending' | 'ready' | 'failed' | 'skipped';
  earnlyAffiliateLastAttemptedAt: string | null;
  earnlyAffiliateError: string | null;
  lastError: string | null;
  lastCheckedAt: string | null;
  firstAddedAt: string;
  updatedAt: string;
  active: boolean;
  /** When false, scanner skips Telegram alerts. Manual Post to Telegram ignores this. */
  scanNotify: boolean;
  /** When true, probe needs 3 consecutive matching passes before Telegram notify / Notify-Me clear. */
  notifyDebounce: boolean;
  /** Availability-probe shard: worker-1…worker-19 (hot 1-SKU on 1–15, rest on 16–19). */
  probeWorker: string;
};

export type ManualSupercoinCheck = {
  label: string;
  sourceShortUrl?: string | null;
  productUrl: string;
  productId: string;
  listingId: string | null;
  title: string | null;
  brand: string | null;
  imageUrl: string | null;
  price: number | null;
  coinAmount: number | null;
  supercoinPercentage: number | null;
  bannerText: string | null;
  hasBanner: boolean;
  eligible: boolean;
  session: string | null;
  /** Seller shown on the PDP with the yellow SuperCoins banner (when present). */
  seller: string | null;
  error?: string;
};

const columns = `product_id AS "productId",
  label,
  source_short_url AS "sourceShortUrl",
  product_url AS "productUrl",
  listing_id AS "listingId",
  title,
  brand,
  image_url AS "imageUrl",
  price::float,
  coin_amount AS "coinAmount",
  supercoin_percentage::float AS "supercoinPercentage",
  banner_text AS "bannerText",
  has_banner AS "hasBanner",
  eligible,
  session,
  seller,
  in_stock AS "inStock",
  stock_deliverable_count AS "stockDeliverableCount",
  stock_checked AS "stockChecked",
  stock_checked_at AS "stockCheckedAt",
  stock_error AS "stockError",
  stock_pins AS "stockPins",
  stock_pins_partial AS "stockPinsPartial",
  last_stock_available_pins AS "lastStockAvailablePins",
  last_stock_available_pins_at AS "lastStockAvailablePinsAt",
  last_stock_available_pins_seller AS "lastStockAvailablePinsSeller",
  previously_in_stock AS "previouslyInStock",
  last_stock_notified_at AS "lastStockNotifiedAt",
  last_telegram_message_id AS "lastTelegramMessageId",
  telegram_photo_file_id AS "telegramPhotoFileId",
  telegram_photo_file_unique_id AS "telegramPhotoFileUniqueId",
  telegram_photo_source_url AS "telegramPhotoSourceUrl",
  telegram_photo_cached_at AS "telegramPhotoCachedAt",
  affiliate_url AS "affiliateUrl",
  affiliate_provider AS "affiliateProvider",
  affiliate_status AS "affiliateStatus",
  affiliate_last_attempted_at AS "affiliateLastAttemptedAt",
  affiliate_error AS "affiliateError",
  earnly_affiliate_url AS "earnlyAffiliateUrl",
  earnly_affiliate_status AS "earnlyAffiliateStatus",
  earnly_affiliate_last_attempted_at AS "earnlyAffiliateLastAttemptedAt",
  earnly_affiliate_error AS "earnlyAffiliateError",
  last_error AS "lastError",
  last_checked_at AS "lastCheckedAt",
  first_added_at AS "firstAddedAt",
  updated_at AS "updatedAt",
  active,
  scan_notify AS "scanNotify",
  notify_debounce AS "notifyDebounce",
  probe_worker AS "probeWorker"`;

/** Slim panel SELECT — pin *count* only; no stock_pins / notify / affiliate error blobs. */
const panelColumns = `product_id AS "productId",
  label,
  source_short_url AS "sourceShortUrl",
  product_url AS "productUrl",
  title,
  brand,
  image_url AS "imageUrl",
  price::float,
  coin_amount AS "coinAmount",
  supercoin_percentage::float AS "supercoinPercentage",
  banner_text AS "bannerText",
  has_banner AS "hasBanner",
  eligible,
  in_stock AS "inStock",
  stock_deliverable_count AS "stockDeliverableCount",
  stock_checked AS "stockChecked",
  stock_checked_at AS "stockCheckedAt",
  stock_error AS "stockError",
  last_checked_at AS "lastCheckedAt",
  affiliate_url AS "affiliateUrl",
  affiliate_status AS "affiliateStatus",
  earnly_affiliate_url AS "earnlyAffiliateUrl",
  earnly_affiliate_status AS "earnlyAffiliateStatus",
  scan_notify AS "scanNotify",
  notify_debounce AS "notifyDebounce",
  probe_worker AS "probeWorker"`;

export const MANUAL_SUPERCOIN_PANEL_PAGE_SIZE = 50;

export type ManualSupercoinStockFilter = 'in-stock' | 'out-of-stock' | 'all';

export type ManualSupercoinPanelCoverage = {
  total: number;
  withBanner: number;
  eligible: number;
  inStock: number;
  outOfStock: number;
};

export type ManualSupercoinPanelPage = {
  items: ManualSupercoinWatch[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  stock: ManualSupercoinStockFilter;
  coverage: ManualSupercoinPanelCoverage;
};

export function extractFlipkartProductUrl(text: string | null | undefined) {
  if (!text) return null;
  try {
    const url = new URL(text);
    const dl = url.searchParams.get('dl') || url.searchParams.get('url') || url.searchParams.get('redirect');
    if (dl) {
      const decoded = decodeURIComponent(dl);
      const normalized = normalizeFlipkartProductUrl(decoded);
      if (normalized) return normalized;
    }
  } catch {
    // Keep scanning the raw text for a Flipkart product URL.
  }
  const match = text.match(/https?:\/\/(?:www\.)?flipkart\.com\/[^"'\\\s<>]+/i);
  if (match) {
    const decoded = decodeURIComponent(match[0].replaceAll('&amp;', '&'));
    return normalizeFlipkartProductUrl(decoded) ?? decoded.split('#')[0];
  }
  return normalizeFlipkartProductUrl(text);
}

export function pidFromProductUrl(url: string | null | undefined) {
  if (!url) return null;
  try {
    const pid = new URL(url).searchParams.get('pid');
    return pid && /^[A-Z0-9]{16}$/i.test(pid) ? pid.toUpperCase() : null;
  } catch {
    return null;
  }
}

export function lidFromProductUrl(url: string | null | undefined) {
  if (!url) return null;
  try {
    return new URL(url).searchParams.get('lid');
  } catch {
    return null;
  }
}

/** Flipkart share links often omit ?pid= and only keep /p/itm…. Recover pid from HTML. */
export function pidFromProductHtml(html: string) {
  const sellers = html.match(/\/sellers\?pid=([A-Z0-9]{16})/i);
  if (sellers?.[1]) return sellers[1].toUpperCase();
  const productId = html.match(/"productId"\s*:\s*"([A-Z0-9]{16})"/i);
  if (productId?.[1]) return productId[1].toUpperCase();
  const fromQuery = html.match(/[?&]pid=([A-Z0-9]{16})/i);
  if (fromQuery?.[1]) return fromQuery[1].toUpperCase();
  const explicit = [...html.matchAll(/"pid"\s*:\s*"([A-Z0-9]{16})"/gi)]
    .map(match => match[1].toUpperCase());
  const unique = [...new Set(explicit)];
  if (unique.length === 1) return unique[0];
  return null;
}

export function withFlipkartProductPid(url: string, pid: string) {
  try {
    const parsed = new URL(url);
    parsed.searchParams.set('pid', pid);
    return normalizeFlipkartProductUrl(parsed.toString()) ?? parsed.toString();
  } catch {
    return `${url}${url.includes('?') ? '&' : '?'}pid=${pid}`;
  }
}

export async function resolveShortOrProductUrl(inputUrl: string, fallbackUrl?: string | null) {
  const tryOne = async (url: string) => {
    const direct = extractFlipkartProductUrl(url);
    if (direct && pidFromProductUrl(direct)) {
      return { productUrl: direct, finalUrl: url };
    }
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' },
    });
    const finalUrl = response.url;
    const html = await response.text();
    const productUrl = extractFlipkartProductUrl(finalUrl)
      ?? extractFlipkartProductUrl(html)
      ?? extractFlipkartProductUrl(url);
    const pid = pidFromProductUrl(productUrl) ?? pidFromProductHtml(html);
    if (!productUrl || !pid) {
      throw new Error(`Could not resolve a Flipkart product URL from ${url}`);
    }
    return {
      productUrl: pidFromProductUrl(productUrl) ? productUrl : withFlipkartProductPid(productUrl, pid),
      finalUrl,
    };
  };

  try {
    return await tryOne(inputUrl);
  } catch (error) {
    const fallback = (fallbackUrl || '').trim();
    if (!fallback || fallback === inputUrl) throw error;
    return tryOne(fallback);
  }
}

export async function flipkartCookieHeader() {
  // Prefer an explicit cookie header on headless VMs (no Chrome profile needed).
  const fromEnv = resolveFlipkartCookieEnv();
  if (fromEnv) return fromEnv;

  const context = await chromium.launchPersistentContext(PROFILE, { channel: 'chrome', headless: true });
  try {
    const cookies = await context.cookies('https://www.flipkart.com');
    const header = cookies
      .filter(cookie => cookie.domain.includes('flipkart.com'))
      .map(cookie => `${cookie.name}=${cookie.value}`)
      .join('; ');
    if (!header) throw new Error('Flipkart profile has no cookies. Log in once, then retry.');
    return header;
  } finally {
    await context.close();
  }
}

async function fetchProductHtml(url: string, cookie: string) {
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
    return { html: await response.text(), finalUrl: response.url };
  }
  throw new Error('Flipkart product request failed');
}

export function isManualSupercoinEligible(input: {
  session: string | null;
  hasBanner: boolean;
  price: number | null;
  percentage: number | null;
}) {
  return Boolean(
    input.session === 'in'
    && input.hasBanner
    && input.price != null
    && input.percentage != null
    && input.percentage > MANUAL_SUPERCOIN_DEAL_PERCENT,
  );
}

export async function checkManualSupercoinUrl(input: {
  label: string;
  sourceShortUrl?: string | null;
  fallbackUrl?: string | null;
  url: string;
  cookie: string;
}): Promise<ManualSupercoinCheck> {
  const resolved = await resolveShortOrProductUrl(input.url, input.fallbackUrl);
  // Resolve pid first (paste may include a sticky affiliate lid — ignore it for fetch/store).
  let productId = pidFromProductUrl(resolved.productUrl)
    ?? pidFromProductUrl(input.url)
    ?? pidFromProductUrl(input.fallbackUrl);
  let fetchUrl = productId
    ? flipkartCanonicalProductUrl(productId)
    : (normalizeFlipkartProductUrl(resolved.productUrl) ?? resolved.productUrl);
  let { html, finalUrl } = await fetchProductHtml(fetchUrl, input.cookie);
  let offer = readProductHtmlOffer(html);
  let normalized = normalizeFlipkartProductUrl(finalUrl) ?? resolved.productUrl;
  productId = pidFromProductUrl(normalized)
    ?? pidFromProductUrl(resolved.productUrl)
    ?? pidFromProductHtml(html)
    ?? productId;
  if (!productId) throw new Error(`Missing pid for ${input.url}`);
  let title = pickFlipkartProductTitle(html, input.label);

  // Stub shells (/a/p/i, /x/p/x) often have no real <title>; retry canonical PDP (pid-only).
  if (isStubFlipkartProductUrl(normalized) || isStubFlipkartProductTitle(title)) {
    fetchUrl = flipkartCanonicalProductUrl(productId);
    ({ html, finalUrl } = await fetchProductHtml(fetchUrl, input.cookie));
    offer = readProductHtmlOffer(html);
    normalized = normalizeFlipkartProductUrl(finalUrl) ?? fetchUrl;
    productId = pidFromProductUrl(normalized) ?? productId;
    title = pickFlipkartProductTitle(html, title ?? input.label) ?? title;
  }

  // Always store pid-only — Flipkart picks the live buy-box; sticky lids hide banner sellers.
  const productUrl = flipkartCanonicalProductUrl(productId);
  const price = offer.price;
  const percentage = deriveSuperCoinPercentage(offer.coinAmount, price);
  const hasBanner = Boolean(offer.bannerText);
  const brandMatch = html.match(/"brand"\s*:\s*\{\s*"@type"\s*:\s*"Brand"\s*,\s*"name"\s*:\s*"([^"]+)"/i)
    ?? html.match(/"brand"\s*:\s*"([^"]+)"/i);
  const resolvedTitle = title
    ?? (!isStubFlipkartProductTitle(input.label) ? cleanFlipkartProductTitle(input.label) : null)
    ?? `Watch ${productId}`;
  return {
    label: !isStubFlipkartProductTitle(input.label) ? input.label : resolvedTitle,
    sourceShortUrl: input.sourceShortUrl ?? null,
    productUrl,
    productId,
    listingId: null,
    title: resolvedTitle,
    brand: brandMatch?.[1] ?? null,
    imageUrl: offer.imageUrl,
    price,
    coinAmount: offer.coinAmount,
    supercoinPercentage: percentage,
    bannerText: offer.bannerText,
    hasBanner,
    eligible: isManualSupercoinEligible({
      session: offer.session,
      hasBanner,
      price,
      percentage,
    }),
    session: offer.session,
    // Snapshot buy-box seller when banner is on (display only — not a fetch lock).
    seller: hasBanner ? (offer.seller ?? null) : null,
  };
}

export async function listManualSupercoinWatches(options?: {
  activeOnly?: boolean;
  bannerOnly?: boolean;
  /** When false, skip heavy stock_pins payloads (panel polling). Default true. */
  includeStockPins?: boolean;
  /** Availability-probe shard filter (worker-1…worker-19). */
  probeWorker?: string | null;
  /** Multi-shard filter (e.g. Hot band worker-1..15 for Rest page_fetch share). */
  probeWorkers?: readonly string[] | null;
}) {
  const clauses: string[] = [];
  const params: string[] = [];
  if (options?.activeOnly !== false) clauses.push('active = true');
  if (options?.bannerOnly) clauses.push('has_banner = true');
  if (options?.probeWorkers?.length) {
    const start = params.length + 1;
    params.push(...options.probeWorkers);
    const placeholders = options.probeWorkers.map((_, i) => `$${start + i}`);
    clauses.push(`probe_worker IN (${placeholders.join(', ')})`);
  } else if (options?.probeWorker) {
    params.push(options.probeWorker);
    clauses.push(`probe_worker = $${params.length}`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const select = options?.includeStockPins === false ? panelColumns : columns;
  const result = await db.query<ManualSupercoinWatch>(
    `SELECT ${select}
     FROM flipkart_manual_supercoin_watches
     ${where}
     ORDER BY eligible DESC, has_banner DESC, supercoin_percentage DESC NULLS LAST, updated_at DESC`,
    params,
  );
  return result.rows;
}

function normalizePanelStockFilter(stock?: string | null): ManualSupercoinStockFilter {
  if (stock === 'out-of-stock' || stock === 'all') return stock;
  return 'in-stock';
}

function panelStockClause(stock: ManualSupercoinStockFilter): string {
  if (stock === 'in-stock') return 'AND in_stock IS TRUE';
  if (stock === 'out-of-stock') return 'AND in_stock IS FALSE';
  return '';
}

/** Cheap aggregates for summary cards + stock tabs (no row payloads). */
export async function getManualSupercoinPanelCoverage(): Promise<ManualSupercoinPanelCoverage> {
  const result = await db.query<{
    total: string;
    withBanner: string;
    eligible: string;
    inStock: string;
    outOfStock: string;
  }>(
    `SELECT
       count(*)::text AS total,
       count(*) FILTER (WHERE has_banner)::text AS "withBanner",
       count(*) FILTER (WHERE has_banner AND eligible)::text AS eligible,
       count(*) FILTER (WHERE has_banner AND in_stock IS TRUE)::text AS "inStock",
       count(*) FILTER (WHERE has_banner AND in_stock IS FALSE)::text AS "outOfStock"
     FROM flipkart_manual_supercoin_watches
     WHERE active = true`,
  );
  const row = result.rows[0];
  return {
    total: Number(row?.total ?? 0),
    withBanner: Number(row?.withBanner ?? 0),
    eligible: Number(row?.eligible ?? 0),
    inStock: Number(row?.inStock ?? 0),
    outOfStock: Number(row?.outOfStock ?? 0),
  };
}

type PanelRow = ManualSupercoinWatch & { _filteredTotal?: number };

async function queryManualSupercoinPanelRows(input: {
  stockSql: string;
  pageSize: number;
  offset: number;
}) {
  return db.query<PanelRow>(
    `SELECT ${panelColumns},
            count(*) OVER()::int AS "_filteredTotal"
     FROM flipkart_manual_supercoin_watches
     WHERE active = true
       AND has_banner = true
       ${input.stockSql}
     ORDER BY eligible DESC,
              supercoin_percentage DESC NULLS LAST,
              updated_at DESC,
              product_id ASC
     LIMIT $1 OFFSET $2`,
    [input.pageSize, input.offset],
  );
}

/** Panel catalogue page — 50 banner watches, stock filter, no stock_pins. */
export async function listManualSupercoinWatchesPage(options?: {
  page?: number;
  pageSize?: number;
  stock?: string | null;
}): Promise<ManualSupercoinPanelPage> {
  const pageSize = Math.min(100, Math.max(1, Math.floor(options?.pageSize ?? MANUAL_SUPERCOIN_PANEL_PAGE_SIZE)));
  const stock = normalizePanelStockFilter(options?.stock);
  const stockSql = panelStockClause(stock);
  let page = Math.max(1, Math.floor(options?.page ?? 1));

  const [coverage, first] = await Promise.all([
    getManualSupercoinPanelCoverage(),
    queryManualSupercoinPanelRows({ stockSql, pageSize, offset: (page - 1) * pageSize }),
  ]);

  let rows = first.rows;
  let filteredTotal = rows[0]?._filteredTotal;
  if (filteredTotal == null) {
    filteredTotal = stock === 'in-stock'
      ? coverage.inStock
      : stock === 'out-of-stock'
        ? coverage.outOfStock
        : coverage.withBanner;
  }
  const totalPages = Math.max(1, Math.ceil(filteredTotal / pageSize) || 1);
  if (page > totalPages) {
    page = totalPages;
    const retry = await queryManualSupercoinPanelRows({
      stockSql,
      pageSize,
      offset: (page - 1) * pageSize,
    });
    rows = retry.rows;
    filteredTotal = rows[0]?._filteredTotal ?? filteredTotal;
  }

  return {
    items: rows.map(({ _filteredTotal: _t, ...item }) => item),
    page,
    pageSize,
    total: filteredTotal,
    totalPages,
    stock,
    coverage,
  };
}

export async function getManualSupercoinWatch(productId: string) {
  const result = await db.query<ManualSupercoinWatch>(
    `SELECT ${columns}
     FROM flipkart_manual_supercoin_watches
     WHERE product_id = $1
     LIMIT 1`,
    [productId],
  );
  return result.rows[0] ?? null;
}

/** Generic ExtraPe/Earnly short links when PID is missing from catalogue (or no ready hop). */
export const MANUAL_SUPERCOIN_AFFILIATE_FALLBACK = {
  extrape: 'https://fkrt.co/ZjEnSN',
  earnly: 'https://fkrtt.in/en/fLI2Fj',
} as const;

/** Ready short link for extension click-hop: prefer app_settings provider, else other. */
export async function getManualSupercoinReadyAffiliateHop(productId: string): Promise<{
  url: string;
  provider: 'extrape' | 'earnly';
  fallback?: boolean;
} | null> {
  const pid = productId.trim().toUpperCase();
  if (!/^[A-Z0-9]{16}$/.test(pid)) return null;
  const [preferred, result] = await Promise.all([
    getManualSupercoinAffiliateProvider(),
    db.query<{
      affiliateUrl: string | null;
      affiliateStatus: string | null;
      earnlyAffiliateUrl: string | null;
      earnlyAffiliateStatus: string | null;
    }>(
      `SELECT affiliate_url AS "affiliateUrl",
              affiliate_status AS "affiliateStatus",
              earnly_affiliate_url AS "earnlyAffiliateUrl",
              earnly_affiliate_status AS "earnlyAffiliateStatus"
       FROM flipkart_manual_supercoin_watches
       WHERE product_id = $1
         AND active = true
       LIMIT 1`,
      [pid],
    ),
  ]);
  const row = result.rows[0];
  if (row) {
    const extrape = String(row.affiliateUrl || '').trim();
    const earnly = String(row.earnlyAffiliateUrl || '').trim();
    const extrapeReady =
      row.affiliateStatus === 'ready' && /^https?:\/\//i.test(extrape)
        ? ({ url: extrape, provider: 'extrape' } as const)
        : null;
    const earnlyReady =
      row.earnlyAffiliateStatus === 'ready' && /^https?:\/\//i.test(earnly)
        ? ({ url: earnly, provider: 'earnly' } as const)
        : null;
    const hop = preferred === 'earnly' ? earnlyReady ?? extrapeReady : extrapeReady ?? earnlyReady;
    if (hop) return hop;
  }
  // Not in catalogue (or no ready product-specific hop) → generic publisher short link.
  return {
    url: MANUAL_SUPERCOIN_AFFILIATE_FALLBACK[preferred],
    provider: preferred,
    fallback: true,
  };
}

export type ManualSupercoinAffiliateProvider = 'earnly' | 'extrape';

export async function updateManualSupercoinAffiliate(input: {
  productId: string;
  affiliateUrl: string | null;
  affiliateProvider?: string | null;
  affiliateStatus: 'pending' | 'ready' | 'failed';
  affiliateError?: string | null;
}) {
  await db.query(
    `UPDATE flipkart_manual_supercoin_watches
     SET affiliate_url = $2,
         affiliate_provider = $3,
         affiliate_status = $4,
         affiliate_error = $5,
         affiliate_last_attempted_at = now(),
         updated_at = now()
     WHERE product_id = $1`,
    [
      input.productId,
      input.affiliateUrl,
      input.affiliateProvider ?? (input.affiliateStatus === 'ready' ? 'extrape' : null),
      input.affiliateStatus,
      input.affiliateError?.slice(0, 1000) ?? null,
    ],
  );
}

export async function updateManualSupercoinEarnlyAffiliate(input: {
  productId: string;
  earnlyAffiliateUrl: string | null;
  earnlyAffiliateStatus: 'pending' | 'ready' | 'failed' | 'skipped';
  earnlyAffiliateError?: string | null;
}) {
  await db.query(
    `UPDATE flipkart_manual_supercoin_watches
     SET earnly_affiliate_url = $2,
         earnly_affiliate_status = $3,
         earnly_affiliate_error = $4,
         earnly_affiliate_last_attempted_at = now(),
         updated_at = now()
     WHERE product_id = $1`,
    [
      input.productId,
      input.earnlyAffiliateUrl,
      input.earnlyAffiliateStatus,
      input.earnlyAffiliateError?.slice(0, 1000) ?? null,
    ],
  );
}

export async function getManualSupercoinAffiliateProvider(): Promise<ManualSupercoinAffiliateProvider> {
  const result = await db.query<{ value: string }>(
    `SELECT value FROM app_settings WHERE key = 'manual_supercoin_affiliate_provider' LIMIT 1`,
  );
  return result.rows[0]?.value === 'extrape' ? 'extrape' : 'earnly';
}

export async function setManualSupercoinAffiliateProvider(provider: ManualSupercoinAffiliateProvider) {
  await db.query(
    `INSERT INTO app_settings(key, value, updated_at)
     VALUES ('manual_supercoin_affiliate_provider', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [provider],
  );
  return provider;
}

const BRILLARE_DIGEST_SETTING_KEY = 'manual_supercoin_brillare_digest';

export type BrillareDigestState = {
  lastAt: string | null;
  messageId: number | null;
};

export async function getBrillareDigestState(): Promise<BrillareDigestState> {
  const result = await db.query<{ value: string }>(
    `SELECT value FROM app_settings WHERE key = $1 LIMIT 1`,
    [BRILLARE_DIGEST_SETTING_KEY],
  );
  const raw = result.rows[0]?.value;
  if (!raw) return { lastAt: null, messageId: null };
  try {
    const parsed = JSON.parse(raw) as { lastAt?: unknown; messageId?: unknown };
    return {
      lastAt: typeof parsed.lastAt === 'string' ? parsed.lastAt : null,
      messageId: typeof parsed.messageId === 'number' ? parsed.messageId : null,
    };
  } catch {
    return { lastAt: null, messageId: null };
  }
}

export async function setBrillareDigestState(state: BrillareDigestState) {
  await db.query(
    `INSERT INTO app_settings(key, value, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [BRILLARE_DIGEST_SETTING_KEY, JSON.stringify(state)],
  );
  return state;
}

/** Eligible + in-stock Brillare watches for the channel digest (fresh DB read). */
export async function listBrillareDigestWatches() {
  const result = await db.query<ManualSupercoinWatch>(
    `SELECT ${columns}
     FROM flipkart_manual_supercoin_watches
     WHERE active
       AND eligible
       AND in_stock IS TRUE
       AND (
         LOWER(COALESCE(label, '')) LIKE '%brillare%'
         OR LOWER(COALESCE(title, '')) LIKE '%brillare%'
       )
     ORDER BY COALESCE(title, label) ASC`,
  );
  return result.rows;
}

export async function setManualSupercoinTelegramMessageId(
  productId: string,
  messageId: number | null,
) {
  await db.query(
    `UPDATE flipkart_manual_supercoin_watches
     SET last_telegram_message_id = $2, updated_at = now()
     WHERE product_id = $1`,
    [productId, messageId],
  );
}

/** Rest page/fetch of a Hot SKU: banner, price, and coins. Stock and notify stay with cart. */
export async function updateManualSupercoinBannerFields(input: {
  productId: string;
  hasBanner: boolean | null;
  eligible: boolean | null;
  writeBannerText?: boolean;
  bannerText?: string | null;
  price?: number | null;
  coinAmount?: number | null;
  supercoinPercentage?: number | null;
}) {
  await db.query(
    `UPDATE flipkart_manual_supercoin_watches
     SET has_banner = COALESCE($2, has_banner),
         eligible = COALESCE($3, eligible),
         banner_text = CASE WHEN $4::boolean THEN $5 ELSE banner_text END,
         price = COALESCE($6, price),
         coin_amount = COALESCE($7, coin_amount),
         supercoin_percentage = COALESCE($8, supercoin_percentage),
         updated_at = now()
     WHERE product_id = $1`,
    [
      input.productId,
      input.hasBanner,
      input.eligible,
      Boolean(input.writeBannerText),
      input.writeBannerText ? (input.bannerText ?? null) : null,
      input.price != null && Number.isFinite(input.price) ? input.price : null,
      input.coinAmount != null && Number.isFinite(input.coinAmount) ? input.coinAmount : null,
      input.supercoinPercentage != null && Number.isFinite(input.supercoinPercentage)
        ? input.supercoinPercentage
        : null,
    ],
  );
}

/** Catalogue / scan / View locations / Post to Telegram — one URL builder. */
export function manualSupercoinWatchPageUrl(
  watch: Pick<ManualSupercoinWatch, 'productUrl' | 'sourceShortUrl'>
    & Partial<Pick<ManualSupercoinWatch, 'listingId' | 'productId'>>,
) {
  // Pid-only — never re-attach stored lid (wrong seller / no banner).
  const productId = watch.productId?.trim().toUpperCase()
    || pidFromProductUrl(watch.productUrl)
    || pidFromProductUrl(watch.sourceShortUrl);
  if (productId && /^[A-Z0-9]{16}$/.test(productId)) {
    return flipkartCanonicalProductUrl(productId);
  }
  return resolveFlipkartWatchPageUrl({
    productUrl: watch.productUrl,
    sourceShortUrl: watch.sourceShortUrl,
    productId: watch.productId ?? null,
    listingId: null,
  });
}

/** Earnly/ExtraPe short only — never Flipkart. Null when neither affiliate is ready.
 *  `preferred` is required — do not default to Earnly (channel links follow app_settings). */
export function readyAffiliateBuyUrlForManualSupercoinWatch(
  watch: Pick<
    ManualSupercoinWatch,
    | 'affiliateUrl'
    | 'affiliateStatus'
    | 'earnlyAffiliateUrl'
    | 'earnlyAffiliateStatus'
  >,
  preferred: ManualSupercoinAffiliateProvider,
): string | null {
  const earnlyReady = watch.earnlyAffiliateStatus === 'ready' && Boolean(watch.earnlyAffiliateUrl);
  const extrapeReady = watch.affiliateStatus === 'ready' && Boolean(watch.affiliateUrl);
  if (preferred === 'earnly') {
    if (earnlyReady) return watch.earnlyAffiliateUrl as string;
    if (extrapeReady) return watch.affiliateUrl as string;
  } else {
    if (extrapeReady) return watch.affiliateUrl as string;
    if (earnlyReady) return watch.earnlyAffiliateUrl as string;
  }
  return null;
}

export function buyUrlForManualSupercoinWatch(
  watch: Pick<
    ManualSupercoinWatch,
    | 'affiliateUrl'
    | 'affiliateStatus'
    | 'earnlyAffiliateUrl'
    | 'earnlyAffiliateStatus'
    | 'productUrl'
    | 'sourceShortUrl'
  > & Partial<Pick<ManualSupercoinWatch, 'listingId' | 'productId'>>,
  preferred: ManualSupercoinAffiliateProvider,
) {
  return readyAffiliateBuyUrlForManualSupercoinWatch(watch, preferred)
    || manualSupercoinWatchPageUrl(watch)
    || watch.productUrl
    || watch.sourceShortUrl
    || '';
}

/** Scanner Telegram only — UI / pincode Post to Telegram ignore this. */
export function shouldSendManualScanTelegram(watch: { scanNotify?: boolean | null }) {
  return watch.scanNotify !== false;
}

export function manualSupercoinLocationsUrl(productId: string, baseUrl = process.env.APP_PUBLIC_BASE_URL) {
  const origin = (baseUrl || 'http://127.0.0.1:3000').replace(/\/$/, '');
  return `${origin}/manual-supercoins/${encodeURIComponent(productId)}/stock`;
}

function scanLeaseBind() {
  const lease = currentManualSupercoinScanLease();
  return {
    token: lease?.claimToken ?? null,
    workerId: lease?.workerId ?? null,
  };
}

function assertScanLeaseWrite(productId: string, rowCount: number | null | undefined) {
  const lease = currentManualSupercoinScanLease();
  if (lease?.claimToken && !rowCount) {
    throw new ManualSupercoinScanLeaseLostError(productId);
  }
}

export async function upsertManualSupercoinWatch(check: ManualSupercoinCheck, active = true) {
  const lease = scanLeaseBind();
  const guard = lease.token
    ? `WHERE ${manualSupercoinScanLeaseGuardSql('$18', '$19')}`
    : '';
  const result = await db.query(
    `INSERT INTO flipkart_manual_supercoin_watches(
      product_id, label, source_short_url, product_url, listing_id, title, brand, image_url,
      price, coin_amount, supercoin_percentage, banner_text, has_banner, eligible, session, seller,
      last_error, last_checked_at, active, probe_worker
    ) VALUES (
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,NULL,now(),$17,
      COALESCE(
        (
          SELECT probe_worker
          FROM flipkart_manual_supercoin_watches
          WHERE probe_worker IN ('worker-16', 'worker-17', 'worker-18', 'worker-19')
          GROUP BY probe_worker
          ORDER BY COUNT(*) ASC, probe_worker ASC
          LIMIT 1
        ),
        'worker-16'
      )
    )
    ON CONFLICT (product_id) DO UPDATE SET
      label = CASE
        WHEN EXCLUDED.label ~* '^(?:[AXI]|Item)[[:space:]]+Store[[:space:]]+Online'
          OR EXCLUDED.label ~* 'Store Online[[:space:]]*-[[:space:]]*Buy'
        THEN flipkart_manual_supercoin_watches.label
        ELSE EXCLUDED.label
      END,
      source_short_url = COALESCE(EXCLUDED.source_short_url, flipkart_manual_supercoin_watches.source_short_url),
      product_url = CASE
        WHEN EXCLUDED.product_url ~* '/(x/p/x|a/p/i|flipkart/p/item)(\\?|$)'
        THEN COALESCE(NULLIF(flipkart_manual_supercoin_watches.product_url, ''), EXCLUDED.product_url)
        ELSE EXCLUDED.product_url
      END,
      listing_id = EXCLUDED.listing_id,
      title = CASE
        WHEN EXCLUDED.title IS NULL THEN flipkart_manual_supercoin_watches.title
        WHEN EXCLUDED.title ~* '^(?:[AXI]|Item)[[:space:]]+Store[[:space:]]+Online'
          OR EXCLUDED.title ~* 'Store Online[[:space:]]*-[[:space:]]*Buy'
        THEN COALESCE(flipkart_manual_supercoin_watches.title, EXCLUDED.title)
        ELSE EXCLUDED.title
      END,
      brand = COALESCE(EXCLUDED.brand, flipkart_manual_supercoin_watches.brand),
      image_url = COALESCE(EXCLUDED.image_url, flipkart_manual_supercoin_watches.image_url),
      price = EXCLUDED.price,
      coin_amount = EXCLUDED.coin_amount,
      supercoin_percentage = EXCLUDED.supercoin_percentage,
      banner_text = EXCLUDED.banner_text,
      has_banner = EXCLUDED.has_banner,
      eligible = EXCLUDED.eligible,
      session = EXCLUDED.session,
      seller = CASE
        WHEN EXCLUDED.has_banner AND EXCLUDED.seller IS NOT NULL THEN EXCLUDED.seller
        ELSE flipkart_manual_supercoin_watches.seller
      END,
      last_error = NULL,
      last_checked_at = now(),
      active = EXCLUDED.active,
      updated_at = now()
    ${guard}`,
    [
      check.productId,
      check.label,
      check.sourceShortUrl ?? null,
      check.productUrl,
      check.listingId,
      check.title,
      check.brand,
      check.imageUrl,
      check.price,
      check.coinAmount,
      check.supercoinPercentage,
      check.bannerText,
      check.hasBanner,
      check.eligible,
      check.session,
      check.seller,
      active,
      ...(lease.token ? [lease.token, lease.workerId] : []),
    ],
  );
  assertScanLeaseWrite(check.productId, result.rowCount);
}

export async function markManualSupercoinWatchError(productId: string, error: string) {
  const lease = scanLeaseBind();
  if (!lease.token) {
    await db.query(
      `UPDATE flipkart_manual_supercoin_watches
       SET last_error = $2, last_checked_at = now(), updated_at = now()
       WHERE product_id = $1`,
      [productId, error.slice(0, 1000)],
    );
    return;
  }
  const result = await db.query(
    `UPDATE flipkart_manual_supercoin_watches
     SET last_error = $2, last_checked_at = now(), updated_at = now()
     WHERE product_id = $1
       AND ${manualSupercoinScanLeaseGuardSql('$3', '$4')}`,
    [productId, error.slice(0, 1000), lease.token, lease.workerId],
  );
  assertScanLeaseWrite(productId, result.rowCount);
}

/** Advance reminder cadence after Telegram accepted the alert (or with the stock write). */
export async function markManualSupercoinStockNotified(productId: string) {
  await db.query(
    `UPDATE flipkart_manual_supercoin_watches
     SET last_stock_notified_at = now(), updated_at = now()
     WHERE product_id = $1`,
    [productId],
  );
}

/**
 * Put back a prior notify stamp after a failed OOS Telegram edit (keeps blink timing).
 * Prefer this over {@link markManualSupercoinStockNotified} which would reset to now().
 */
export async function restoreManualSupercoinStockNotifiedAt(
  productId: string,
  notifiedAt: string | Date,
) {
  const at = notifiedAt instanceof Date ? notifiedAt.toISOString() : String(notifiedAt || '').trim();
  if (!at || !Number.isFinite(Date.parse(at))) {
    await markManualSupercoinStockNotified(productId);
    return;
  }
  await db.query(
    `UPDATE flipkart_manual_supercoin_watches
     SET last_stock_notified_at = $2::timestamptz, updated_at = now()
     WHERE product_id = $1`,
    [productId, at],
  );
}

/**
 * Atomic Telegram notify claim — only one probe pass can win.
 * Prevents duplicate channel posts when last_stock_notified_at was cleared or
 * several passes still see a stale in-memory null.
 *
 * Clears `last_telegram_message_id` until the new TG message id is written so
 * OOS-edit cannot race on the previous alert id (Titan #2651 / #2615 class).
 * Returns the prior message id for previousMessageId / TG-fail restore.
 *
 * allowRestock: previously_in_stock flipped false (thin/no-banner OOS does not
 * clear last_stock_notified_at) then buyable again — must claim even with a
 * recent last stamp. 5s debounce stops same-wave double posts.
 */
export async function claimManualSupercoinStockNotify(input: {
  productId: string;
  /** Reminder / price-change window; null last always claims. */
  intervalMs?: number;
  /** True when wasInStock=false and now in stock (restock / first after OOS). */
  allowRestock?: boolean;
}): Promise<{ lastTelegramMessageId: number | null } | null> {
  const intervalMs = Math.max(0, Math.trunc(input.intervalMs ?? 0));
  const allowRestock = input.allowRestock === true;
  const result = await db.query<{ lastTelegramMessageId: number | null }>(
    `WITH claimed AS (
       SELECT product_id, last_telegram_message_id
       FROM flipkart_manual_supercoin_watches
       WHERE product_id = $1
         AND (
           last_stock_notified_at IS NULL
           OR (
             $2::bigint > 0
             AND last_stock_notified_at <= (now() - ($2::text || ' milliseconds')::interval)
           )
           OR (
             $3::boolean IS TRUE
             AND last_stock_notified_at <= (now() - interval '5 seconds')
           )
         )
       FOR UPDATE
     ),
     updated AS (
       UPDATE flipkart_manual_supercoin_watches AS w
       SET last_stock_notified_at = now(),
           last_telegram_message_id = NULL,
           updated_at = now()
       FROM claimed c
       WHERE w.product_id = c.product_id
       RETURNING c.last_telegram_message_id AS "lastTelegramMessageId"
     )
     SELECT * FROM updated`,
    [input.productId, intervalMs, allowRestock],
  );
  return result.rows[0] ?? null;
}

/** Roll back notify timestamp when Telegram send fails after an optimistic mark. */
export async function clearManualSupercoinStockNotified(
  productId: string,
  opts?: { restoreTelegramMessageId?: number | null },
) {
  if (opts && Object.prototype.hasOwnProperty.call(opts, 'restoreTelegramMessageId')) {
    await db.query(
      `UPDATE flipkart_manual_supercoin_watches
       SET last_stock_notified_at = NULL,
           last_telegram_message_id = $2,
           updated_at = now()
       WHERE product_id = $1`,
      [productId, opts.restoreTelegramMessageId ?? null],
    );
    return;
  }
  await db.query(
    `UPDATE flipkart_manual_supercoin_watches
     SET last_stock_notified_at = NULL, updated_at = now()
     WHERE product_id = $1`,
    [productId],
  );
}

/**
 * Atomic OOS-edit claim. Hot-band edits come from cart; Rest uses this for its own SKUs.
 * Clears `last_stock_notified_at` only if still set — one winner edits TG;
 * losers see null and skip (no double caption edit).
 *
 * Requires a non-null `last_telegram_message_id` so in-flight stock notifies
 * (stamp set, message id cleared until post lands) cannot OOS-edit a stale id.
 */
export async function claimManualSupercoinOosEdit(productId: string): Promise<{
  lastTelegramMessageId: number | null;
  lastStockNotifiedAt: string;
} | null> {
  const result = await db.query<{
    lastTelegramMessageId: number | null;
    lastStockNotifiedAt: Date | string;
  }>(
    `WITH claimed AS (
       SELECT product_id, last_telegram_message_id, last_stock_notified_at
       FROM flipkart_manual_supercoin_watches
       WHERE product_id = $1
         AND last_stock_notified_at IS NOT NULL
         AND last_telegram_message_id IS NOT NULL
       FOR UPDATE
     ),
     updated AS (
       UPDATE flipkart_manual_supercoin_watches AS w
       SET last_stock_notified_at = NULL, updated_at = now()
       FROM claimed c
       WHERE w.product_id = c.product_id
       RETURNING c.last_telegram_message_id AS "lastTelegramMessageId",
                 c.last_stock_notified_at AS "lastStockNotifiedAt"
     )
     SELECT * FROM updated`,
    [productId],
  );
  const row = result.rows[0];
  if (!row?.lastStockNotifiedAt) return null;
  const at = row.lastStockNotifiedAt instanceof Date
    ? row.lastStockNotifiedAt.toISOString()
    : String(row.lastStockNotifiedAt);
  return {
    lastTelegramMessageId: row.lastTelegramMessageId,
    lastStockNotifiedAt: at,
  };
}

export async function updateManualSupercoinStock(input: {
  productId: string;
  inStock: boolean;
  deliverableCount: number;
  checked: number;
  seller?: string | null;
  pins?: Array<{
    pincode: string;
    place: string;
    seller: string | null;
    price: number | null;
    delivery: string | null;
  }>;
  /** When set with pins, marks whether the pin list is a partial early-exit sample. */
  pinsPartial?: boolean;
  previouslyInStock?: boolean;
  markNotified?: boolean;
  /**
   * Clear last_stock_notified_at only on confident not-buyable (Notify Me).
   * Missing banner / thin PDP must NOT reset cadence — that restock-spammed
   * duplicate channel posts whose leftover buttons look dead.
   */
  clearNotified?: boolean;
  error?: string | null;
  /**
   * When set (validated LST{pid}…), refresh listing_id so the next probe seed
   * hits the buy-box that just showed high-SC + Buy Now. Omit to leave unchanged.
   */
  listingId?: string | null;
  /**
   * Live PDP parse from availability probe — keep catalogue `eligible` / banner
   * columns in sync so Telegram View locations is not stuck on a stale false.
   * Null fields mean "leave DB column unchanged" (thin page/fetch must not wipe).
   */
  offerSync?: {
    hasBanner?: boolean | null;
    eligible?: boolean | null;
    price?: number | null;
    coinAmount?: number | null;
    supercoinPercentage?: number | null;
    /** When true, write `bannerText` (including null clear). */
    writeBannerText?: boolean;
    bannerText?: string | null;
    session?: string | null;
  } | null;
}) {
  const lease = scanLeaseBind();
  const sync = input.offerSync ?? null;
  const guard = lease.token
    ? `AND ${manualSupercoinScanLeaseGuardSql('$21', '$22')}`
    : '';
  // Restock / first in-stock without a fresh pin list: clear stock_pins so View
  // locations treats it as a miss (Fetching) instead of serving a stale [].
  const params: unknown[] = [
    input.productId,
    input.inStock,
    input.deliverableCount,
    input.checked,
    input.error?.slice(0, 1000) ?? null,
    input.seller ?? null,
    input.pins ? JSON.stringify(input.pins) : null,
    input.previouslyInStock ?? null,
    Boolean(input.markNotified),
    input.pinsPartial ?? null,
    // Probe passes clearNotified explicitly; scan/post keep legacy "any OOS clears".
    Boolean(input.clearNotified ?? !input.inStock),
    input.listingId?.trim() || null,
    sync && sync.hasBanner != null ? Boolean(sync.hasBanner) : null,
    sync && sync.eligible != null ? Boolean(sync.eligible) : null,
    sync && sync.price != null && Number.isFinite(Number(sync.price)) ? Number(sync.price) : null,
    sync && sync.coinAmount != null && Number.isFinite(Number(sync.coinAmount)) ? Number(sync.coinAmount) : null,
    sync && sync.supercoinPercentage != null && Number.isFinite(Number(sync.supercoinPercentage))
      ? Number(sync.supercoinPercentage)
      : null,
    Boolean(sync?.writeBannerText), // $18: only overwrite banner_text when confident
    sync?.writeBannerText ? (sync.bannerText ?? null) : null, // $19
    sync?.session ?? null, // $20 — session CASE still requires $18; use writeSession below
  ];
  if (lease.token) params.push(lease.token, lease.workerId);
  const result = await db.query(
    `UPDATE flipkart_manual_supercoin_watches
     SET in_stock = $2,
         stock_deliverable_count = $3,
         stock_checked = $4,
         stock_checked_at = now(),
         stock_error = $5,
         seller = COALESCE($6, seller),
         stock_pins = CASE
           WHEN $7::jsonb IS NOT NULL THEN $7::jsonb
           WHEN $2 IS TRUE AND COALESCE(previously_in_stock, false) IS FALSE THEN NULL
           ELSE stock_pins
         END,
         stock_pins_partial = CASE
           WHEN $7::jsonb IS NOT NULL THEN COALESCE($10, false)
           WHEN $2 IS TRUE AND COALESCE(previously_in_stock, false) IS FALSE THEN false
           ELSE stock_pins_partial
         END,
         -- Snapshot last good pins only when writing a new non-empty, non-partial
         -- list. Same JSON as current last_* must not bump As-of.
         last_stock_available_pins = CASE
           WHEN $7::jsonb IS NOT NULL
             AND jsonb_typeof($7::jsonb) = 'array'
             AND jsonb_array_length($7::jsonb) > 0
             AND COALESCE($10, false) IS FALSE
             AND $7::jsonb IS DISTINCT FROM last_stock_available_pins
           THEN $7::jsonb
           ELSE last_stock_available_pins
         END,
         last_stock_available_pins_at = CASE
           WHEN $7::jsonb IS NOT NULL
             AND jsonb_typeof($7::jsonb) = 'array'
             AND jsonb_array_length($7::jsonb) > 0
             AND COALESCE($10, false) IS FALSE
             AND $7::jsonb IS DISTINCT FROM last_stock_available_pins
           THEN now()
           ELSE last_stock_available_pins_at
         END,
         last_stock_available_pins_seller = CASE
           WHEN $7::jsonb IS NOT NULL
             AND jsonb_typeof($7::jsonb) = 'array'
             AND jsonb_array_length($7::jsonb) > 0
             AND COALESCE($10, false) IS FALSE
             AND $7::jsonb IS DISTINCT FROM last_stock_available_pins
           THEN COALESCE($6, seller)
           ELSE last_stock_available_pins_seller
         END,
         previously_in_stock = COALESCE($8, previously_in_stock),
         -- Confident Notify Me OOS clears cadence. markNotified sets now. Else keep.
         last_stock_notified_at = CASE
           WHEN $11 THEN NULL
           WHEN $9 THEN now()
           ELSE last_stock_notified_at
         END,
         listing_id = CASE
           WHEN $12::text IS NOT NULL AND btrim($12) <> '' THEN btrim($12)
           ELSE listing_id
         END,
         has_banner = CASE WHEN $13::boolean IS NOT NULL THEN $13 ELSE has_banner END,
         eligible = CASE WHEN $14::boolean IS NOT NULL THEN $14 ELSE eligible END,
         price = CASE WHEN $15::double precision IS NOT NULL THEN $15 ELSE price END,
         coin_amount = CASE WHEN $16::double precision IS NOT NULL THEN $16 ELSE coin_amount END,
         supercoin_percentage = CASE WHEN $17::double precision IS NOT NULL THEN $17 ELSE supercoin_percentage END,
         banner_text = CASE WHEN $18::boolean THEN $19 ELSE banner_text END,
         session = CASE WHEN $20::text IS NOT NULL THEN $20 ELSE session END,
         updated_at = now()
     WHERE product_id = $1
       ${guard}`,
    params,
  );
  assertScanLeaseWrite(input.productId, result.rowCount);
}

/**
 * View locations only — write the pin list (and partial flag). Does not touch
 * in_stock / previously_in_stock / seller / stock_checked / notify timestamps.
 */
export async function updateManualSupercoinStockPinsOnly(input: {
  productId: string;
  pins: Array<{
    pincode: string;
    place: string;
    seller: string | null;
    price: number | null;
    delivery: string | null;
  }>;
  pinsPartial?: boolean;
  /** Seller for last-pins snapshot (non-empty writes only). */
  seller?: string | null;
}) {
  const lease = scanLeaseBind();
  // $1 productId, $2 pins, $3 partial, $4 snapshot, $5 seller, [$6 token, $7 worker]
  const guard = lease.token
    ? `AND ${manualSupercoinScanLeaseGuardSql('$6', '$7')}`
    : '';
  const snapshotLast = input.pins.length > 0 && !(input.pinsPartial ?? false);
  const result = await db.query(
    `UPDATE flipkart_manual_supercoin_watches
     SET stock_pins = $2::jsonb,
         stock_pins_partial = COALESCE($3, false),
         last_stock_available_pins = CASE
           WHEN $4::boolean AND $2::jsonb IS DISTINCT FROM last_stock_available_pins
           THEN $2::jsonb
           ELSE last_stock_available_pins
         END,
         last_stock_available_pins_at = CASE
           WHEN $4::boolean AND $2::jsonb IS DISTINCT FROM last_stock_available_pins
           THEN now()
           ELSE last_stock_available_pins_at
         END,
         last_stock_available_pins_seller = CASE
           WHEN $4::boolean AND $2::jsonb IS DISTINCT FROM last_stock_available_pins
           THEN COALESCE($5, seller)
           ELSE last_stock_available_pins_seller
         END,
         updated_at = now()
     WHERE product_id = $1
       ${guard}`,
    [
      input.productId,
      JSON.stringify(input.pins),
      input.pinsPartial ?? false,
      snapshotLast,
      input.seller ?? null,
      ...(lease.token ? [lease.token, lease.workerId] : []),
    ],
  );
  assertScanLeaseWrite(input.productId, result.rowCount);
}

/** True when Telegram "Last pins" has a snapshot to show. */
export async function hasManualSupercoinLastStockPins(productId: string) {
  const result = await db.query<{ ok: boolean }>(
    `SELECT (
        last_stock_available_pins IS NOT NULL
        AND jsonb_typeof(last_stock_available_pins) = 'array'
        AND jsonb_array_length(last_stock_available_pins) > 0
      ) AS ok
     FROM flipkart_manual_supercoin_watches
     WHERE product_id = $1
     LIMIT 1`,
    [productId],
  );
  return Boolean(result.rows[0]?.ok);
}

/** Env for scan-only early exit after N seller-matched pins. 0 = disabled. */
export function manualSupercoinStockStopAfterMatched() {
  const raw = Number(process.env.MANUAL_SUPERCOIN_STOCK_STOP_AFTER_MATCHED ?? '2');
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(64, Math.floor(raw));
}

/** View locations should run a full pin pass when the last scan sample was partial. */
export function manualSupercoinPinsNeedFullRefresh(watch: {
  stockPinsPartial?: boolean | null;
}) {
  return Boolean(watch.stockPinsPartial);
}

/**
 * First View locations / HTML click on a partial sample → full refresh.
 * Prev/Next on an existing Locations DM must not re-run stock (mode is also `page`).
 */
export function manualSupercoinShouldQueueFullPinPass(input: {
  stockPinsPartial?: boolean | null;
  isPagerNavigation: boolean;
}) {
  return manualSupercoinPinsNeedFullRefresh(input) && !input.isPagerNavigation;
}

export async function deactivateManualSupercoinWatch(productId: string) {
  await db.query(
    `UPDATE flipkart_manual_supercoin_watches
     SET active = false, updated_at = now()
     WHERE product_id = $1`,
    [productId],
  );
}

export async function listAvailabilityProbeCatalog() {
  const result = await db.query<{
    productId: string;
    imageUrl: string | null;
    scanNotify: boolean;
    notifyDebounce: boolean;
    title: string | null;
    seller: string | null;
    listingId: string | null;
    productUrl: string | null;
    extrapeUrl: string | null;
    earnlyUrl: string | null;
  }>(
    `SELECT product_id AS "productId",
            image_url AS "imageUrl",
            COALESCE(scan_notify, true) AS "scanNotify",
            COALESCE(notify_debounce, false) AS "notifyDebounce",
            title,
            seller,
            listing_id AS "listingId",
            product_url AS "productUrl",
            CASE WHEN affiliate_status = 'ready' THEN affiliate_url ELSE NULL END AS "extrapeUrl",
            CASE WHEN earnly_affiliate_status = 'ready' THEN earnly_affiliate_url ELSE NULL END AS "earnlyUrl"
     FROM flipkart_manual_supercoin_watches
     WHERE active = true`,
  );
  return result.rows;
}

export async function setManualSupercoinScanNotify(productId: string, scanNotify: boolean) {
  const result = await db.query<ManualSupercoinWatch>(
    `UPDATE flipkart_manual_supercoin_watches
     SET scan_notify = $2, updated_at = now()
     WHERE product_id = $1
     RETURNING ${columns}`,
    [productId, scanNotify],
  );
  return result.rows[0] ?? null;
}

export async function setManualSupercoinNotifyDebounce(productId: string, notifyDebounce: boolean) {
  const result = await db.query<ManualSupercoinWatch>(
    `UPDATE flipkart_manual_supercoin_watches
     SET notify_debounce = $2, updated_at = now()
     WHERE product_id = $1
     RETURNING ${columns}`,
    [productId, notifyDebounce],
  );
  return result.rows[0] ?? null;
}

export async function resetManualSupercoinNotifyState() {
  const result = await db.query(
    `UPDATE flipkart_manual_supercoin_watches
     SET previously_in_stock = false,
         last_stock_notified_at = NULL,
         updated_at = now()
     WHERE active`,
  );
  return result.rowCount ?? 0;
}

export const MANUAL_SUPERCOIN_SCAN_BREAK_MS = 3_000;

export async function startManualSupercoinScanRun(productsTotal = 0) {
  const result = await db.query<{ id: string }>(
    `INSERT INTO flipkart_manual_supercoin_scan_runs(status, products_total, progress_label)
     VALUES('running', $1, $2)
     RETURNING id`,
    [productsTotal, productsTotal > 0 ? `0 / ${productsTotal}` : 'Starting…'],
  );
  return result.rows[0].id;
}

export async function updateManualSupercoinScanProgress(input: {
  id: string;
  checked: number;
  total: number;
  withBanner: number;
  eligible: number;
  failed: number;
  label?: string | null;
}) {
  const progressLabel = input.label
    ? `${input.checked} / ${input.total} · ${input.label}`
    : `${input.checked} / ${input.total}`;
  await db.query(
    `UPDATE flipkart_manual_supercoin_scan_runs
     SET products_checked = $2,
         products_total = $3,
         products_with_banner = $4,
         products_eligible = $5,
         products_failed = $6,
         progress_label = $7
     WHERE id = $1`,
    [
      input.id,
      input.checked,
      input.total,
      input.withBanner,
      input.eligible,
      input.failed,
      progressLabel.slice(0, 300),
    ],
  );
}

export async function finishManualSupercoinScanRun(input: {
  id: string;
  status: 'success' | 'failed';
  checked: number;
  withBanner: number;
  eligible: number;
  failed: number;
  total?: number;
  error?: string;
}) {
  await db.query(
    `UPDATE flipkart_manual_supercoin_scan_runs
     SET completed_at = now(),
         status = $2,
         products_checked = $3,
         products_with_banner = $4,
         products_eligible = $5,
         products_failed = $6,
         products_total = COALESCE($7, products_total),
         progress_label = CASE WHEN $2 = 'success' THEN 'Complete' ELSE 'Failed' END,
         error_message = $8
     WHERE id = $1`,
    [
      input.id,
      input.status,
      input.checked,
      input.withBanner,
      input.eligible,
      input.failed,
      input.total ?? null,
      input.error?.slice(0, 2000) ?? null,
    ],
  );
}

export type ManualSupercoinScanRun = {
  id: string;
  startedAt: string;
  completedAt: string | null;
  status: string;
  productsChecked: number;
  productsTotal: number;
  productsWithBanner: number;
  productsEligible: number;
  productsFailed: number;
  progressLabel: string | null;
  errorMessage: string | null;
};

export function manualSupercoinNextRunAt(latest: ManualSupercoinScanRun | null) {
  if (!latest || latest.status !== 'success' || !latest.completedAt) return null;
  return new Date(new Date(latest.completedAt).getTime() + MANUAL_SUPERCOIN_SCAN_BREAK_MS).toISOString();
}

export function isManualSupercoinScanCoolingDown(latest: ManualSupercoinScanRun | null, now = Date.now()) {
  const nextRunAt = manualSupercoinNextRunAt(latest);
  return Boolean(nextRunAt && now < Date.parse(nextRunAt));
}

export async function latestManualSupercoinScanRun() {
  const result = await db.query<ManualSupercoinScanRun>(
    `SELECT id,
            started_at AS "startedAt",
            completed_at AS "completedAt",
            status,
            products_checked AS "productsChecked",
            products_total AS "productsTotal",
            products_with_banner AS "productsWithBanner",
            products_eligible AS "productsEligible",
            products_failed AS "productsFailed",
            progress_label AS "progressLabel",
            error_message AS "errorMessage"
     FROM flipkart_manual_supercoin_scan_runs
     ORDER BY started_at DESC
     LIMIT 1`,
  );
  return result.rows[0] ?? null;
}

export async function failStaleManualSupercoinScanRuns(maxAgeMinutes = 45) {
  await db.query(
    `UPDATE flipkart_manual_supercoin_scan_runs
     SET status = 'failed',
         completed_at = now(),
         error_message = COALESCE(error_message, 'Scan timed out or the worker exited early.')
     WHERE status = 'running'
       AND started_at < now() - make_interval(mins => $1::int)`,
    [maxAgeMinutes],
  );
}

export async function failRunningManualSupercoinScanRuns(message = 'Scan stopped.') {
  await db.query(
    `UPDATE flipkart_manual_supercoin_scan_runs
     SET status = 'failed',
         completed_at = now(),
         error_message = $1
     WHERE status = 'running'`,
    [message.slice(0, 2000)],
  );
}

export async function hasRunningManualSupercoinScan() {
  await failStaleManualSupercoinScanRuns();
  const latest = await latestManualSupercoinScanRun();
  return latest?.status === 'running';
}
