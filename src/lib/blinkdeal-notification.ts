import type { BlinkDealProduct } from './blinkdeal';
import { convertWithExtraPe } from './extrape-provider';
import {
  compareProductRateToMarket,
  fetchIndian24kGoldMarketRate,
  formatInrPerGram,
  formatVsMarketSummary,
  GOLD_MARKET_RATE_SOURCE,
  goldMarketRateFromValue,
  type GoldMarketRate,
  type VsMarketComparison,
} from './gold-market-rate';

const MAX_DEALS = 10;
/** Prefer Kalyan/Malabar when ₹/g is within this band of the cheaper rival. */
const NEAR_TIE_RUPEES_PER_GRAM = 40;
/**
 * Skip a later SKU when it is consecutive (same rounded weight) to the last kept
 * pick and ₹/fine-g is within this band — kills Kalyan 4g×N spam etc. in Top 10.
 */
const SAME_WEIGHT_SKIP_RUPEES_PER_GRAM = 150;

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
  marketRate: GoldMarketRate | null;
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

export const BLINKDEAL_LIVE_TITLE = '⚡ Myntra Blinkdeal is LIVE!';
/** Premium Telegram Live header (HTML path only). */
export const BLINKDEAL_TELEGRAM_LIVE_TITLE = '⚡ GOLD BLINKDEAL IS LIVE!';
export const BLINKDEAL_ENDED_TITLE = '⏹️ Myntra Blinkdeal Ended';
export const BLINKDEAL_LIVE_CTA = '🔥 Grab these deals now before they sell out!';
export const BLINKDEAL_AFFILIATE_NOTE =
  'All links are affiliate links — at no extra cost to you.';
export const BLINKDEAL_ENDED_BODY =
  'The Myntra Blinkdeal window has ended. Watch for the next drop.';
/** Keep under sendTelegramMessage's 3900 slice; Telegram hard cap is 4096. */
export const TELEGRAM_HTML_SAFE_LIMIT = 3900;
/** Prefer higher-% codes in the Live header (60 > 8 > 6). */
export function blinkDealLiveCouponLabel(codes: readonly string[]): string {
  const normalized = [...new Set(
    codes.map((code) => code.trim().toUpperCase()).filter(Boolean),
  )];
  if (!normalized.length) return 'BLINKDEAL';
  const rank = (code: string) => {
    if (code === 'BLINKDEAL60') return 60;
    if (code === 'BLINKDEAL8') return 8;
    if (code === 'BLINKDEAL6') return 6;
    const match = code.match(/BLINKDEAL(\d+)/);
    return match ? Number(match[1]) : 0;
  };
  return [...normalized].sort((a, b) => rank(b) - rank(a) || a.localeCompare(b))[0];
}

export function blinkDealLiveTitle(codes: readonly string[] = []): string {
  const coupon = blinkDealLiveCouponLabel(codes);
  return `${BLINKDEAL_LIVE_TITLE}\nCoupon: ${coupon}`;
}

function compactRupees(value: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(value).replace(/^₹/, 'Rs ');
}

/** Cleaner Telegram money line — keep the ₹ symbol. */
function telegramRupees(value: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(Math.round(value));
}

function telegramProductMeta(product: BlinkDealProduct): string {
  const bits: string[] = [];
  const weight = weightLabel(product);
  if (weight) bits.push(weight.replace(' ', '')); // 10g
  if (Number.isFinite(product.couponPrice)) bits.push(telegramRupees(product.couponPrice));
  const rate = product.effectivePricePerFineGram;
  if (rate != null && Number.isFinite(rate) && rate > 0) {
    bits.push(`${telegramRupees(Math.round(rate))}/g`);
  }
  bits.push(stockLabel(product));
  return bits.join(' · ');
}

function vsMarketForProduct(
  product: BlinkDealProduct,
  marketRate: GoldMarketRate | null | undefined,
): VsMarketComparison | null {
  return compareProductRateToMarket(
    product.effectivePricePerFineGram,
    marketRate?.ratePerGram,
  );
}

function telegramVsMarketPlain(vs: VsMarketComparison): string {
  const icon = vs.belowMarket || vs.atMarket ? '🟢' : '🔴';
  return `${icon} ${formatVsMarketSummary(vs)}`;
}

