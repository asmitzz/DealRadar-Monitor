export type SuperCoinEvidence = {
  path: string;
  text: string;
  coinAmount: number | null;
  explicitPercentage: number | null;
  context: Record<string, string | number | boolean | null>;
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

/** Prefer loot banner text; fall back to Plus cashback. */
export function matchSuperCoinBanner(text: string) {
  return text.match(lootBannerPattern) ?? text.match(plusCashbackPattern);
}

export function parseSuperCoinText(text: string) {
  const amount = matchSuperCoinBanner(text);
  const percentage = text.match(percentPattern);
  return {
    coinAmount: amount ? Number(amount[1].replaceAll(',', '')) : null,
    explicitPercentage: percentage ? Number(percentage[1]) : null,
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

const productPricePattern = /"@type"\s*:\s*"Product"[\s\S]{0,8000}?"price"\s*:\s*"?(\d+(?:\.\d+)?)"?/i;
const sellingPricePattern = /"ppd"\s*:\s*\{[^}]{0,240}?"finalPrice"\s*:\s*(\d+)/;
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
    /Sold by\s+([^<"\\]{2,80})/i,
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    const seller = cleanProductPageSeller(match?.[1]);
    if (seller) return seller;
  }
  return null;
}

export function readProductHtmlOffer(html: string) {
  const parsed = parseSuperCoinText(html);
  const priceMatch = html.match(productPricePattern) ?? html.match(sellingPricePattern);
  const banner = matchSuperCoinBanner(html);
  const loggedIn = html.includes('"isLoggedIn":true');
  return {
    loggedIn,
    session: loggedIn ? 'in' as const : html.includes('"isLoggedIn":false') ? 'out' as const : 'unknown' as const,
    coinAmount: parsed.coinAmount,
    bannerText: banner ? banner[0] : null,
    price: priceMatch ? Number(priceMatch[1]) : null,
    imageUrl: readProductImageUrl(html),
    seller: readProductPageSeller(html),
  };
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

export function isStubFlipkartProductTitle(title: string | null | undefined) {
  const value = (title || '').trim();
  if (!value) return true;
  return /^(?:[AXI]|Item)\s+Store\s+Online\b/i.test(value)
    || /\bStore Online\s*-\s*Buy\b/i.test(value);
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
  const title = raw
    .replace(/&amp;/gi, '&')
    .replace(/&#x27;/gi, "'")
    .replace(/&#39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .replace(/\s*\|\s*Flipkart\.com.*$/i, '')
    .replace(/\s*-\s*Buy\s+.+$/i, '')
    .trim()
    .slice(0, 300);
  return title || null;
}

export function pickFlipkartProductTitle(html: string, fallback?: string | null) {
  const candidates: Array<string | null | undefined> = [
    html.match(/property="og:title"\s+content="([^"]+)"/i)?.[1],
    html.match(/content="([^"]+)"\s+property="og:title"/i)?.[1],
    html.match(/"@type"\s*:\s*"Product"[^]*?"name"\s*:\s*"([^"]+)"/i)?.[1],
    html.match(/"productTitle"\s*:\s*"([^"]+)"/i)?.[1],
    html.match(/<title>(.*?)<\/title>/i)?.[1],
    fallback,
  ];
  for (const candidate of candidates) {
    const cleaned = cleanFlipkartProductTitle(candidate);
    if (cleaned && !isStubFlipkartProductTitle(cleaned)) return cleaned;
  }
  const fallbackClean = cleanFlipkartProductTitle(fallback);
  return fallbackClean && !isStubFlipkartProductTitle(fallbackClean) ? fallbackClean : null;
}
