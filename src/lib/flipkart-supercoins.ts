export type SuperCoinEvidence = {
  path: string;
  text: string;
  coinAmount: number | null;
  explicitPercentage: number | null;
  context: Record<string, string | number | boolean | null>;
};

export type DealOffer = {
  type: string;
  title: string;
  detail: string | null;
  amountText: string | null;
};

/** Classic yellow loot banner. */
const lootBannerPattern = /(\d[\d,]*)\s*SuperCoins?\s+cashback\s+on\s+this\s+product/i;
/**
 * Flipkart Plus membership cashback ("551 SuperCoins cashback with Plus").
 * HTML sometimes truncates before "Plus" — still treat "cashback with" as banner.
 */
const plusCashbackPattern = /(\d[\d,]*)\s*SuperCoins?\s+cashback\s+with(?:\s+Plus)?/i;
/** Either loot or Plus cashback — prefer loot when both appear. */
export const SUPERCOIN_BANNER_RE =
  /(\d[\d,]*)\s*SuperCoins?\s+cashback\s+(?:on\s+this\s+product|with(?:\s+Plus)?)/i;
const percentPattern = /(\d+(?:\.\d+)?)\s*%[^.]{0,80}(?:SuperCoins?|coins?\s*back|cashback)/i;

/** Yellow loot banner only — not Flipkart Plus site chrome. */
export function matchLootSuperCoinBanner(text: string) {
  return text.match(lootBannerPattern);
}

/** Prefer loot banner text; fall back to Plus cashback. */
export function matchSuperCoinBanner(text: string) {
  return matchLootSuperCoinBanner(text) ?? text.match(plusCashbackPattern);
}

export function parseSuperCoinText(text: string) {
  const amount = matchSuperCoinBanner(text);
  const percentage = text.match(percentPattern);
  return {
    coinAmount: amount ? Number(amount[1].replaceAll(',', '')) : null,
    explicitPercentage: percentage ? Number(percentage[1]) : null,
  };
}

/** Classic yellow loot only — ignores Plus "cashback with" chrome. */
export function parseLootSuperCoinText(text: string) {
  const amount = matchLootSuperCoinBanner(text);
  const percentage = text.match(percentPattern);
  return {
    coinAmount: amount ? Number(amount[1].replaceAll(',', '')) : null,
    explicitPercentage: percentage ? Number(percentage[1]) : null,
    bannerText: amount ? amount[0] : null,
  };
}

/** Same floor as Manual SuperCoins / availability probe (>50% SC). */
const DEAL_FINDER_BANNER_MIN_SC_PERCENT = 50;

/**
 * Deal-finder banner: prefer `cashback on this product`, else high-% `cashback with`
 * (Flipkart now often serves real loot as "N SuperCoins cashback with" — same wording as
 * tiny Plus Gold chrome). Reject when SC% ≤ 50 so "10 SuperCoins cashback with Plus" stays out.
 */
export function resolveDealFinderLootBanner(blob: string, price: number | null) {
  const loot = parseLootSuperCoinText(blob);
  if (loot.bannerText && loot.coinAmount != null) {
    return {
      hasBanner: true as const,
      coinAmount: loot.coinAmount,
      bannerText: loot.bannerText,
      source: 'on_this_product' as const,
    };
  }

  const withMatch = blob.match(plusCashbackPattern);
  if (!withMatch) {
    return {
      hasBanner: false as const,
      coinAmount: null,
      bannerText: null,
      source: null,
    };
  }
  const coinAmount = Number(withMatch[1].replaceAll(',', ''));
  if (!Number.isFinite(coinAmount) || coinAmount <= 0) {
    return {
      hasBanner: false as const,
      coinAmount: null,
      bannerText: null,
      source: null,
    };
  }
  const percentage = deriveSuperCoinPercentage(coinAmount, price);
  if (percentage == null || percentage <= DEAL_FINDER_BANNER_MIN_SC_PERCENT) {
    return {
      hasBanner: false as const,
      coinAmount: null,
      bannerText: null,
      source: null,
    };
  }
  return {
    hasBanner: true as const,
    coinAmount,
    bannerText: withMatch[0],
    source: 'cashback_with' as const,
  };
}

