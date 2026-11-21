import { createHash } from 'node:crypto';
import { z } from 'zod';

const inventorySchema = z.object({ inventory: z.number().optional(), available: z.boolean().optional() }).passthrough();
const couponSchema = z.object({
  couponDiscount: z.number().optional(),
  couponDescription: z.object({ couponCode: z.string().optional(), bestPrice: z.number().optional() }).passthrough().optional(),
}).passthrough();
const productSchema = z.object({
  productId: z.union([z.number(), z.string()]).transform(Number), product: z.string().optional(), productName: z.string().optional(),
  additionalInfo: z.string().optional(), brand: z.string().optional(), price: z.number(), landingPageUrl: z.string(), searchImage: z.string().optional(),
  inventoryInfo: z.array(inventorySchema).optional(), couponData: couponSchema.optional(),
}).passthrough();

export type BlinkDealProduct = {
  productId: number; productName: string; brand: string | null; productUrl: string; imageUrl: string | null;
  weightGrams: number | null; purityFineness: number | null; purityLabel: string | null; sellingPrice: number;
  couponPrice: number; couponCode: string; couponDiscount: number | null; couponPercent: number | null;
  available: boolean | null; inventoryCount: number | null; effectivePricePerFineGram: number | null;
};
export type BlinkDealSnapshot = { active: boolean; couponCodes: string[]; products: BlinkDealProduct[]; signature: string };

/** Any Myntra gold listing coupon at or above this discount is alert-worthy (not only BLINKDEAL*). */
export const MIN_GOLD_COUPON_PERCENT = 2;

/** Flat / new-account coupons that look like % off on cheap SKUs but are not gold deals. */
export const EXCLUDED_GOLD_COUPON_CODES = new Set([
  'MYNTRA300',
]);

