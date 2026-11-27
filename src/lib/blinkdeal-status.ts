import type { BlinkDealProduct } from './blinkdeal';

export const BLINKDEAL_STATUS_SETTING_KEY = 'blinkdeal_status';

/** Reuse last gold catalogue for Top 10 if a fresh fetch fails (cart/Android writer). */
export const BLINKDEAL_PRODUCTS_MAX_AGE_MS = 30 * 60 * 1000;

export type BlinkDealAppStatus = {
  status: 'active' | 'inactive';
  /** When the current/last live window started (kept after it ends). */
  last_active: string | null;
  /** When the last live window ended; null while active. */
  last_ended_at: string | null;
  coupon_codes: string[];
  /** Last observed deal signature — used to avoid restart false alerts. */
  signature: string | null;
  /**
   * Gold-coin catalogue snapshot for Telegram Top 10 (written by Android/cart; notify must not hit Myntra).
   * Product-only refreshes must not trigger Telegram (see blinkDealStatusEqual).
   */
  products: BlinkDealProduct[];
  products_fetched_at: string | null;
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function parseBlinkDealStoredProduct(raw: unknown): BlinkDealProduct | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const productId = Number(row.productId);
  if (!Number.isFinite(productId)) return null;
  const productName = typeof row.productName === 'string' ? row.productName : '';
  if (!productName) return null;
  const productUrl = typeof row.productUrl === 'string' ? row.productUrl : '';
  if (!productUrl) return null;
  const sellingPrice = Number(row.sellingPrice);
  const couponPrice = Number(row.couponPrice);
  if (!Number.isFinite(sellingPrice) || !Number.isFinite(couponPrice)) return null;
  const couponCode = typeof row.couponCode === 'string' ? row.couponCode : '';
  return {
    productId,
    productName,
    brand: typeof row.brand === 'string' ? row.brand : null,
    productUrl,
    imageUrl: typeof row.imageUrl === 'string' ? row.imageUrl : null,
    weightGrams: isFiniteNumber(row.weightGrams) ? row.weightGrams : null,
    purityFineness: isFiniteNumber(row.purityFineness) ? row.purityFineness : null,
    purityLabel: typeof row.purityLabel === 'string' ? row.purityLabel : null,
    sellingPrice,
    couponPrice,
    couponCode,
    couponDiscount: isFiniteNumber(row.couponDiscount) ? row.couponDiscount : null,
    couponPercent: isFiniteNumber(row.couponPercent) ? row.couponPercent : null,
    available: typeof row.available === 'boolean' ? row.available : null,
    inventoryCount: isFiniteNumber(row.inventoryCount) ? row.inventoryCount : null,
    effectivePricePerFineGram: isFiniteNumber(row.effectivePricePerFineGram)
      ? row.effectivePricePerFineGram
      : null,
  };
}

export function emptyBlinkDealAppStatus(): BlinkDealAppStatus {
  return {
    status: 'inactive',
    last_active: null,
    last_ended_at: null,
    coupon_codes: [],
    signature: null,
    products: [],
    products_fetched_at: null,
  };
}

export function parseBlinkDealAppStatus(raw: string | null | undefined): BlinkDealAppStatus {
  if (!raw) return emptyBlinkDealAppStatus();
  try {
    const parsed = JSON.parse(raw) as Partial<BlinkDealAppStatus> & { status?: unknown };
    const status = parsed.status === 'active' ? 'active' : 'inactive';
    const products = Array.isArray(parsed.products)
      ? parsed.products
        .map((item) => parseBlinkDealStoredProduct(item))
        .filter((item): item is BlinkDealProduct => Boolean(item))
      : [];
    return {
      status,
      last_active: typeof parsed.last_active === 'string' ? parsed.last_active : null,
      last_ended_at: typeof parsed.last_ended_at === 'string' ? parsed.last_ended_at : null,
      coupon_codes: Array.isArray(parsed.coupon_codes)
        ? parsed.coupon_codes.filter((code): code is string => typeof code === 'string')
        : [],
      signature: typeof parsed.signature === 'string' ? parsed.signature : null,
      products,
      products_fetched_at: typeof parsed.products_fetched_at === 'string'
        ? parsed.products_fetched_at
        : null,
    };
  } catch {
    if (raw === 'active' || raw === 'inactive') {
      return { ...emptyBlinkDealAppStatus(), status: raw };
    }
    return emptyBlinkDealAppStatus();
  }
}