function safeContext(value: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(value).flatMap(([key, child]) => {
    if (child === null || ['string', 'number', 'boolean'].includes(typeof child)) return [[key, child as string | number | boolean | null]];
    return [];
  }).slice(0, 20));
}

export function findSuperCoinEvidence(value: unknown, path = '$', results: SuperCoinEvidence[] = []): SuperCoinEvidence[] {
  if (results.length >= 30) return results;
  if (Array.isArray(value)) {
    value.forEach((child, index) => findSuperCoinEvidence(child, `${path}[${index}]`, results));
    return results;
  }
  if (!value || typeof value !== 'object') return results;
  const record = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(record)) {
    if (typeof child === 'string' && /SuperCoins?|coin\s*back|cashback/i.test(child)) {
      const parsed = parseSuperCoinText(child);
      results.push({ path: `${path}.${key}`, text: child.slice(0, 500), ...parsed, context: safeContext(record) });
    } else findSuperCoinEvidence(child, `${path}.${key}`, results);
  }
  return results;
}

export function deriveSuperCoinPercentage(coinAmount: number | null, price: number | null) {
  if (!coinAmount || !price || price <= 0) return null;
  return Math.round((coinAmount / price) * 10_000) / 100;
}

export function deriveMrpDiscountPercentage(mrp: number | null, price: number | null) {
  if (!mrp || !price || mrp <= 0 || price <= 0 || price >= mrp) return null;
  return Math.round(((mrp - price) / mrp) * 10_000) / 100;
}

/**
 * Spot unusually deep MRP cuts. Fashion/watch MRP is routinely ~70% theatre, so
 * thresholds sit above the normal Flipkart discount band:
 * - error: ≥90% off MRP
 * - deep: ≥85% off MRP
 * - hot: ≥80% off MRP
 */
export type DealPricingSignal = 'error' | 'deep' | 'hot';

export function classifyDealPricingSignal(input: {
  mrpDiscountPct?: number | null;
}): DealPricingSignal | null {
  const off = input.mrpDiscountPct;
  if (off == null || !Number.isFinite(off)) return null;
  if (off >= 90) return 'error';
  if (off >= 85) return 'deep';
  if (off >= 80) return 'hot';
  return null;
}

export function dealPricingSignalRank(signal: DealPricingSignal | null | undefined) {
  if (signal === 'error') return 3;
  if (signal === 'deep') return 2;
  if (signal === 'hot') return 1;
  return 0;
}