type CouponFact = { code: string; percent: number | null };
export const isBlinkDealCode = (value: unknown) => typeof value === 'string' && /^BLINKDEAL\d*$/i.test(value.trim());
export function isExcludedGoldCouponCode(value: unknown) {
  return typeof value === 'string' && EXCLUDED_GOLD_COUPON_CODES.has(value.trim().toUpperCase());
}
export function isQualifyingGoldCouponPercent(percent: number | null | undefined) {
  return percent != null && Number.isFinite(percent) && percent >= MIN_GOLD_COUPON_PERCENT;
}
function snapshotSignature(facts: CouponFact[]) {
  const normalized = facts.map(fact => [fact.code, fact.percent]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

/**
 * Cart-only monitor: keep BLINKDEAL* codes and recompute signature from that set
 * so unrelated ≥2% gold coupons cannot churn signature / false "changed".
 */
export function blinkDealCodesOnlySnapshot(snapshot: BlinkDealSnapshot): BlinkDealSnapshot {
  const facts = [...new Map(
    snapshot.couponCodes
      .filter((code) => isBlinkDealCode(code))
      .map((code) => {
        const normalized = code.trim().toUpperCase();
        return [normalized, { code: normalized, percent: null as number | null }] as const;
      }),
  ).values()].sort((a, b) => a.code.localeCompare(b.code));
  return {
    ...snapshot,
    active: facts.length > 0,
    couponCodes: facts.map((fact) => fact.code),
    signature: snapshotSignature(facts),
  };
}

export function extractMyxPayload(html: string): unknown {
  const marker = 'window.__myx ='; const markerIndex = html.indexOf(marker);
  if (markerIndex < 0) throw new Error('Myntra public page did not include the expected window.__myx payload.');
  const start = html.indexOf('{', markerIndex + marker.length); if (start < 0) throw new Error('Myntra payload was malformed.');
  let depth = 0, inString = false, escaped = false;
  for (let index = start; index < html.length; index++) {
    const char = html[index];
    if (inString) { if (escaped) escaped = false; else if (char === '\\') escaped = true; else if (char === '"') inString = false; continue; }
    if (char === '"') inString = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return JSON.parse(html.slice(start, index + 1));
  }
  throw new Error('Myntra payload ended before its JSON object was complete.');
}

function weightFrom(text: string): number | null {
  const values = [...text.matchAll(/(?:^|[^\d.])(\d+(?:\.\d+)?)\s*(?:g|gm|gms|gram|grams)\b/gi)].map(match => Number(match[1])).filter(value => value > 0 && value <= 100);
  return values.length ? values[values.length - 1] : null;
}
function purityFrom(text: string): { fineness: number | null; label: string | null } {
  const explicit = text.match(/\b(999(?:\.9)?|995|916)\b/); if (explicit) return { fineness: Number(explicit[1]) / 1000, label: explicit[1] };
  const karat = text.match(/\b(24|22|18)\s*(?:k|kt|karat)\b/i); if (karat) return { fineness: Number(karat[1]) / 24, label: `${karat[1]}K` };
  return { fineness: null, label: null };
}
const money = (value: number) => Math.round(value * 100) / 100;

export function parseBlinkDealHtml(html: string): BlinkDealSnapshot {
  const payload = extractMyxPayload(html) as { searchData?: { results?: { products?: unknown[] } } };
  const rawProducts = payload.searchData?.results?.products;
  if (!Array.isArray(rawProducts)) throw new Error('Myntra public payload did not contain listing products.');
  const products = rawProducts.flatMap(raw => {
    const parsed = productSchema.safeParse(raw); if (!parsed.success) return [];
    const item = parsed.data; const code = item.couponData?.couponDescription?.couponCode?.trim().toUpperCase();
    const couponPrice = item.couponData?.couponDescription?.bestPrice;
    if (!code || isExcludedGoldCouponCode(code) || typeof couponPrice !== 'number' || couponPrice <= 0 || item.price <= 0) return [];
    const couponPercent = money(((item.price - couponPrice) / item.price) * 100);
    if (!isQualifyingGoldCouponPercent(couponPercent)) return [];
    const name = item.productName ?? item.product ?? item.additionalInfo ?? `Myntra product ${item.productId}`;
    const evidence = `${name} ${item.additionalInfo ?? ''}`; const weight = weightFrom(evidence); const purity = purityFrom(evidence);
    const inventories = item.inventoryInfo ?? []; const available = inventories.length ? inventories.some(value => value.available === true && (value.inventory ?? 1) > 0) : null;
    const inventoryCount = inventories.some(value => typeof value.inventory === 'number') ? inventories.reduce((sum, value) => sum + (value.inventory ?? 0), 0) : null;
    const fineGrams = weight && purity.fineness ? weight * purity.fineness : null;
    return [{ productId: item.productId, productName: name, brand: item.brand ?? null, productUrl: new URL(item.landingPageUrl, 'https://www.myntra.com/').toString(), imageUrl: item.searchImage?.replace(/^http:/, 'https:') ?? null, weightGrams: weight, purityFineness: purity.fineness, purityLabel: purity.label, sellingPrice: item.price, couponPrice, couponCode: code, couponDiscount: item.couponData?.couponDiscount ?? money(item.price - couponPrice), couponPercent, available, inventoryCount, effectivePricePerFineGram: fineGrams ? money(couponPrice / fineGrams) : null } satisfies BlinkDealProduct];
  }).sort((a, b) => (a.effectivePricePerFineGram ?? Number.MAX_VALUE) - (b.effectivePricePerFineGram ?? Number.MAX_VALUE));
  const couponCodes = [...new Set(products.map(product => product.couponCode))].sort();
  const facts = couponCodes.map(code => {
    const percentages = products.filter(product => product.couponCode === code && product.couponPercent !== null).map(product => product.couponPercent as number).sort((a, b) => a - b);
    return { code, percent: percentages.length ? money(percentages[Math.floor(percentages.length / 2)]) : null };
  });
  const signature = snapshotSignature(facts);
  return { active: products.length > 0, couponCodes, products, signature };
}

const cartCouponSchema = z.object({
  code: z.string(), description: z.string().optional(), status: z.string().optional(),
  discountUnits: z.array(z.object({ unit: z.string(), value: z.number() }).passthrough()).optional(),
}).passthrough();

function couponPercent(coupon: z.infer<typeof cartCouponSchema>): number | null {
  const unit = coupon.discountUnits?.find(item => /PERCENT/i.test(item.unit));
  if (unit && unit.value > 0) return unit.value;
  const described = coupon.description?.match(/(\d+(?:\.\d+)?)\s*%/);
  return described ? Number(described[1]) : null;
}

/** Parses the anonymous-cart response supplied by Myntra. Disabled/potential coupons are evidence, not activation. */
export function parseBlinkDealCartResponse(input: unknown): BlinkDealSnapshot {
  const payload = z.object({
    applicableCoupons: z.array(cartCouponSchema).optional().default([]),
    coupons: z.array(cartCouponSchema).optional().default([]),
    potentialCoupons: z.array(cartCouponSchema).optional().default([]),
  }).passthrough().parse(input);
  const isLiveCoupon = (coupon: z.infer<typeof cartCouponSchema>) =>
    !coupon.status || !/ERROR|DISABLED|EXPIRED|INVALID/i.test(coupon.status);
  // Same status gate for applicableCoupons + coupons — ERROR in either array must not activate.
  const applicable = [
    ...payload.applicableCoupons.filter(isLiveCoupon),
    ...payload.coupons.filter((coupon) => Boolean(coupon.status) && isLiveCoupon(coupon)),
  ];
  const facts = [...new Map(applicable.map(coupon => {
    const code = coupon.code.trim().toUpperCase();
    const percent = couponPercent(coupon);
    return [code, { code, percent }];
  })).values()]
    .filter(fact => !isExcludedGoldCouponCode(fact.code))
    .filter(fact => isQualifyingGoldCouponPercent(fact.percent) || isBlinkDealCode(fact.code))
    .sort((a, b) => a.code.localeCompare(b.code));
  return { active: facts.length > 0, couponCodes: facts.map(fact => fact.code), products: [], signature: snapshotSignature(facts) };
}

export function mergeBlinkDealSnapshots(catalogue: BlinkDealSnapshot, cart: BlinkDealSnapshot): BlinkDealSnapshot {
  if (!cart.active) return catalogue;
  // Cart confirms live coupons; keep all catalogue SKUs that already cleared the ≥2% gold filter.
  const codes = [...new Set([...cart.couponCodes, ...catalogue.couponCodes])].sort();
  const facts = codes.map(code => {
    const products = catalogue.products.filter(product => product.couponCode === code && product.couponPercent !== null);
    const percentages = products.map(product => product.couponPercent as number).sort((a, b) => a - b);
    return { code, percent: percentages.length ? money(percentages[Math.floor(percentages.length / 2)]) : null };
  });
  return {
    active: true,
    couponCodes: codes,
    products: catalogue.products,
    signature: snapshotSignature(facts),
  };
}

export type BlinkDealTransition = 'activated' | 'changed' | 'expired' | null;
export function detectBlinkDealTransition(previous: { status: string; signature: string | null }, current: BlinkDealSnapshot): BlinkDealTransition {
  const wasActive = previous.status === 'active';
  if (!wasActive && current.active) return 'activated';
  if (wasActive && !current.active) return 'expired';
  if (wasActive && current.active && previous.signature !== current.signature) return 'changed';
  return null;
}
