import {
  escapeHtml,
  getTelegramConfig,
  sendTelegramMessage,
  sendTelegramPhoto,
  telegramResultMessageId,
  telegramResultPhotoFileIds,
  tryDeleteTelegramMessage,
  type TelegramInlineKeyboardButton,
} from './telegram';

export type StockPin = {
  pincode: string;
  place: string;
  seller: string | null;
  price: number | null;
  delivery: string | null;
};

export const MANUAL_SUPERCOIN_PINS_CALLBACK_PREFIX = 'mscpins';
export const MANUAL_SUPERCOIN_LAST_PINS_CALLBACK_PREFIX = 'msclast';
export const MANUAL_SUPERCOIN_PINS_HTML_CALLBACK_TOKEN = 'html';

export function manualSupercoinPinsCallbackData(productId: string, page = 0) {
  return `${MANUAL_SUPERCOIN_PINS_CALLBACK_PREFIX}:${productId}:${page}`;
}

/** Opens a self-contained HTML filter page (sent as a Telegram document). */
export function manualSupercoinPinsHtmlCallbackData(productId: string) {
  return `${MANUAL_SUPERCOIN_PINS_CALLBACK_PREFIX}:${productId}:${MANUAL_SUPERCOIN_PINS_HTML_CALLBACK_TOKEN}`;
}

/** Last known good pins (survives restock NULL / OOS []) — DM pagination only, no live refresh. */
export function manualSupercoinLastPinsCallbackData(productId: string, page = 0) {
  return `${MANUAL_SUPERCOIN_LAST_PINS_CALLBACK_PREFIX}:${productId}:${page}`;
}

export function manualSupercoinLastPinsHtmlCallbackData(productId: string) {
  return `${MANUAL_SUPERCOIN_LAST_PINS_CALLBACK_PREFIX}:${productId}:${MANUAL_SUPERCOIN_PINS_HTML_CALLBACK_TOKEN}`;
}

export function normalizeSellerName(value: string | null | undefined) {
  return (value ?? '').replace(/\s+/g, '').toLowerCase();
}

export function preferSellerName(candidates: Array<string | null | undefined>) {
  const counts = new Map<string, { raw: string; count: number }>();
  for (const candidate of candidates) {
    if (!candidate?.trim()) continue;
    const key = normalizeSellerName(candidate);
    const existing = counts.get(key);
    if (existing) existing.count += 1;
    else counts.set(key, { raw: candidate.trim(), count: 1 });
  }
  return [...counts.values()].sort((left, right) => right.count - left.count || left.raw.localeCompare(right.raw))[0]?.raw ?? null;
}

/** When the yellow SuperCoins banner is present, lock pin matching to that PDP seller. */
export function resolveManualSupercoinSeller(input: {
  hasBanner?: boolean | null;
  bannerSeller?: string | null;
  candidates?: Array<string | null | undefined>;
}) {
  const bannerSeller = input.bannerSeller?.trim() || null;
  if (input.hasBanner && bannerSeller) return bannerSeller;
  return preferSellerName(input.candidates ?? []);
}

export function pinsMatchingSeller(pins: StockPin[], seller: string | null | undefined) {
  const expected = normalizeSellerName(seller);
  if (!expected) return [];
  return pins.filter(pin => normalizeSellerName(pin.seller) === expected);
}