/** Screenshot format: `🔴 <i>₹991/g ABOVE MARKET (8.08%)</i>` */
function telegramVsMarketHtml(vs: VsMarketComparison): string {
  const icon = vs.belowMarket || vs.atMarket ? '🟢' : '🔴';
  return `${icon} <i>${escapeHtml(formatVsMarketSummary(vs))}</i>`;
}

function telegramInventoryLine(product: BlinkDealProduct): string {
  if (product.available === false) return '📦 Left: out of stock';
  if (typeof product.inventoryCount === 'number' && product.inventoryCount >= 0) {
    const unit = product.inventoryCount === 1 ? 'unit' : 'units';
    return `📦 Left: ${product.inventoryCount} ${unit}`;
  }
  if (product.available === true) return '📦 Left: in stock';
  return '📦 Left: qty n/a';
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
  return 'qty n/a';
}

function weightLabel(product: BlinkDealProduct): string | null {
  const weight = product.weightGrams;
  if (weight == null || !Number.isFinite(weight) || weight <= 0) return null;
  const rounded = Number.isInteger(weight) ? String(weight) : String(Math.round(weight * 100) / 100);
  return `${rounded} g`;
}

/** Screenshot style: `1 Gram` / `5 Gram`. */
function weightLabelTelegram(product: BlinkDealProduct): string | null {
  const weight = product.weightGrams;
  if (weight == null || !Number.isFinite(weight) || weight <= 0) return null;
  const rounded = Number.isInteger(weight) ? String(weight) : String(Math.round(weight * 100) / 100);
  return `${rounded} Gram`;
}

/**
 * Instant weight scan in Live Top 10 — keycaps for the common BlinkDeal targets.
 * 2g → 2️⃣ · 5g → 5️⃣ · 8g → 8️⃣ · 10g → 🔟 (others get matching keycap when available).
 */
export function weightEmojiForGrams(weightGrams: number | null | undefined): string {
  if (weightGrams == null || !Number.isFinite(weightGrams) || weightGrams <= 0) return '🪙';
  const rounded = Math.round(Number(weightGrams));
  switch (rounded) {
    case 1: return '1️⃣';
    case 2: return '2️⃣';
    case 3: return '3️⃣';
    case 4: return '4️⃣';
    case 5: return '5️⃣';
    case 6: return '6️⃣';
    case 7: return '7️⃣';
    case 8: return '8️⃣';
    case 9: return '9️⃣';
    case 10: return '🔟';
    default: return '🪙';
  }
}

function pricePerGramLabel(product: BlinkDealProduct): string | null {
  const rate = product.effectivePricePerFineGram;
  if (rate == null || !Number.isFinite(rate) || rate <= 0) return null;
  return `${compactRupees(Math.round(rate))}/g`;
}

/** Scannable meta line — skips missing weight/qty gracefully. */
export function formatBlinkDealProductMeta(product: BlinkDealProduct): string {
  const parts: string[] = [];
  const weight = weightLabel(product);
  if (weight) parts.push(weight);
  if (Number.isFinite(product.couponPrice)) parts.push(compactRupees(product.couponPrice));
  const perGram = pricePerGramLabel(product);
  if (perGram) parts.push(perGram);
  parts.push(stockLabel(product));
  return parts.join(' · ');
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
  // 20g bars rarely deliver on Blinkdeal — skip so the next picks fill Top 10 / Telegram.
  return weightGrams != null && Math.round(Number(weightGrams)) === 20;
}

function roundedWeightGrams(weightGrams: number | null | undefined): number | null {
  if (weightGrams == null || !(Number(weightGrams) > 0)) return null;
  return Math.round(Number(weightGrams));
}

/** True when candidate is a near-duplicate same-weight of the last kept pick. */
function shouldSkipSameWeightNearDuplicate(
  previous: BlinkDealProduct,
  candidate: BlinkDealProduct,
): boolean {
  const prevWeight = roundedWeightGrams(previous.weightGrams);
  const nextWeight = roundedWeightGrams(candidate.weightGrams);
  if (prevWeight == null || nextWeight == null) return false;
  if (prevWeight !== nextWeight) return false;

  const prevRate = previous.effectivePricePerFineGram;
  const nextRate = candidate.effectivePricePerFineGram;
  if (prevRate == null || nextRate == null) return false;
  return Math.abs(nextRate - prevRate) < SAME_WEIGHT_SKIP_RUPEES_PER_GRAM;
}

