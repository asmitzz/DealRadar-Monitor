import type { BlinkDealProduct } from './blinkdeal';
import { convertWithExtraPe } from './extrape-provider';

const MAX_DEALS = 5;
/** Prefer Kalyan/Malabar when ₹/g is within this band of the cheaper rival. */
const NEAR_TIE_RUPEES_PER_GRAM = 40;

function looksLikeExtraPeAffiliate(url: string, productUrl: string): boolean {
  if (url === productUrl) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.includes('extrape')
      || host.includes('bit.ly')
      || host.includes('fkrt.co')
      || host === 'myntr.in'
      || host.endsWith('.myntr.in');
  } catch {
    return false;
  }
}

export type BlinkDealNotificationDeal = {
  product: BlinkDealProduct;
  link: string;
  affiliateConverted: boolean;
  affiliateError: string | null;
};

export type PreparedBlinkDealNotification = {
  message: string;
  liveMessage: string;
  deals: BlinkDealNotificationDeal[];
  spotRatePerGram: number | null;
  skuCount: number;
};

function is24K(product: BlinkDealProduct): boolean {
  return product.purityFineness != null && product.purityFineness >= 0.99;
}

function brandKey(brand: string | null | undefined): string {
  return (brand ?? '').trim().toLowerCase();
}

function isPreferredBrand(brand: string | null | undefined): boolean {
  const key = brandKey(brand);
  return key.includes('kalyan') || key.includes('malabar');
}

export function directMyntraProductUrl(productId: number): string {
  return `https://www.myntra.com/${productId}`;
}

function compactRupees(value: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(value).replace(/^₹/, 'Rs ');
}