/** "Wizrob" and "Wizrob Fashion" are the same buy-box seller. Short names stay exact. */
export function sellersLooselyMatch(left?: string | null, right?: string | null) {
  const a = normalizeSellerName(left);
  const b = normalizeSellerName(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return shorter.length >= 6 && longer.startsWith(shorter);
}

function pinsMatchingSellerLoose(pins: StockPin[], seller: string | null | undefined) {
  const expected = normalizeSellerName(seller);
  if (!expected) return [];
  return pins.filter(pin => sellersLooselyMatch(expected, pin.seller));
}

function pinsForSeller(pins: StockPin[], seller: string | null | undefined) {
  const exact = pinsMatchingSeller(pins, seller);
  if (exact.length) return exact;
  return pinsMatchingSellerLoose(pins, seller);
}

export type ManualSupercoinViewPinDecision = {
  pins: StockPin[];
  seller: string | null;
  inStock: boolean;
  /** False when this pass must not replace the saved list. */
  persist: boolean;
  /** Empty list is a finished pass for the banner seller, safe to tell the user. */
  confidentOutOfStock: boolean;
};

/**
 * View locations must not flip between a seller-locked list, every seller, and out of stock
 * when one Flipkart pass misses the banner or locks the wrong seller.
 * A full pass (complete, enough pincodes, few errors, same banner seller) may shrink or clear the list.
 */
export function decideManualSupercoinViewPins(input: {
  previousPins: StockPin[];
  previousSeller: string | null;
  allPins: StockPin[];
  seller: string | null;
  pageSeller: string | null;
  hasBanner: boolean;
  complete: boolean;
  checked: number;
  errors: number;
}): ManualSupercoinViewPinDecision {
  const keepPrevious = (): ManualSupercoinViewPinDecision => ({
    pins: input.previousPins,
    seller: input.previousSeller,
    inStock: input.previousPins.length > 0,
    persist: false,
    confidentOutOfStock: false,
  });

  if (
    input.pageSeller
    && input.previousSeller
    && !sellersLooselyMatch(input.pageSeller, input.previousSeller)
  ) {
    return keepPrevious();
  }

  const sellerForMatch = (!input.hasBanner && input.previousSeller)
    ? input.previousSeller
    : (input.seller || input.previousSeller || input.pageSeller);
  let pins = pinsForSeller(input.allPins, sellerForMatch);
  if (!pins.length && input.previousSeller && sellerForMatch !== input.previousSeller) {
    pins = pinsForSeller(input.allPins, input.previousSeller);
  }

  const passSolid = input.complete && input.checked >= 100 && input.errors < 15;

  if (!pins.length) {
    if (input.allPins.length > 0) return keepPrevious();
    if (passSolid && input.hasBanner && sellerForMatch) {
      return {
        pins: [],
        seller: sellerForMatch,
        inStock: false,
        persist: true,
        confidentOutOfStock: true,
      };
    }
    return keepPrevious();
  }

  if (input.previousPins.length > pins.length && !passSolid) return keepPrevious();

  return {
    pins,
    seller: sellerForMatch,
    inStock: true,
    persist: true,
    confidentOutOfStock: false,
  };
}

export function decodeHtmlEntities(value: string) {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function cleanManualSupercoinTitle(title: string | null | undefined, fallback: string) {
  const decodedFallback = decodeHtmlEntities((fallback || '').trim());
  const raw = decodeHtmlEntities((title || '').trim());
  // Prefer Flipkart product title over the manual UI label whenever we have one.
  const source = raw || decodedFallback || fallback;
  if (!source) return fallback;
  // Keep "Analog Watch - For Men" etc.; only strip Flipkart SEO tails.
  const cleaned = source
    .replace(/\s*[-–—]\s*Buy\b.*$/i, '')
    .replace(/\s+Online at Best Prices.*$/i, '')
    .replace(/\s+Price in India\b.*$/i, '')
    .replace(/\s*\|?\s*Flipkart\.com.*$/i, '')
    .replace(/\s*\/\s*$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned || decodedFallback || fallback;
}

/** node-pg returns `numeric` as string — never call `.toFixed` on raw DB values. */
function asFiniteNumber(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function formatMoney(value: number | string) {
  const n = asFiniteNumber(value);
  if (n == null) return String(value);
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(n);
}

function formatPercent(value: number | string) {
  const n = asFiniteNumber(value);
  if (n == null) return String(value);
  return Number.isInteger(n)
    ? String(n)
    : n.toFixed(2).replace(/\.?0+$/, '');
}

export type ManualSupercoinPriceChange = 'increased' | 'decreased';

export function formatManualSupercoinStockTelegramMessage(input: {
  label: string;
  title: string | null;
  brand: string | null;
  productId: string;
  price: number | null;
  previousPrice?: number | null;
  coinAmount: number | null;
  supercoinPercentage: number | null;
  seller: string;
  locationCount: number;
  /** Affiliate / buy URL labeled under the title (buttons still use the same URL). */
  buyUrl?: string | null;
  /** True only after an earlier alert + out-of-stock gap (not first discovery). */
  isRestock?: boolean;
  /** Still in stock, but Flipkart selling price moved. */
  priceChange?: ManualSupercoinPriceChange | null;
}) {
  const name = escapeHtml(cleanManualSupercoinTitle(input.title, input.label));
  const seller = escapeHtml(decodeHtmlEntities(input.seller));
  const percent = input.supercoinPercentage != null ? formatPercent(input.supercoinPercentage) : null;
  const buyUrl = String(input.buyUrl || '').trim();
  const buyLink = buyUrl
    // Plain URL (not <a href>) — Telegram auto-linkifies it; avoids extra "Open link" confirm that HTML anchors often trigger on shortener domains.
    ? `Affiliate link: ${escapeHtml(buyUrl)}`
    : null;
  const header = input.priceChange === 'increased'
    ? 'Price increased'
    : input.priceChange === 'decreased'
      ? 'Price decreased'
      : input.isRestock
        ? 'Back in stock'
        : null;
  const pricePart = input.price != null && input.previousPrice != null && input.priceChange
    ? `Price: ${formatMoney(input.previousPrice)} → ${formatMoney(input.price)}`
    : input.price != null
      ? `Price: ${formatMoney(input.price)}`
      : null;
  const coinPart = input.coinAmount != null
    ? `SuperCoins back: ${formatMoney(input.coinAmount)}${percent ? ` (${percent}%)` : ''}`
    : null;
  const priceCoinLine = [pricePart, coinPart].filter(Boolean).join(' | ') || null;
  const lines = [
    ...(header ? [`<b>${header}</b>`, ``] : []),
    `<b>${name}</b>`,
    buyLink ? `` : null,
    buyLink,
    buyLink ? `` : null,
    priceCoinLine,
    priceCoinLine ? `` : null,
    `Seller: ${seller}`,
    ``,
    `Tap View locations for delivery pincodes.`,
  ];

  return lines.filter(line => line !== null).join('\n');
}

/** New catalogue find from continuous watch hunt (no pin scan yet). */
export function formatManualSupercoinNewFindTelegramMessage(input: {
  label: string;
  title: string | null;
  brand: string | null;
  productId: string;
  price: number | null;
  coinAmount: number | null;
  supercoinPercentage: number | null;
  seller: string | null;
  buyUrl?: string | null;
  query?: string | null;
}) {
  const name = escapeHtml(cleanManualSupercoinTitle(input.title, input.label));
  const seller = input.seller?.trim()
    ? escapeHtml(decodeHtmlEntities(input.seller))
    : null;
  const percent = input.supercoinPercentage != null ? formatPercent(input.supercoinPercentage) : null;
  const buyUrl = String(input.buyUrl || '').trim();
  const buyLink = buyUrl ? `Affiliate link: ${escapeHtml(buyUrl)}` : null;
  const pricePart = input.price != null ? `Price: ${formatMoney(input.price)}` : null;
  const coinPart = input.coinAmount != null
    ? `SuperCoins back: ${formatMoney(input.coinAmount)}${percent ? ` (${percent}%)` : ''}`
    : percent
      ? `SuperCoins: ${percent}%`
      : null;
  const priceCoinLine = [pricePart, coinPart].filter(Boolean).join(' | ') || null;
  const queryLine = input.query?.trim()
    ? `Found via: ${escapeHtml(input.query.trim())}`
    : null;
  const lines = [
    `<b>New SuperCoin watch</b>`,
    ``,
    `<b>${name}</b>`,
    buyLink ? `` : null,
    buyLink,
    buyLink ? `` : null,
    priceCoinLine,
    seller ? `Seller: ${seller}` : null,
    queryLine,
    ``,
    `<code>${escapeHtml(input.productId)}</code>`,
  ];
  return lines.filter(line => line !== null).join('\n');
}

export function detectManualSupercoinPriceChange(
  previousPrice: number | null | undefined,
  nextPrice: number | null | undefined,
): ManualSupercoinPriceChange | null {
  const previous = previousPrice == null ? null : Number(previousPrice);
  const next = nextPrice == null ? null : Number(nextPrice);
  if (previous == null || next == null) return null;
  if (!Number.isFinite(previous) || !Number.isFinite(next)) return null;
  if (next > previous) return 'increased';
  if (next < previous) return 'decreased';
  return null;
}

/** Default in-stock reminder cadence (still eligible + stocked, no price change). */
export const MANUAL_SUPERCOIN_REMINDER_HOURS_DEFAULT = 4;

export function manualSupercoinReminderIntervalMs(env: NodeJS.ProcessEnv = process.env) {
  const raw = Number(env.MANUAL_SUPERCOIN_REMINDER_HOURS ?? MANUAL_SUPERCOIN_REMINDER_HOURS_DEFAULT);
  const hours = Number.isFinite(raw) && raw > 0 ? raw : MANUAL_SUPERCOIN_REMINDER_HOURS_DEFAULT;
  return hours * 60 * 60 * 1000;
}

/** True when we already alerted once and ≥ reminder interval has passed (still in stock). */
export function shouldRemindManualSupercoinStock(input: {
  lastStockNotifiedAt: string | Date | null | undefined;
  now?: number;
  intervalMs?: number;
}) {
  if (!input.lastStockNotifiedAt) return false;
  const at = input.lastStockNotifiedAt instanceof Date
    ? input.lastStockNotifiedAt.getTime()
    : Date.parse(input.lastStockNotifiedAt);
  if (!Number.isFinite(at)) return false;
  const interval = input.intervalMs ?? manualSupercoinReminderIntervalMs();
  return (input.now ?? Date.now()) - at >= interval;
}

/**
 * Probe / scan Telegram cadence for buyable products.
 * Price-change and reminder both require the reminder interval (or no prior notify).
 * Unsent-first covers failed Telegram after previously_in_stock was already set.
 */
export function decideManualSupercoinStockNotify(input: {
  eligible: boolean;
  inStock: boolean;
  wasInStock: boolean;
  hasSeller: boolean;
  priceChange: ManualSupercoinPriceChange | null;
  lastStockNotifiedAt: string | Date | null | undefined;
  now?: number;
  intervalMs?: number;
}): {
  shouldNotifyNewStock: boolean;
  shouldNotifyPriceChange: boolean;
  shouldNotifyReminder: boolean;
  shouldNotifyUnsentFirst: boolean;
  shouldNotify: boolean;
  kind: 'first_stock' | 'restock' | 'reminder' | 'price_change' | null;
} {
  const remindDue = shouldRemindManualSupercoinStock({
    lastStockNotifiedAt: input.lastStockNotifiedAt,
    now: input.now,
    intervalMs: input.intervalMs,
  });
  const notifyWindowOpen = !input.lastStockNotifiedAt || remindDue;
  const base = Boolean(input.eligible && input.inStock && input.hasSeller);
  const shouldNotifyNewStock = Boolean(base && !input.wasInStock);
  const shouldNotifyUnsentFirst = Boolean(
    base && input.wasInStock && !input.priceChange && !input.lastStockNotifiedAt,
  );
  const shouldNotifyPriceChange = Boolean(
    base && input.wasInStock && input.priceChange && notifyWindowOpen,
  );
  const shouldNotifyReminder = Boolean(
    base && input.wasInStock && !input.priceChange && remindDue,
  );
  const shouldNotify = Boolean(
    shouldNotifyNewStock
    || shouldNotifyPriceChange
    || shouldNotifyReminder
    || shouldNotifyUnsentFirst,
  );
  // Unsent-first after a failed send: wasInStock true, last null → first_stock.
  const kind = !shouldNotify
    ? null
    : shouldNotifyPriceChange
      ? 'price_change'
      : shouldNotifyReminder
        ? 'reminder'
        : shouldNotifyNewStock
          ? (input.lastStockNotifiedAt ? 'restock' : 'first_stock')
          : shouldNotifyUnsentFirst
            ? 'first_stock'
            : 'restock';
  return {
    shouldNotifyNewStock,
    shouldNotifyPriceChange,
    shouldNotifyReminder,
    shouldNotifyUnsentFirst,
    shouldNotify,
    kind,
  };
}

/** Keep previously_in_stock false until a seller is known so the next pass can still first-notify. */
export function previouslyInStockAfterProbe(input: {
  inStock: boolean;
  hasSeller: boolean;
  wasInStock: boolean;
}): boolean {
  if (!input.inStock) return false;
  return Boolean(input.hasSeller || input.wasInStock);
}

/** Consecutive-pass counters for watches with `notify_debounce=true`. */
export type ManualSupercoinNotifyDebounceStreak = {
  buyable: number;
  notifyMeClear: number;
};

export const MANUAL_SUPERCOIN_NOTIFY_DEBOUNCE_PASSES = 2;

/**
 * notify_debounce watches: consecutive non-buyable passes (429 / fetch errors excluded)
 * before an in-stock watch is written OOS and its alert edited.
 */
export const MANUAL_SUPERCOIN_OOS_DEBOUNCE_PASSES = 5;

/**
 * Advance in-memory debounce streaks for one probe pass.
 * Buyable and Notify-Me clear each need N consecutive matching passes.
 * Thin/no-banner OOS (neither buyable nor Notify Me) resets both.
 */
export function nextManualSupercoinNotifyDebounceStreak(
  previous: ManualSupercoinNotifyDebounceStreak | null | undefined,
  input: { inStock: boolean; notifyMe: boolean },
): ManualSupercoinNotifyDebounceStreak {
  if (input.inStock) {
    return { buyable: (previous?.buyable ?? 0) + 1, notifyMeClear: 0 };
  }
  if (input.notifyMe) {
    return { buyable: 0, notifyMeClear: (previous?.notifyMeClear ?? 0) + 1 };
  }
  return { buyable: 0, notifyMeClear: 0 };
}

/**
 * Gate Telegram notify + Notify-Me cadence clear when debounce is on.
 * Probe/DB stock fields still use the raw pass signal.
 */
export function applyManualSupercoinNotifyDebounce(input: {
  notifyDebounce: boolean;
  inStock: boolean;
  notifyMe: boolean;
  streak: ManualSupercoinNotifyDebounceStreak | null | undefined;
  requiredPasses?: number;
}): {
  streak: ManualSupercoinNotifyDebounceStreak;
  /** Use for Telegram claim/send only. */
  notifyInStock: boolean;
  /** Use for clearing last_stock_notified_at. */
  clearNotified: boolean;
} {
  const required = Math.max(1, input.requiredPasses ?? MANUAL_SUPERCOIN_NOTIFY_DEBOUNCE_PASSES);
  if (!input.notifyDebounce) {
    return {
      streak: { buyable: input.inStock ? 1 : 0, notifyMeClear: !input.inStock && input.notifyMe ? 1 : 0 },
      notifyInStock: input.inStock,
      clearNotified: !input.inStock && input.notifyMe,
    };
  }
  const streak = nextManualSupercoinNotifyDebounceStreak(input.streak, {
    inStock: input.inStock,
    notifyMe: input.notifyMe,
  });
  return {
    streak,
    notifyInStock: input.inStock && streak.buyable >= required,
    clearNotified: !input.inStock && input.notifyMe && streak.notifyMeClear >= required,
  };
}

/** Affiliate URL is already in the message body — keyboard is locations only (one row). */
export function manualSupercoinStockInlineKeyboard(_buyUrl: string, productId: string): TelegramInlineKeyboardButton[][] {
  return [
    [
      { text: '📍 View locations', callback_data: manualSupercoinPinsCallbackData(productId, 0) },
      { text: '📍 Last known locations', callback_data: manualSupercoinLastPinsCallbackData(productId, 0) },
    ],
  ];
}

function normalizeTelegramPhotoSource(raw: string | null | undefined) {
  const value = String(raw || '').trim();
  if (!value) return null;
  return value.startsWith('//') ? `https:${value}` : value;
}

/** Prefer cached file_id when it was captured from the current image URL. */
export function resolveTelegramPhotoRef(input: {
  imageUrl?: string | null;
  telegramPhotoFileId?: string | null;
  telegramPhotoSourceUrl?: string | null;
}) {
  const imageUrl = normalizeTelegramPhotoSource(input.imageUrl);
  const fileId = String(input.telegramPhotoFileId || '').trim();
  const sourceUrl = normalizeTelegramPhotoSource(input.telegramPhotoSourceUrl);
  if (!imageUrl) return null;
  if (fileId && (!sourceUrl || sourceUrl === imageUrl)) {
    return { ref: fileId, kind: 'file_id' as const };
  }
  return { ref: imageUrl, kind: 'url' as const };
}

export async function notifyManualSupercoinStockIfConfigured(input: {
  text: string;
  buyUrl: string;
  productId: string;
  imageUrl?: string | null;
  telegramPhotoFileId?: string | null;
  telegramPhotoSourceUrl?: string | null;
  /** @deprecated Unused — stock alerts no longer delete the prior channel message. */
  previousMessageId?: number | null;
}) {
  if (!getTelegramConfig()) {
    return { sent: false as const, reason: 'Telegram is not configured', messageId: null as number | null };
  }
  const keyboard = manualSupercoinStockInlineKeyboard(input.buyUrl, input.productId);
  const photo = resolveTelegramPhotoRef({
    imageUrl: input.imageUrl,
    telegramPhotoFileId: input.telegramPhotoFileId,
    telegramPhotoSourceUrl: input.telegramPhotoSourceUrl,
  });
  if (photo) {
    try {
      const sent = await sendTelegramPhoto({
        photoUrl: photo.ref,
        caption: input.text,
        parseMode: 'HTML',
        inlineKeyboard: keyboard,
      });
      const ids = telegramResultPhotoFileIds(sent);
      return {
        sent: true as const,
        messageId: telegramResultMessageId(sent),
        telegramPhotoFileId: ids?.fileId ?? null,
        telegramPhotoFileUniqueId: ids?.fileUniqueId ?? null,
      };
    } catch {
      // Fall back to text-only if Telegram cannot fetch the image URL.
    }
  }
  const message = await sendTelegramMessage({
    text: input.text,
    parseMode: 'HTML',
    disableWebPagePreview: true,
    inlineKeyboard: keyboard,
  });
  return {
    sent: true as const,
    messageId: telegramResultMessageId(message),
    telegramPhotoFileId: null,
    telegramPhotoFileUniqueId: null,
  };
}

/** Brillare digest group — matched on title/label (brand field is often a color hex). */
export function isBrillareManualSupercoinWatch(watch: {
  label?: string | null;
  title?: string | null;
}) {
  const hay = `${watch.label ?? ''} ${watch.title ?? ''}`.toLowerCase();
  return hay.includes('brillare');
}

/**
 * Catalogue "Scan alerts off" (`scan_notify=false`) and Brillare digest watches
 * skip the per-product eligibility + stock pass — digest / UI Post still work.
 */
export function shouldRunManualSupercoinProductScan(watch: {
  scanNotify?: boolean | null;
  label?: string | null;
  title?: string | null;
}) {
  if (watch.scanNotify === false) return false;
  if (isBrillareManualSupercoinWatch(watch)) return false;
  return true;
}

export type BrillareDigestItem = {
  title: string | null;
  label: string;
  buyUrl: string;
  price: number | null;
  coinAmount: number | null;
  supercoinPercentage: number | null;
};

export function formatBrillareDigestTelegramMessage(items: BrillareDigestItem[]) {
  const lines = [
    `<b>🔥 100% Supercoins offer on Brillare Products</b>`,
    `${items.length} in stock`,
    ``,
  ];
  items.forEach((item, index) => {
    const name = escapeHtml(cleanManualSupercoinTitle(item.title, item.label));
    const href = escapeHtml(item.buyUrl);
    lines.push(`${index + 1}. <a href="${href}">${name}</a>`);
    const bits: string[] = [];
    if (item.price != null) bits.push(formatMoney(item.price));
    if (item.coinAmount != null) {
      const percent = item.supercoinPercentage != null ? formatPercent(item.supercoinPercentage) : null;
      bits.push(`SuperCoins ${formatMoney(item.coinAmount)}${percent ? ` (${percent}%)` : ''}`);
    }
    if (bits.length) lines.push(bits.join(' · '));
    lines.push(``);
  });
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}

/** Text-only digest post (no image / buttons). Deletes previous digest message when given. */
export async function notifyBrillareDigestIfConfigured(input: {
  text: string;
  previousMessageId?: number | null;
}) {
  if (!getTelegramConfig()) {
    return { sent: false as const, reason: 'Telegram is not configured', messageId: null as number | null };
  }
  await tryDeleteTelegramMessage({ messageId: input.previousMessageId });
  const message = await sendTelegramMessage({
    text: input.text,
    parseMode: 'HTML',
    disableWebPagePreview: true,
  });
  return { sent: true as const, messageId: telegramResultMessageId(message) };
}