const productPricePattern = /"@type"\s*:\s*"Product"[\s\S]{0,8000}?"price"\s*:\s*"?(\d+(?:\.\d+)?)"?/i;
const sellingPricePattern = /"ppd"\s*:\s*\{[^}]{0,240}?"finalPrice"\s*:\s*(\d+)/;
const mrpValuePatterns = [
  /"mrp"\s*:\s*\{[^}]{0,160}?"value"\s*:\s*(\d+)/i,
  /"strikeOff(?:Price)?"\s*:\s*\{[^}]{0,120}?"value"\s*:\s*(\d+)/i,
  /"priceType"\s*:\s*"MRP"[^}]{0,120}?"value"\s*:\s*(\d+)/i,
  // Common page/fetch + ppd shape: "finalPrice":41900,"mrp":41900
  /"mrp"\s*:\s*(\d+)/i,
];
const ogImagePatterns = [
  /<meta[^>]+property=["']og:image(?::secure_url)?["'][^>]+content=["']([^"']+)["']/i,
  /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image(?::secure_url)?["']/i,
];
const jsonLdImagePatterns = [
  /"image"\s*:\s*"(https?:\/\/[^"]+|\/\/[^"]+)"/i,
  /"image"\s*:\s*\{\s*[^}]{0,400}?"(?:url|contentUrl)"\s*:\s*"(https?:\/\/[^"]+|\/\/[^"]+)"/i,
  /"image"\s*:\s*\[\s*"(https?:\/\/[^"]+|\/\/[^"]+)"/i,
];
const flipkartCdnImagePattern = /https?:\/\/rukminim\d+\.flixcart\.com\/image\/[^"'\\\s>]+/i;

export function normalizeFlipkartImageUrl(value: string | null | undefined) {
  if (!value) return null;
  let text = value.trim().replaceAll('\\u002F', '/').replaceAll('\\/', '/');
  if (text.startsWith('//')) text = `https:${text}`;
  if (text.startsWith('http://')) text = `https://${text.slice('http://'.length)}`;
  if (!text.startsWith('https://')) return null;
  if (/nav-sprite|pixel|spacer|1x1|favicon|placeholder/i.test(text)) return null;
  return text.slice(0, 2000);
}

export function readProductImageUrl(html: string) {
  for (const pattern of ogImagePatterns) {
    const match = html.match(pattern);
    const image = normalizeFlipkartImageUrl(match?.[1]);
    if (image) return image;
  }
  for (const pattern of jsonLdImagePatterns) {
    const match = html.match(pattern);
    const image = normalizeFlipkartImageUrl(match?.[1]);
    if (image) return image;
  }
  return normalizeFlipkartImageUrl(html.match(flipkartCdnImagePattern)?.[0] ?? null);
}

function cleanProductPageSeller(raw: string | null | undefined) {
  if (!raw) return null;
  const name = raw
    .replace(/&amp;/gi, '&')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/\s+/g, ' ')
    .trim();
  if (name.length < 2 || name.length > 80) return null;
  if (/^(see other sellers|about seller|seller|flipkart|supercoins?)$/i.test(name)) return null;
  return name;
}

/**
 * Seller shown on the PDP alongside / for the buy box (often "Fulfilled by …").
 * Used as the SuperCoins banner seller when the yellow cashback banner is present.
 */
export function readProductPageSeller(html: string) {
  const patterns = [
    /Fulfilled by\s+([^<"\\]{2,80})/i,
    /"sellerName"\s*:\s*"([^"]+)"/i,
    /"sellerDisplayName"\s*:\s*"([^"]+)"/i,
    /"sellerInfoValue"\s*:\s*"([^"]+)"/i,
    /"seller"\s*:\s*"([^"]+)"/i,
    /Sold by\s+([^<"\\]{2,80})/i,
    /"@type"\s*:\s*"Organization"[^\\]{0,240}?"name"\s*:\s*"([^"]+)"/i,
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    const seller = cleanProductPageSeller(match?.[1]);
    if (seller) return seller;
  }
  return null;
}

