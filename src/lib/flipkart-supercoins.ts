export type SuperCoinEvidence = {
  path: string;
  text: string;
  coinAmount: number | null;
  explicitPercentage: number | null;
  context: Record<string, string | number | boolean | null>;
};

const coinPattern = /(\d[\d,]*)\s*SuperCoins?\s+cashback\s+on\s+this\s+product/i;
const percentPattern = /(\d+(?:\.\d+)?)\s*%[^.]{0,80}(?:SuperCoins?|coins?\s*back|cashback)/i;

export function parseSuperCoinText(text: string) {
  const amount = text.match(coinPattern);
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

export function readProductHtmlOffer(html: string) {
  const parsed = parseSuperCoinText(html);
  const priceMatch = html.match(productPricePattern) ?? html.match(sellingPricePattern);
  const banner = html.match(coinPattern);
  const loggedIn = html.includes('"isLoggedIn":true');
  return {
    loggedIn,
    session: loggedIn ? 'in' as const : html.includes('"isLoggedIn":false') ? 'out' as const : 'unknown' as const,
    coinAmount: parsed.coinAmount,
    bannerText: banner ? banner[0] : null,
    price: priceMatch ? Number(priceMatch[1]) : null,
  };
}

export function normalizeFlipkartProductUrl(value: string, base = 'https://www.flipkart.com') {
  try {
    const url = new URL(value, base);
    if (!['flipkart.com', 'www.flipkart.com'].includes(url.hostname) || !url.pathname.includes('/p/')) return null;
    const normalized = new URL(`https://www.flipkart.com${url.pathname}`);
    const pid = url.searchParams.get('pid');
    if (pid) normalized.searchParams.set('pid', pid);
    return normalized.toString();
  } catch {
    return null;
  }
}