/** In-stock 24K SKUs, cheapest ₹/fine g first; Kalyan/Malabar win near ties. */
export function rankBlinkDealGoldProducts(
  products: BlinkDealProduct[],
  limit = MAX_DEALS,
): BlinkDealProduct[] {
  const eligible = products.filter((product) =>
    product.available !== false &&
    (product.inventoryCount == null || product.inventoryCount > 0) &&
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

  const picked: BlinkDealProduct[] = [];
  for (const product of sorted) {
    const last = picked[picked.length - 1];
    if (last && shouldSkipSameWeightNearDuplicate(last, product)) continue;
    picked.push(product);
    if (picked.length >= limit) break;
  }
  return picked;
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
export function buildBlinkDealEndedTelegramMessage(_liveDurationMs: number | null = null): string {
  return [
    `<b>${escapeHtml(BLINKDEAL_ENDED_TITLE)}</b>`,
    escapeHtml(BLINKDEAL_ENDED_BODY),
  ].join('\n');
}

/** Plain-text End body for ntfy. */
export function buildBlinkDealEndedNtfyBody(): string {
  return BLINKDEAL_ENDED_BODY;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function affiliateHref(link: string): string {
  // Telegram HTML — keep raw URL in href; escape only the visible label.
  return link.trim();
}

/** Plain-text Live body — vertical screenshot layout. */
export function buildBlinkDealLivePlainMessage(
  deals: BlinkDealNotificationDeal[],
  options: {
    includeTitle?: boolean;
    codes?: readonly string[];
    marketRate?: GoldMarketRate | null;
  } = {},
): string {
  const lines: string[] = [];
  if (options.includeTitle !== false) {
    lines.push(BLINKDEAL_LIVE_TITLE);
    lines.push(`Coupon: ${blinkDealLiveCouponLabel(options.codes ?? [])}`, '');
  }

  const market = options.marketRate ?? null;
  if (market && Number.isFinite(market.ratePerGram) && market.ratePerGram > 0) {
    lines.push(
      `🪙 LIVE 24K GOLD RATE: ${formatInrPerGram(market.ratePerGram)}/g (IBJA + 3% GST)`,
      '',
    );
  }

  if (!deals.length) {
    lines.push(
      'Top picks are still loading — open Myntra gold coin and check BlinkDeal coupons.',
      'https://www.myntra.com/gold-coin',
      '',
      BLINKDEAL_LIVE_CTA,
      '',
      BLINKDEAL_AFFILIATE_NOTE,
    );
    return lines.join('\n');
  }

  deals.forEach(({ product, link }, index) => {
    const weight = weightLabelTelegram(product);
    const name = truncateName(productDisplayName(product), 56);
    const title = weight ? `${name} – ${weight}` : name;
    const rate = product.effectivePricePerFineGram;
    const vs = vsMarketForProduct(product, market);
    lines.push(`${index + 1}. ${title}`);
    if (Number.isFinite(product.couponPrice)) {
      lines.push(`💰 Price: ${telegramRupees(product.couponPrice)}`);
    }
    if (rate != null && Number.isFinite(rate) && rate > 0) {
      lines.push(`📊 Rate: ${telegramRupees(Math.round(rate))}/g`);
    }
    if (vs) lines.push(telegramVsMarketPlain(vs));
    lines.push(telegramInventoryLine(product));
    lines.push(`🔗 ${link}`, '');
  });
  lines.push(BLINKDEAL_LIVE_CTA, '', BLINKDEAL_AFFILIATE_NOTE);
  return lines.join('\n').trimEnd();
}

/** Live plain template — includes IBJA 24K rate when available. */
export function buildBlinkDealNotificationMessage(
  codes: string[],
  _products: BlinkDealProduct[],
  deals: BlinkDealNotificationDeal[],
  options: {
    spotRate?: GoodreturnsGoldRate;
    marketRate?: GoldMarketRate | null;
    skuCount?: number;
  } = {},
): string {
  return buildBlinkDealLivePlainMessage(deals, {
    includeTitle: true,
    codes,
    marketRate: options.marketRate
      ?? (options.spotRate?.ratePerGram != null
        ? goldMarketRateFromValue(options.spotRate.ratePerGram, {
            sourceName: 'goodreturns.in',
            sourceUrl: 'https://www.goodreturns.in/gold-rates/',
            attribution: 'goodreturns.in',
            includesGst: true,
          })
        : null),
  });
}

function resolveTelegramMarketRate(options: {
  spotRate?: GoodreturnsGoldRate;
  marketRate?: GoldMarketRate | null;
}): GoldMarketRate | null {
  if (options.marketRate) return options.marketRate;
  if (options.spotRate?.ratePerGram != null) {
    return goldMarketRateFromValue(options.spotRate.ratePerGram, {
      sourceName: 'goodreturns.in',
      sourceUrl: 'https://www.goodreturns.in/gold-rates/',
      attribution: 'goodreturns.in',
      includesGst: true,
    });
  }
  return null;
}

function buildTelegramLiveHeader(
  codes: readonly string[],
  market: GoldMarketRate | null,
): string {
  const coupon = blinkDealLiveCouponLabel(codes);
  const lines = [
    `<b>${escapeHtml(BLINKDEAL_TELEGRAM_LIVE_TITLE)}</b>`,
    `Coupon: <code>${escapeHtml(coupon)}</code>`,
    '',
  ];

  if (market && Number.isFinite(market.ratePerGram) && market.ratePerGram > 0) {
    lines.push(
      `🪙 <i>LIVE 24K GOLD RATE: ${escapeHtml(formatInrPerGram(market.ratePerGram))}/g (IBJA + 3% GST)</i>`,
      '',
    );
  }

  return lines.join('\n');
}

function buildTelegramLiveFooter(): string {
  return [
    `<b>${escapeHtml(BLINKDEAL_LIVE_CTA)}</b>`,
    `<i>${escapeHtml(BLINKDEAL_AFFILIATE_NOTE)}</i>`,
  ].join('\n');
}

export type BlinkDealTelegramBuyButton = {
  label: string;
  url: string;
};

export type BlinkDealTelegramLiveChunk = {
  text: string;
  buyButtons: BlinkDealTelegramBuyButton[];
};

type TelegramProductPiece = {
  block: string;
  button?: BlinkDealTelegramBuyButton;
};

/**
 * Preferred vertical screenshot layout — italic title + emoji rows + raw affiliate URL.
 */
function buildTelegramProductPiece(
  deal: BlinkDealNotificationDeal,
  index: number,
  market: GoldMarketRate | null,
): TelegramProductPiece {
  const { product, link } = deal;
  const weightEmoji = weightEmojiForGrams(product.weightGrams);
  const name = escapeHtml(truncateName(productDisplayName(product), 56));
  // `3. … – 8️⃣ Gram` — weight keycap at the end for instant GM scan.
  const title = Number.isFinite(product.weightGrams) && (product.weightGrams as number) > 0
    ? `${name} – ${weightEmoji} Gram`
    : name;
  const rate = product.effectivePricePerFineGram;
  const vs = vsMarketForProduct(product, market);
  const href = escapeHtml(affiliateHref(link));

  const lines = [`<i>${index + 1}. ${title}</i>`];
  if (Number.isFinite(product.couponPrice)) {
    lines.push(`💰 Price: ${escapeHtml(telegramRupees(product.couponPrice))}`);
  }
  if (rate != null && Number.isFinite(rate) && rate > 0) {
    lines.push(`📊 Rate: ${escapeHtml(telegramRupees(Math.round(rate)))}/g`);
  }
  if (vs) lines.push(telegramVsMarketHtml(vs));
  lines.push(escapeHtml(telegramInventoryLine(product)));
  lines.push(`🔗 ${href}`);

  return { block: lines.join('\n') };
}

function telegramContinuedHeader(part: number): string {
  return `<b>${escapeHtml(BLINKDEAL_TELEGRAM_LIVE_TITLE)} — continued (${part})</b>\n\n`;
}

function joinTelegramLiveChunk(
  header: string,
  pieces: TelegramProductPiece[],
  footer: string | null,
  continuedPart: number | null,
): BlinkDealTelegramLiveChunk {
  const head = continuedPart != null
    ? telegramContinuedHeader(continuedPart)
    : `${header.trimEnd()}\n`;
  const body = pieces.map((piece) => piece.block).join('\n\n');
  const foot = footer ? `\n\n${footer}` : '';
  return {
    text: `${head}${body}${foot}`.trimEnd(),
    buyButtons: [],
  };
}

/**
 * Split Live HTML into Telegram-safe chunks without breaking a product block.
 */
export function splitBlinkDealTelegramMessages(
  header: string,
  productPieces: TelegramProductPiece[],
  footer: string,
  limit = TELEGRAM_HTML_SAFE_LIMIT,
): BlinkDealTelegramLiveChunk[] {
  if (!productPieces.length) {
    const empty = [header.trimEnd(), '', footer].join('\n').trimEnd();
    return [{
      text: empty.length <= limit ? empty : empty.slice(0, limit),
      buyButtons: [],
    }];
  }

  const messages: BlinkDealTelegramLiveChunk[] = [];
  let current: TelegramProductPiece[] = [];
  let nextPart = 1;

  const flush = (pieces: TelegramProductPiece[], isLast: boolean) => {
    const continuedPart = messages.length > 0 ? nextPart : null;
    messages.push(joinTelegramLiveChunk(
      header,
      pieces,
      isLast ? footer : null,
      continuedPart,
    ));
    nextPart += 1;
  };

  for (const piece of productPieces) {
    const trial = current.concat(piece);
    const continuedPart = messages.length > 0 ? nextPart : null;
    const candidate = joinTelegramLiveChunk(header, trial, footer, continuedPart);

    if (candidate.text.length > limit && current.length > 0) {
      flush(current, false);
      current = [piece];
      continue;
    }

    if (candidate.text.length > limit && current.length === 0) {
      const trimmed = joinTelegramLiveChunk(header, [piece], null, continuedPart);
      messages.push({
        text: trimmed.text.slice(0, limit),
        buyButtons: trimmed.buyButtons,
      });
      nextPart += 1;
      current = [];
      continue;
    }

    current = trial;
  }

  if (current.length) flush(current, true);
  return messages.length ? messages : [{ text: header.trimEnd(), buyButtons: [] }];
}

/**
 * Preferred Live HTML layout (vertical emoji rows + raw affiliate URLs).
 */
export function buildBlinkDealTelegramLiveChunks(
  codes: string[],
  _products: BlinkDealProduct[],
  deals: BlinkDealNotificationDeal[],
  options: {
    spotRate?: GoodreturnsGoldRate;
    marketRate?: GoldMarketRate | null;
    skuCount?: number;
  } = {},
): BlinkDealTelegramLiveChunk[] {
  const market = resolveTelegramMarketRate(options);
  const header = buildTelegramLiveHeader(codes, market);
  const footer = buildTelegramLiveFooter();

  if (!deals.length) {
    return [{
      text: [
        header.trimEnd(),
        'Top picks are still loading — check Myntra gold coin.',
        'https://www.myntra.com/gold-coin',
        '',
        footer,
      ].join('\n').trimEnd(),
      buyButtons: [],
    }];
  }

  const pieces = deals.map((deal, index) => buildTelegramProductPiece(deal, index, market));
  return splitBlinkDealTelegramMessages(header, pieces, footer);
}

/** @deprecated prefer {@link buildBlinkDealTelegramLiveChunks}. */
export function buildBlinkDealTelegramLiveMessages(
  codes: string[],
  products: BlinkDealProduct[],
  deals: BlinkDealNotificationDeal[],
  options: {
    spotRate?: GoodreturnsGoldRate;
    marketRate?: GoldMarketRate | null;
    skuCount?: number;
  } = {},
): string[] {
  return buildBlinkDealTelegramLiveChunks(codes, products, deals, options).map((chunk) => chunk.text);
}

/** First chunk only — prefer {@link buildBlinkDealTelegramLiveChunks} when sending. */
export function buildBlinkDealTelegramLiveMessage(
  codes: string[],
  products: BlinkDealProduct[],
  deals: BlinkDealNotificationDeal[],
  options: {
    spotRate?: GoodreturnsGoldRate;
    marketRate?: GoldMarketRate | null;
    skuCount?: number;
  } = {},
): string {
  return buildBlinkDealTelegramLiveChunks(codes, products, deals, options)[0]?.text ?? '';
}

export async function prepareBlinkDealTelegramLiveChunks(
  codes: string[],
  products: BlinkDealProduct[],
  options: {
    spotRatePerGram?: number | null;
    fetchSpotRate?: () => Promise<GoodreturnsGoldRate>;
    fetchMarketRate?: () => Promise<GoldMarketRate | null>;
    marketRate?: GoldMarketRate | null;
    convertAffiliate?: (productUrl: string) => Promise<string>;
  } = {},
): Promise<BlinkDealTelegramLiveChunk[]> {
  const prepared = await prepareBlinkDealNotification(codes, products, {
    spotRatePerGram: options.spotRatePerGram,
    fetchSpotRate: options.fetchSpotRate,
    fetchMarketRate: options.fetchMarketRate,
    marketRate: options.marketRate,
    convertAffiliate: options.convertAffiliate,
  });
  return buildBlinkDealTelegramLiveChunks(codes, products, prepared.deals, {
    skuCount: prepared.skuCount,
    marketRate: prepared.marketRate,
  });
}

export async function prepareBlinkDealTelegramLiveMessages(
  codes: string[],
  products: BlinkDealProduct[],
  options: {
    spotRatePerGram?: number | null;
    fetchSpotRate?: () => Promise<GoodreturnsGoldRate>;
    fetchMarketRate?: () => Promise<GoldMarketRate | null>;
    marketRate?: GoldMarketRate | null;
    convertAffiliate?: (productUrl: string) => Promise<string>;
  } = {},
): Promise<string[]> {
  const chunks = await prepareBlinkDealTelegramLiveChunks(codes, products, options);
  return chunks.map((chunk) => chunk.text);
}

export async function prepareBlinkDealTelegramLiveMessage(
  codes: string[],
  products: BlinkDealProduct[],
  options: {
    spotRatePerGram?: number | null;
    fetchSpotRate?: () => Promise<GoodreturnsGoldRate>;
    fetchMarketRate?: () => Promise<GoldMarketRate | null>;
    marketRate?: GoldMarketRate | null;
    convertAffiliate?: (productUrl: string) => Promise<string>;
  } = {},
): Promise<string> {
  const chunks = await prepareBlinkDealTelegramLiveChunks(codes, products, options);
  return chunks[0]?.text ?? '';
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
    /** Prefer IBJA 24K market rate (default fetch). Pass null to skip. */
    marketRate?: GoldMarketRate | null;
    fetchMarketRate?: () => Promise<GoldMarketRate | null>;
    /** Defaults to ExtraPe — Live Top 10 should ship affiliate links. */
    convertAffiliate?: (productUrl: string) => Promise<string>;
  } = {},
): Promise<PreparedBlinkDealNotification> {
  let marketRate: GoldMarketRate | null = null;
  if (options.marketRate !== undefined) {
    marketRate = options.marketRate;
  } else if (options.fetchMarketRate) {
    marketRate = await options.fetchMarketRate();
  } else if (options.fetchSpotRate) {
    const spot = await options.fetchSpotRate();
    marketRate = spot.ratePerGram != null
      ? goldMarketRateFromValue(spot.ratePerGram, {
          sourceName: 'goodreturns.in',
          sourceUrl: 'https://www.goodreturns.in/gold-rates/',
          attribution: 'goodreturns.in',
          includesGst: true,
        })
      : null;
  } else if (options.spotRatePerGram != null && options.spotRatePerGram > 0) {
    marketRate = goldMarketRateFromValue(options.spotRatePerGram, {
      sourceName: 'manual',
      sourceUrl: GOLD_MARKET_RATE_SOURCE.url,
      attribution: 'manual override',
      includesGst: true,
    });
  } else {
    const fetched = await fetchIndian24kGoldMarketRate();
    marketRate = fetched.ok ? fetched.rate : null;
  }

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
    skuCount: inStock24k.length,
    marketRate,
  });

  return {
    deals,
    skuCount: inStock24k.length,
    spotRatePerGram: marketRate?.ratePerGram ?? null,
    marketRate,
    liveMessage: message,
    message,
  };
}