export function readProductMrp(html: string) {
  for (const pattern of mrpValuePatterns) {
    const match = html.match(pattern);
    if (!match) continue;
    const value = Number(match[1]);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return null;
}

export function readProductHtmlOffer(html: string) {
  const parsed = parseSuperCoinText(html);
  const priceMatch = html.match(productPricePattern) ?? html.match(sellingPricePattern);
  const price = priceMatch ? Number(priceMatch[1]) : null;
  const mrpRaw = readProductMrp(html);
  const mrp = mrpRaw != null && price != null && mrpRaw > price ? mrpRaw : mrpRaw;
  const banner = matchSuperCoinBanner(html);
  const loggedIn = html.includes('"isLoggedIn":true');
  return {
    loggedIn,
    session: loggedIn ? 'in' as const : html.includes('"isLoggedIn":false') ? 'out' as const : 'unknown' as const,
    coinAmount: parsed.coinAmount,
    bannerText: banner ? banner[0] : null,
    price,
    mrp,
    nepPrice: readProductNepPrice(html),
    imageUrl: readProductImageUrl(html),
    seller: readProductPageSeller(html),
  };
}

/** Flipkart “Buy at ₹…” / NEP callout when present. */
export function readProductNepPrice(blob: string) {
  const patterns = [
    /"nepPrice"\s*:\s*(\d+(?:\.\d+)?)/i,
    /Buy at ₹\s*([\d,]+)/i,
    /"collapseTitle"\s*:\s*"Buy at ₹\s*([\d,]+)"/i,
  ];
  for (const pattern of patterns) {
    const match = blob.match(pattern);
    if (!match) continue;
    const value = Number(String(match[1]).replaceAll(',', ''));
    if (Number.isFinite(value) && value > 0) return value;
  }
  return null;
}

function cleanOfferText(value: unknown) {
  if (typeof value !== 'string') return null;
  const text = value
    .replace(/SuperCoinIcon/gi, '')
    .replace(/\\u002f/gi, '/')
    .replace(/\\u20b9/gi, '₹')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || text === 'null') return null;
  if (/^Or check these EMI plans$/i.test(text)) return null;
  if (/^View non-EMI offers$/i.test(text)) return null;
  if (/^Know more$/i.test(text)) return null;
  return text.slice(0, 180);
}

function offerDedupeKey(offer: DealOffer) {
  // NEP/CNC collapse variants often differ only by EMI subtitle detail.
  if (offer.type === 'NEP' || offer.type === 'CNC') {
    return `${offer.type}|${offer.title}`.toLowerCase();
  }
  return `${offer.type}|${offer.title}|${offer.amountText ?? ''}`.toLowerCase();
}

function pushDealOffer(out: DealOffer[], offer: DealOffer) {
  const title = cleanOfferText(offer.title);
  if (!title) return;
  const amountText = cleanOfferText(offer.amountText);
  const detail = cleanOfferText(offer.detail);
  // Drop empty EMI noise like "₹0 off".
  if (amountText && /^₹0(\.0+)?\s*off$/i.test(amountText) && /emi/i.test(title)) return;
  const next: DealOffer = {
    type: offer.type || 'OTHER',
    title,
    detail: offer.type === 'NEP' ? null : detail,
    amountText,
  };
  if (out.some((row) => offerDedupeKey(row) === offerDedupeKey(next))) return;
  // Prefer typed EMI/CNC rows over generic OTHER clones.
  if (next.type === 'OTHER'
    && out.some((row) => row.title.toLowerCase() === title.toLowerCase() && row.type !== 'OTHER')) {
    return;
  }
  out.push(next);
}