/**
 * Prefer a fresh gold fetch; otherwise reuse prior products if younger than 30 minutes.
 */
export function pickBlinkDealCatalogueProducts(input: {
  fetched: BlinkDealProduct[] | null | undefined;
  previous: BlinkDealAppStatus;
  now?: Date;
}): { products: BlinkDealProduct[]; products_fetched_at: string | null } {
  if (input.fetched && input.fetched.length > 0) {
    return {
      products: input.fetched,
      products_fetched_at: (input.now ?? new Date()).toISOString(),
    };
  }
  const priorProducts = input.previous.products || [];
  const priorAt = input.previous.products_fetched_at;
  if (priorProducts.length && priorAt) {
    const age = (input.now ?? new Date()).getTime() - Date.parse(priorAt);
    if (Number.isFinite(age) && age >= 0 && age < BLINKDEAL_PRODUCTS_MAX_AGE_MS) {
      return { products: priorProducts, products_fetched_at: priorAt };
    }
  }
  return { products: [], products_fetched_at: null };
}

export function nextBlinkDealAppStatus(
  previous: BlinkDealAppStatus | null | undefined,
  input: {
    active: boolean;
    couponCodes: string[];
    signature: string | null;
    at?: Date;
    /** When set, replaces catalogue snapshot; when omitted, prior products are preserved. */
    products?: BlinkDealProduct[];
    productsFetchedAt?: string | null;
  },
): BlinkDealAppStatus {
  const prior = previous ?? emptyBlinkDealAppStatus();
  const at = (input.at ?? new Date()).toISOString();
  const wasActive = prior.status === 'active';
  const isActive = input.active;
  const products = input.products !== undefined ? input.products : prior.products;
  const products_fetched_at = input.productsFetchedAt !== undefined
    ? input.productsFetchedAt
    : prior.products_fetched_at;

  if (!wasActive && isActive) {
    return {
      status: 'active',
      last_active: at,
      last_ended_at: null,
      coupon_codes: input.couponCodes,
      signature: input.signature,
      products,
      products_fetched_at,
    };
  }

  if (wasActive && isActive) {
    return {
      status: 'active',
      last_active: prior.last_active ?? at,
      last_ended_at: null,
      coupon_codes: input.couponCodes,
      signature: input.signature,
      products,
      products_fetched_at,
    };
  }

  if (wasActive && !isActive) {
    return {
      status: 'inactive',
      last_active: prior.last_active,
      last_ended_at: at,
      coupon_codes: input.couponCodes,
      signature: input.signature,
      products,
      products_fetched_at,
    };
  }

  return {
    status: 'inactive',
    last_active: prior.last_active,
    last_ended_at: prior.last_ended_at,
    coupon_codes: input.couponCodes,
    signature: input.signature,
    products,
    products_fetched_at,
  };
}

export async function getBlinkDealAppStatus(): Promise<BlinkDealAppStatus> {
  const { db } = await import('./db');
  const result = await db.query<{ value: string }>(
    `SELECT value FROM app_settings WHERE key = $1 LIMIT 1`,
    [BLINKDEAL_STATUS_SETTING_KEY],
  );
  return parseBlinkDealAppStatus(result.rows[0]?.value);
}

export async function setBlinkDealAppStatus(state: BlinkDealAppStatus): Promise<BlinkDealAppStatus> {
  const { db } = await import('./db');
  await db.query(
    `INSERT INTO app_settings(key, value, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [BLINKDEAL_STATUS_SETTING_KEY, JSON.stringify(state)],
  );
  return state;
}
