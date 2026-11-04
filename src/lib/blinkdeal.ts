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

type CouponFact = { code: string; percent: number | null };
const blinkDealCode = (value: unknown) => typeof value === 'string' && /^BLINKDEAL\d*$/i.test(value.trim());
function snapshotSignature(facts: CouponFact[]) {
  const normalized = facts.map(fact => [fact.code, fact.percent]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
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
    if (!code || !/^BLINKDEAL\d*$/i.test(code) || typeof couponPrice !== 'number' || couponPrice <= 0) return [];
    const name = item.productName ?? item.product ?? item.additionalInfo ?? `Myntra product ${item.productId}`;
    const evidence = `${name} ${item.additionalInfo ?? ''}`; const weight = weightFrom(evidence); const purity = purityFrom(evidence);
    const inventories = item.inventoryInfo ?? []; const available = inventories.length ? inventories.some(value => value.available === true && (value.inventory ?? 1) > 0) : null;
    const inventoryCount = inventories.some(value => typeof value.inventory === 'number') ? inventories.reduce((sum, value) => sum + (value.inventory ?? 0), 0) : null;
    const fineGrams = weight && purity.fineness ? weight * purity.fineness : null;
    return [{ productId: item.productId, productName: name, brand: item.brand ?? null, productUrl: new URL(item.landingPageUrl, 'https://www.myntra.com/').toString(), imageUrl: item.searchImage?.replace(/^http:/, 'https:') ?? null, weightGrams: weight, purityFineness: purity.fineness, purityLabel: purity.label, sellingPrice: item.price, couponPrice, couponCode: code, couponDiscount: item.couponData?.couponDiscount ?? money(item.price - couponPrice), couponPercent: item.price > 0 ? money(((item.price - couponPrice) / item.price) * 100) : null, available, inventoryCount, effectivePricePerFineGram: fineGrams ? money(couponPrice / fineGrams) : null } satisfies BlinkDealProduct];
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
  const applicable = [...payload.applicableCoupons, ...payload.coupons.filter(coupon => coupon.status && !/ERROR|DISABLED|EXPIRED|INVALID/i.test(coupon.status))]
    .filter(coupon => blinkDealCode(coupon.code));
  const facts = [...new Map(applicable.map(coupon => {
    const code = coupon.code.trim().toUpperCase();
    return [code, { code, percent: couponPercent(coupon) }];
  })).values()].sort((a, b) => a.code.localeCompare(b.code));
  return { active: facts.length > 0, couponCodes: facts.map(fact => fact.code), products: [], signature: snapshotSignature(facts) };
}

export function mergeBlinkDealSnapshots(catalogue: BlinkDealSnapshot, cart: BlinkDealSnapshot): BlinkDealSnapshot {
  if (!cart.active) return catalogue;
  const products = catalogue.products.filter(product => cart.couponCodes.includes(product.couponCode));
  return { ...cart, products: products.length ? products : catalogue.products };
}

export type BlinkDealTransition = 'activated' | 'changed' | 'expired' | null;
export function detectBlinkDealTransition(previous: { status: string; signature: string | null }, current: BlinkDealSnapshot): BlinkDealTransition {
  const wasActive = previous.status === 'active';
  if (!wasActive && current.active) return 'activated';
  if (wasActive && !current.active) return 'expired';
  if (wasActive && current.active && previous.signature !== current.signature) return 'changed';
  return null;
}