function readOffersFromPageFetchTree(value: unknown, out: DealOffer[], depth = 0) {
  if (out.length >= 24 || depth > 14 || value == null) return;
  if (Array.isArray(value)) {
    for (const child of value) readOffersFromPageFetchTree(child, out, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  const record = value as Record<string, unknown>;

  const summaries = record.offerSummariesRC;
  if (Array.isArray(summaries)) {
    for (const raw of summaries) {
      if (!raw || typeof raw !== 'object') continue;
      const summary = (raw as { value?: Record<string, unknown> }).value
        ?? (raw as Record<string, unknown>);
      const offerType = String(summary.offerType || 'OTHER');
      const title = cleanOfferText(summary.offerTitle) || cleanOfferText(summary.collapsedText);
      const amountText = cleanOfferText(summary.discountedPriceText)
        || cleanOfferText(summary.collapsedText);
      const contentList = (summary.offerSubTitleRC as { value?: { contentList?: Array<{ contentValue?: string }> } } | undefined)
        ?.value?.contentList;
      const detailParts = Array.isArray(contentList)
        ? contentList.map((item) => cleanOfferText(item?.contentValue)).filter(Boolean) as string[]
        : [];
      if (title) {
        pushDealOffer(out, {
          type: offerType,
          title,
          detail: detailParts.filter((part) => part !== title && part !== amountText).join(' ').slice(0, 180) || null,
          amountText: amountText && amountText !== title ? amountText : null,
        });
      }
      const banks = summary.bankOfferGrid;
      if (Array.isArray(banks) && !/^PBO_EMI$/i.test(offerType)) {
        for (const bankRaw of banks.slice(0, 8)) {
          if (!bankRaw || typeof bankRaw !== 'object') continue;
          const bank = (bankRaw as { value?: Record<string, unknown> }).value
            ?? (bankRaw as Record<string, unknown>);
          const bankTitle = cleanOfferText(bank.offerTitle);
          if (!bankTitle) continue;
          pushDealOffer(out, {
            type: 'BANK',
            title: bankTitle,
            detail: cleanOfferText(bank.offerSubtitleCalloutText),
            amountText: cleanOfferText(bank.discountedPriceText),
          });
        }
      }
    }
  }

  // Collapse title like "Buy at ₹28,992"
  const collapse = cleanOfferText(record.collapseTitle) || cleanOfferText(record.title);
  if (collapse && /^Buy at ₹/i.test(collapse)) {
    pushDealOffer(out, { type: 'NEP', title: collapse, detail: cleanOfferText(record.subtitle), amountText: null });
  }

  for (const child of Object.values(record)) readOffersFromPageFetchTree(child, out, depth + 1);
}

/**
 * Extract Flipkart PDP offers (SuperCoin benefit, bank/EMI, Buy-at/NEP, coupons)
 * from page/fetch JSON or HTML that embeds the same payload.
 */
export function readProductDealOffers(blob: string): DealOffer[] {
  const out: DealOffer[] = [];
  try {
    readOffersFromPageFetchTree(JSON.parse(blob), out);
  } catch {
    // Not pure JSON — still try structured snippets from embedded page/fetch.
  }

  if (!out.length) {
    const summaryBlocks = [...blob.matchAll(
      /"offerTitle"\s*:\s*"([^"]+)"[\s\S]{0,500}?"(?:discountedPriceText|collapsedText)"\s*:\s*"([^"]*)"/gi,
    )];
    for (const match of summaryBlocks.slice(0, 20)) {
      pushDealOffer(out, {
        type: 'OTHER',
        title: match[1],
        detail: null,
        amountText: match[2] || null,
      });
    }
  }

  const nep = readProductNepPrice(blob);
  if (nep != null) {
    pushDealOffer(out, {
      type: 'NEP',
      title: `Buy at ₹${Math.round(nep).toLocaleString('en-IN')}`,
      detail: null,
      amountText: null,
    });
  }

  // Prefer SuperCoin / NEP / bank discount lines first.
  const rank = (type: string) => {
    if (type === 'CNC') return 4;
    if (type === 'NEP') return 3;
    if (type === 'BANK') return 2;
    if (type === 'PBO_EMI') return 1;
    return 0;
  };
  return out
    .sort((a, b) => rank(b.type) - rank(a.type))
    .slice(0, 12);
}

export function normalizeFlipkartProductUrl(value: string, base = 'https://www.flipkart.com') {
  try {
    const url = new URL(value, base);
    if (!['flipkart.com', 'www.flipkart.com'].includes(url.hostname) || !url.pathname.includes('/p/')) return null;
    const normalized = new URL(`https://www.flipkart.com${url.pathname}`);
    const pid = url.searchParams.get('pid');
    if (pid) normalized.searchParams.set('pid', pid);
    // Listing id picks the buy box. Dropping it serves a different seller with no SuperCoins banner.
    const lid = url.searchParams.get('lid')?.trim();
    if (lid) normalized.searchParams.set('lid', lid);
    return normalized.toString();
  } catch {
    return null;
  }
}

/**
 * Attach / replace listing id on a Flipkart product URL.
 * Flipkart serves a different buy box (often no SuperCoins banner) when lid is missing.
 */
export function withFlipkartListingId(
  url: string,
  listingId?: string | null,
  options?: { force?: boolean },
) {
  const lid = listingId?.trim();
  if (!lid) return url;
  try {
    const parsed = new URL(url);
    if (options?.force || !parsed.searchParams.get('lid')) {
      parsed.searchParams.set('lid', lid);
    }
    return normalizeFlipkartProductUrl(parsed.toString()) ?? parsed.toString();
  } catch {
    return url;
  }
}

export function flipkartPidFromUrl(url: string | null | undefined) {
  if (!url) return null;
  try {
    const pid = new URL(url).searchParams.get('pid');
    return pid && /^[A-Z0-9]{16}$/i.test(pid) ? pid.toUpperCase() : null;
  } catch {
    return null;
  }
}

export function flipkartLidFromUrl(url: string | null | undefined) {
  if (!url) return null;
  try {
    return new URL(url).searchParams.get('lid')?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Single entry point for every Manual SuperCoins / eligibility / pin stock PDP fetch.
 * Prefer productUrl, then raw url, then sourceShortUrl; always keep pid + stored lid.
 */
export function resolveFlipkartWatchPageUrl(input: {
  url?: string | null;
  productUrl?: string | null;
  sourceShortUrl?: string | null;
  productId?: string | null;
  listingId?: string | null;
}): string | null {
  const listingId = input.listingId?.trim() || null;
  const productId = input.productId?.trim().toUpperCase() || null;
  const candidates = [input.productUrl, input.url, input.sourceShortUrl]
    .map(value => (value || '').trim())
    .filter(Boolean);

  for (const candidate of candidates) {
    const normalized = normalizeFlipkartProductUrl(candidate) ?? candidate;
    const withLid = withFlipkartListingId(normalized, listingId, { force: Boolean(listingId) });
    if (normalizeFlipkartProductUrl(withLid) || withLid.includes('/p/')) {
      return withLid;
    }
  }

  if (productId && /^[A-Z0-9]{16}$/.test(productId)) {
    return flipkartCanonicalProductUrl(productId, listingId);
  }
  return null;
}

/** Check Flipkart / Deep / Minutes paste → same lid-preserving PDP URL. */
export function normalizePincodeStockProductUrl(raw: string) {
  return resolveFlipkartWatchPageUrl({
    url: raw,
    productId: flipkartPidFromUrl(raw),
    listingId: flipkartLidFromUrl(raw),
  });
}

/** Stub affiliate shells (/x/p/x, /a/p/i, /flipkart/p/item) — title is often "X Store Online". */
export function isStubFlipkartProductUrl(url: string | null | undefined) {
  if (!url) return true;
  try {
    const path = new URL(url).pathname.toLowerCase();
    return (
      path === '/x/p/x'
      || path === '/a/p/i'
      || path === '/flipkart/p/item'
      || /^\/[axi]\/p\/[axi]$/i.test(path)
    );
  } catch {
    return /\/x\/p\/x|\/a\/p\/i|\/flipkart\/p\/item/i.test(url);
  }
}

/**
 * Flipkart soft-block / traffic interstitial.
 * Do NOT scan the full body — every real PDP embeds
 * statusCodesConfig 429/503 title "Wow, looks like all of India is here!".
 * Only the document <title> (or a tiny interstitial shell) means a real block.
 */
export function isFlipkartTrafficBlockHtml(html: string | null | undefined) {
  const text = html || '';
  if (!text) return false;
  const docTitle = text.match(/<title>([^<]*)<\/title>/i)?.[1]?.trim() || '';
  if (/all of India is here/i.test(docTitle) || /^wow,?\s+looks like\b/i.test(docTitle)) {
    return true;
  }
  // Tiny JSON/HTML shells sometimes omit <title> but are only the interstitial.
  if (text.length < 8_000
    && (/all of India is here/i.test(text) || /wow,?\s+looks like\b/i.test(text))
    && !/"ppd"\s*:\s*\{|"@type"\s*:\s*"Product"/i.test(text)) {
    return true;
  }
  return false;
}

export function isStubFlipkartProductTitle(title: string | null | undefined) {
  const value = (title || '').trim();
  if (!value) return true;
  // page/fetch UI icon tokens leak via `"name":"ChevronRightIcon"` near `"@type":"Product"`.
  if (/Icon$/i.test(value)) return true;
  // Action / chrome labels often appear as JSON "title" before the real product name.
  if (/^(copy\s*link|share(\s*now)?|add\s+to\s+(cart|wishlist)|notify\s*me|buy\s*now|view\s+details|see\s+more|know\s+more|more\s+apps)$/i.test(value)) {
    return true;
  }
  // Share-sheet SocialApp titles (WhatsApp / More Apps / etc.) — not product names.
  if (/^(whatsapp|facebook|twitter|telegram|gmail|sms|email|pinterest|linkedin)$/i.test(value)) {
    return true;
  }
  // SEO / share shells (after cleanFlipkartProductTitle unwraps “Take a look at this …”)
  if (/\bOnline at Best Price On Flipkart\.com\b/i.test(value)) return true;
  if (/^Take a look at this\b/i.test(value)) return true;
  if (/^Buy at ₹/i.test(value)) return true;
  // Flipkart traffic / bot-check interstitial (often returned under load).
  if (/all of India is here/i.test(value)) return true;
  if (/^wow,?\s+looks like\b/i.test(value)) return true;
  // App install / experience prompts that leak as JSON titles.
  if (/use the app for the best experience/i.test(value)) return true;
  if (/^facebook messenger$/i.test(value)) return true;
  return /^(?:[AXI]|Item)\s+Store\s+Online\b/i.test(value)
    || /\bStore Online\s*-\s*Buy\b/i.test(value);
}

/** Prefer real product names over short UI chrome when ranking JSON "title" hits. */
export function scoreFlipkartProductTitle(title: string | null | undefined) {
  const value = (title || '').trim();
  if (!value || isStubFlipkartProductTitle(value)) return -1;
  let score = Math.min(value.length, 100);
  if (/\b(watch|watches|perfume|shoe|shoes|bag|racquet|jacket|shirt|saree|kurta|iphone|phone|mobile)\b/i.test(value)) {
    score += 40;
  }
  if (/\b(for\s+men|for\s+women|analog|digital|automatic|quartz)\b/i.test(value)) {
    score += 20;
  }
  if (/^[A-Z0-9]{10,}$/i.test(value)) score -= 30;
  return score;
}

/** Real PDP shell that usually carries the catalogue product name. */
export function flipkartCanonicalProductUrl(productId: string, listingId?: string | null) {
  const pid = productId.trim().toUpperCase();
  const url = new URL(`https://www.flipkart.com/product/p/itm${pid.toLowerCase()}`);
  url.searchParams.set('pid', pid);
  if (listingId) url.searchParams.set('lid', listingId);
  return url.toString();
}

export function cleanFlipkartProductTitle(raw: string | null | undefined) {
  if (!raw) return null;
  let title = raw
    .replace(/\\u0026/gi, '&')
    .replace(/\\u002f/gi, '/')
    .replace(/\\u20b9/gi, '₹')
    .replace(/&amp;/gi, '&')
    .replace(/&#x27;/gi, "'")
    .replace(/&#39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .replace(/\s*\|\s*Flipkart\.com.*$/i, '')
    .replace(/\s*-\s*Buy\s+.+$/i, '')
    .trim();
  // Share text: "Take a look at this <real title> on Flipkart" → keep the product name.
  const share = title.match(/^Take a look at this\s+(.+?)\s+on\s+Flipkart\.?$/i);
  if (share?.[1]) title = share[1].trim();
  title = title.slice(0, 300);
  return title || null;
}

export function pickFlipkartProductTitle(html: string, fallback?: string | null) {
  const jsonTitles = [...html.matchAll(/"title"\s*:\s*"([^"]{8,200})"/g)]
    .map((match) => match[1])
    .filter((value) => !/Icon$/i.test(value) && !/^Take a look at this\b/i.test(value))
    .map((value) => cleanFlipkartProductTitle(value))
    .filter((value): value is string => Boolean(value) && !isStubFlipkartProductTitle(value))
    .sort((a, b) => scoreFlipkartProductTitle(b) - scoreFlipkartProductTitle(a));
  const candidates: Array<string | null | undefined> = [
    html.match(/property="og:title"\s+content="([^"]+)"/i)?.[1],
    html.match(/content="([^"]+)"\s+property="og:title"/i)?.[1],
    html.match(/"productTitle"\s*:\s*"([^"]+)"/i)?.[1],
    // Common page/fetch product title nesting.
    html.match(/"titles"\s*:\s*\{[^}]{0,80}?"title"\s*:\s*"([^"]{8,200})"/i)?.[1],
    html.match(/"params"\s*:\s*\{[^}]{0,120}?"title"\s*:\s*"([^"]{8,200})"/i)?.[1],
    // page/fetch payloads use plain "title"; keep Product@name tight (≤120 chars) so icon tokens don't win.
    html.match(/"@type"\s*:\s*"Product"[^"]{0,120}?"name"\s*:\s*"([^"]+)"/i)?.[1],
    ...jsonTitles.slice(0, 8),
    html.match(/<title>(.*?)<\/title>/i)?.[1],
    fallback,
  ];
  let best: string | null = null;
  let bestScore = -1;
  for (const candidate of candidates) {
    const cleaned = cleanFlipkartProductTitle(candidate);
    if (!cleaned || isStubFlipkartProductTitle(cleaned)) continue;
    const score = scoreFlipkartProductTitle(cleaned);
    if (score > bestScore) {
      best = cleaned;
      bestScore = score;
    }
  }
  if (best) return best;
  const fallbackClean = cleanFlipkartProductTitle(fallback);
  return fallbackClean && !isStubFlipkartProductTitle(fallbackClean) ? fallbackClean : null;
}

/** Prefer slug PDP (+ lid when present) so title clicks land on the exact Flipkart listing. */
export function pickFlipkartProductPageUrl(html: string, productId: string, fallback?: string | null) {
  const pid = productId.trim().toUpperCase();
  if (!/^[A-Z0-9]{16}$/.test(pid)) return fallback ?? null;

  const lid = html.match(new RegExp(`lid=(LST${pid}[A-Z0-9]+)`, 'i'))?.[1]?.toUpperCase() ?? null;

  const pathMatches = [...html.matchAll(
    new RegExp(`"(?:https?:\\/\\/www\\.flipkart\\.com)?(\\/[^"]*?\\/p\\/itm[^"]*?[?&]pid=${pid}[^"]*)"`, 'gi'),
  )].map((match) => match[1].replace(/\\\//g, '/'));

  const absolute = pathMatches
    .map((path) => {
      try {
        const url = new URL(`https://www.flipkart.com${path.startsWith('/') ? path : `/${path}`}`);
        if (!url.pathname.includes('/p/itm')) return null;
        const listingId = lid || flipkartLidFromUrl(url.toString());
        url.search = '';
        url.searchParams.set('pid', pid);
        if (listingId) url.searchParams.set('lid', listingId);
        url.hash = '';
        return url.toString();
      } catch {
        return null;
      }
    })
    .filter((value): value is string => Boolean(value));

  const preferSlug = absolute.find((url) => {
    try {
      const path = new URL(url).pathname.toLowerCase();
      return !path.startsWith('/product/p/') && path.split('/').filter(Boolean).length >= 3;
    } catch {
      return false;
    }
  });
  if (preferSlug) return preferSlug;
  if (absolute[0]) return absolute[0];
  return flipkartCanonicalProductUrl(pid, lid) || fallback || null;
}