function truncateName(name: string, max = 64): string {
  const cleaned = name.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, max - 3).trimEnd()}...`;
}

function stockLabel(product: BlinkDealProduct): string {
  if (product.available === false) return 'out of stock';
  if (typeof product.inventoryCount === 'number' && product.inventoryCount >= 0) {
    return `${product.inventoryCount} left`;
  }
  if (product.available === true) return 'in stock';
  return 'stock unknown';
}

export function formatLiveDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  if (minutes > 0) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  return `${seconds}s`;
}

function medianCouponPercent(code: string, products: BlinkDealProduct[]): number | null {
  const percentages = products
    .filter((product) => product.couponCode === code && product.couponPercent !== null)
    .map((product) => product.couponPercent as number)
    .sort((left, right) => left - right);
  if (!percentages.length) return null;
  return Math.round(percentages[Math.floor(percentages.length / 2)]);
}

function productDisplayName(product: BlinkDealProduct): string {
  const brand = product.brand?.trim();
  if (brand && product.productName.toLowerCase().includes(brand.toLowerCase())) {
    return product.productName;
  }
  return [brand, product.productName].filter(Boolean).join(' ');
}

function isExcludedTopWeight(weightGrams: number | null | undefined): boolean {
  // 20g bars rarely deliver on Blinkdeal — skip so the next picks fill Top 5 / Telegram.
  return weightGrams != null && Math.round(Number(weightGrams)) === 20;
}

/** In-stock 24K SKUs, cheapest ₹/fine g first; Kalyan/Malabar win near ties. */
export function rankBlinkDealGoldProducts(
  products: BlinkDealProduct[],
  limit = MAX_DEALS,
): BlinkDealProduct[] {
  const eligible = products.filter((product) =>
    product.available !== false &&
    is24K(product) &&
    product.weightGrams != null &&
    product.weightGrams > 0 &&
    !isExcludedTopWeight(product.weightGrams) &&
    product.effectivePricePerFineGram != null &&
    product.effectivePricePerFineGram > 0,
  );

  if (!eligible.length || limit <= 0) return [];

  const sorted = [...eligible].sort((left, right) => {
    const leftRate = left.effectivePricePerFineGram as number;
    const rightRate = right.effectivePricePerFineGram as number;
    const rateDelta = leftRate - rightRate;
    if (Math.abs(rateDelta) > NEAR_TIE_RUPEES_PER_GRAM) return rateDelta;

    const leftPreferred = isPreferredBrand(left.brand) ? 0 : 1;
    const rightPreferred = isPreferredBrand(right.brand) ? 0 : 1;
    if (leftPreferred !== rightPreferred) return leftPreferred - rightPreferred;
    return rateDelta;
  });

  return sorted.slice(0, limit);
}

export type GoodreturnsGoldRate = {
  ratePerGram: number | null;
  sourceOk: boolean;
  error: string | null;
};

/** Live 24K ₹/g from goodreturns.in (Pune/Mumbai/India pages). */
export async function fetchGoodreturns24kRate(
  fetcher: typeof fetch = fetch,
): Promise<GoodreturnsGoldRate> {
  const urls = [
    'https://www.goodreturns.in/gold-rates/pune.html',
    'https://www.goodreturns.in/gold-rates/mumbai.html',
    'https://www.goodreturns.in/gold-rates/',
  ];
  const patterns = [
    /gr-wealth-ticker-label">\s*24k Gold\s*<\/span>\s*<span class="gr-wealth-ticker-value">\s*₹\s*([\d,]+)/i,
    /24\s*[Kk](?:arat|t)?[^₹]{0,80}₹\s*([\d,]{4,})/,
    /24\s*Carat[^0-9]{0,40}([\d,]{4,})/,
  ];

  let lastError: string | null = null;
  for (const url of urls) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8_000);
      try {
        const response = await fetcher(url, {
          signal: controller.signal,
          cache: 'no-store',
          headers: {
            accept: 'text/html,application/xhtml+xml',
            'user-agent': 'DealRadar/0.1 (+gold rate; public page)',
          },
        });
        const html = await response.text();
        if (!response.ok) {
          lastError = `HTTP ${response.status}`;
          continue;
        }
        for (const pattern of patterns) {
          const match = html.match(pattern);
          if (!match) continue;
          const rate = Number(match[1].replace(/,/g, ''));
          if (rate >= 8_000 && rate <= 30_000) {
            return { ratePerGram: Math.round(rate), sourceOk: true, error: null };
          }
        }
        lastError = '24K rate not found in page';
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }

  return {
    ratePerGram: null,
    sourceOk: false,
    error: lastError ?? 'goodreturns.in could not be read',
  };
}

export function buildBlinkDealRateLine(rate: GoodreturnsGoldRate): string {
  if (rate.ratePerGram != null) {
    return `🟢 24K gold rate today: ${compactRupees(rate.ratePerGram)}/g (goodreturns.in)`;
  }
  return '🟢 24K gold rate today: not available right now (goodreturns.in could not be read)';
}

export function buildBlinkDealExpiredMessage(
  codes: string[],
  liveDurationMs: number | null,
): string {
  const label = codes.length ? codes.join(', ') : 'Gold coupon';
  if (liveDurationMs == null || liveDurationMs < 0) {
    return `🔴 ${label} has ended now.`;
  }
  return `🔴 ${label} has ended now.\nIt was live for about ${formatLiveDuration(liveDurationMs)}.`;
}

/** Channel copy when Blinkdeal leaves active. */
export function buildBlinkDealEndedTelegramMessage(liveDurationMs: number | null): string {
  if (liveDurationMs == null || liveDurationMs < 0) {
    return 'Blinkdeal ended';
  }
  const mins = Math.max(1, Math.round(liveDurationMs / 60_000));
  return `Blinkdeal ended in ${mins} min${mins === 1 ? '' : 's'}`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function buildBlinkDealNotificationMessage(
  codes: string[],
  products: BlinkDealProduct[],
  deals: BlinkDealNotificationDeal[],
  options: {
    spotRate?: GoodreturnsGoldRate;
    skuCount?: number;
  } = {},
): string {
  const spot = options.spotRate ?? { ratePerGram: null, sourceOk: false, error: 'unavailable' };
  const skuCount = options.skuCount ?? products.filter((product) =>
    product.available !== false && is24K(product),
  ).length;

  const code = codes[0] ?? 'Gold coupon';
  const percent = medianCouponPercent(code, products);
  const codeLabel = percent != null ? `${code} (${percent}% off)` : code;

  const lines = [
    buildBlinkDealRateLine(spot),
    '',
    `${codeLabel}: ${skuCount} SKUs carry it. Best in-stock 24K picks, cheapest per gram first (Kalyan and Malabar win near ties):`,
    '',
  ];

  if (!deals.length) {
    lines.push('No in-stock 24K product with complete weight and price data was found.');
    return lines.join('\n');
  }

  deals.forEach(({ product, link }, index) => {
    const weight = product.weightGrams as number;
    const perGram = Math.round(product.effectivePricePerFineGram as number);
    lines.push(
      `${index + 1}. ${truncateName(productDisplayName(product))}`,
      `${compactRupees(product.couponPrice)} for ${weight} g = ${compactRupees(perGram)}/g, ${stockLabel(product)}`,
      link,
    );
  });

  return lines.join('\n');
}

/** Telegram HTML: live banner + top 5 cheapest by ₹/g. */
export function buildBlinkDealTelegramLiveMessage(
  codes: string[],
  products: BlinkDealProduct[],
  deals: BlinkDealNotificationDeal[],
  options: {
    spotRate?: GoodreturnsGoldRate;
    skuCount?: number;
  } = {},
): string {
  const spot = options.spotRate ?? { ratePerGram: null, sourceOk: false, error: 'unavailable' };
  const code = codes[0] ?? 'BLINKDEAL';
  const percent = medianCouponPercent(code, products);
  const codeLabel = percent != null ? `${code} (${percent}% off)` : code;

  const lines = [
    '<b>Blinkdeal is live with the top 5 cheapest (by ₹/g)</b>',
    escapeHtml(buildBlinkDealRateLine(spot)),
    escapeHtml(codeLabel),
    '',
  ];

  if (!deals.length) {
    lines.push('No in-stock 24K picks with complete weight/price yet — open Myntra gold coin.');
    lines.push('https://www.myntra.com/gold-coin');
    return lines.join('\n');
  }

  deals.forEach(({ product, link }, index) => {
    const weight = product.weightGrams as number;
    const perGram = Math.round(product.effectivePricePerFineGram as number);
    lines.push(
      `<b>${index + 1}.</b> ${escapeHtml(truncateName(productDisplayName(product)))}`,
      escapeHtml(`${compactRupees(product.couponPrice)} for ${weight} g = ${compactRupees(perGram)}/g · ${stockLabel(product)}`),
      link,
    );
  });

  return lines.join('\n');
}

export async function prepareBlinkDealTelegramLiveMessage(
  codes: string[],
  products: BlinkDealProduct[],
  options: {
    spotRatePerGram?: number | null;
    fetchSpotRate?: () => Promise<GoodreturnsGoldRate>;
    convertAffiliate?: (productUrl: string) => Promise<string>;
  } = {},
): Promise<string> {
  const prepared = await prepareBlinkDealNotification(codes, products, options);
  const spot = {
    ratePerGram: prepared.spotRatePerGram,
    sourceOk: prepared.spotRatePerGram != null,
    error: prepared.spotRatePerGram == null ? 'unavailable' : null,
  };
  return buildBlinkDealTelegramLiveMessage(codes, products, prepared.deals, {
    spotRate: spot,
    skuCount: prepared.skuCount,
  });
}

/** @deprecated kept so older call sites still compile; prefer the combined message. */
export function buildBlinkDealLiveMessage(
  codes: string[],
  products: BlinkDealProduct[],
): string {
  const code = codes[0] ?? 'Gold coupon';
  const percent = medianCouponPercent(code, products);
  const codeLabel = percent != null ? `${code} (${percent}% off)` : code;
  return `🟢 ${codeLabel} is LIVE\nChecking SKUs and prices now...`;
}

export async function prepareBlinkDealNotification(
  codes: string[],
  products: BlinkDealProduct[],
  options: {
    spotRatePerGram?: number | null;
    fetchSpotRate?: () => Promise<GoodreturnsGoldRate>;
    /** Defaults to ExtraPe — Telegram Top 5 should ship affiliate links. */
    convertAffiliate?: (productUrl: string) => Promise<string>;
  } = {},
): Promise<PreparedBlinkDealNotification> {
  const spot = options.spotRatePerGram !== undefined
    ? {
        ratePerGram: options.spotRatePerGram,
        sourceOk: options.spotRatePerGram != null,
        error: options.spotRatePerGram == null ? 'unavailable' : null,
      }
    : await (options.fetchSpotRate ?? fetchGoodreturns24kRate)();

  const inStock24k = products.filter((product) =>
    product.available !== false && is24K(product),
  );
  const ranked = rankBlinkDealGoldProducts(products);
  const convert = options.convertAffiliate ?? convertWithExtraPe;
  const deals: BlinkDealNotificationDeal[] = await Promise.all(ranked.map(async (product) => {
    const productUrl = directMyntraProductUrl(product.productId);
    try {
      const converted = await convert(productUrl);
      if (looksLikeExtraPeAffiliate(converted, productUrl)) {
        return {
          product,
          link: converted,
          affiliateConverted: true,
          affiliateError: null,
        };
      }
      return {
        product,
        link: productUrl,
        affiliateConverted: false,
        affiliateError: 'converted_url_not_recognized_as_extrape',
      };
    } catch (error) {
      return {
        product,
        link: productUrl,
        affiliateConverted: false,
        affiliateError: error instanceof Error ? error.message : 'extrape_convert_failed',
      };
    }
  }));

  const message = buildBlinkDealNotificationMessage(codes, products, deals, {
    spotRate: spot,
    skuCount: inStock24k.length,
  });

  return {
    deals,
    skuCount: inStock24k.length,
    spotRatePerGram: spot.ratePerGram,
    liveMessage: message,
    message,
  };
}
