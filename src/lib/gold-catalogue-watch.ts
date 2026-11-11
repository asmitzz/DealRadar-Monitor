import type { GoldCatalogueCoupon } from './instamart-coupons';

export type GoldCatalogueSort = 'price-asc' | 'price-desc' | 'rate-asc' | 'rate-desc';
export type GoldCatalogueStockFilter = 'all' | 'in_stock' | 'out_of_stock';
export type { GoldCatalogueCoupon };

export type GoldCatalogueItem = {
  id: string;
  productId: string;
  site: string;
  siteLabel: string;
  title: string;
  brand: string | null;
  url: string;
  image?: string | null;
  price: number | null;
  mrp: number | null;
  discountPct?: number | null;
  weightGrams: number | null;
  ratePerGram: number | null;
  purity: string | null;
  stockStatus: string;
  deliveryStatus: string | null;
  isDeal: boolean;
  failed?: boolean;
  error?: string | null;
  observedAt: string | null;
  detailChecked?: boolean;
  /** Best applicable Instamart coupon (highest net saving). */
  coupon?: GoldCatalogueCoupon | null;
  /** Payable amount after best coupon + fee, when known. */
  payablePrice?: number | null;
};

export type GoldCatalogueCoverage = {
  total: number;
  checked: number;
  failed: number;
  deals: number;
  inStock: number;
};

export type GoldCatalogueSettings = {
  maxRatePerGram: number;
  referenceRatePerGram: number;
};

export type GoldCatalogueLaneName = 'myntra' | 'blinkit' | 'zepto' | 'instamart' | 'flipkart' | 'amazon';

export const GOLD_CATALOGUE_LANES: GoldCatalogueLaneName[] = ['myntra', 'blinkit', 'zepto', 'instamart', 'flipkart', 'amazon'];

/** Shared Scan/Stop group for small quick-commerce catalogues. */
export const QC_LANES: GoldCatalogueLaneName[] = ['blinkit', 'zepto', 'instamart'];

/** Large catalogues with their own Scan/Stop controls. */
export const INDEPENDENT_LANES: GoldCatalogueLaneName[] = ['myntra', 'flipkart', 'amazon'];

export const LANE_SITES: Record<GoldCatalogueLaneName, string[]> = {
  myntra: ['myntra'],
  blinkit: ['blinkit'],
  zepto: ['zepto'],
  instamart: ['instamart'],
  flipkart: ['flipkart'],
  amazon: ['amazon', 'amazon_in'],
};

export function isIndependentLane(lane: GoldCatalogueLaneName) {
  return INDEPENDENT_LANES.includes(lane);
}

export function isQcLane(lane: GoldCatalogueLaneName) {
  return QC_LANES.includes(lane);
}

export function itemMatchesLane(item: { site: string }, lane: GoldCatalogueLaneName) {
  return LANE_SITES[lane].includes(item.site);
}

export type GoldCatalogueLane = {
  status?: 'idle' | 'running' | 'complete' | 'failed' | 'waiting';
  message?: string | null;
  nextRunAt?: string | null;
  coverage?: GoldCatalogueCoverage;
  waitSeconds?: number;
  items?: GoldCatalogueItem[];
  enabled?: boolean;
};

export type GoldCatalogueLive = {
  status?: 'running' | 'complete' | 'failed' | 'waiting';
  checkedAt?: string;
  message?: string | null;
  nextRunAt?: string | null;
  coverage?: GoldCatalogueCoverage;
  items?: GoldCatalogueItem[];
  lanes?: Partial<Record<GoldCatalogueLaneName, GoldCatalogueLane>>;
};

export type GoldCatalogueControls = {
  enabled?: Partial<Record<GoldCatalogueLaneName, boolean>>;
};

export type GoldCatalogueSnapshot = {
  status?: 'not_started' | 'running' | 'complete' | 'failed' | 'waiting';
  checkedAt?: string;
  sourceFile?: string;
  pincode?: string;
  location?: string;
  settings?: GoldCatalogueSettings;
  message?: string | null;
  coverage?: GoldCatalogueCoverage;
  items?: GoldCatalogueItem[];
  publishedItems?: GoldCatalogueItem[];
  publishedCoverage?: GoldCatalogueCoverage;
  lanes?: Partial<Record<GoldCatalogueLaneName, GoldCatalogueLane>>;
  controls?: GoldCatalogueControls;
  live?: GoldCatalogueLive | null;
  error?: string;
};

export const DEFAULT_GOLD_CATALOGUE_SETTINGS: GoldCatalogueSettings = {
  maxRatePerGram: 12_000,
  referenceRatePerGram: 11_000,
};

export const SITE_LABELS: Record<string, string> = {
  flipkart: 'Flipkart',
  amazon: 'Amazon',
  amazon_in: 'Amazon',
  myntra: 'Myntra',
  blinkit: 'Blinkit',
  zepto: 'Zepto',
  instamart: 'Instamart',
};

export function siteLabel(site: string) {
  return SITE_LABELS[site] ?? site;
}

/** Milligram coin sizes sometimes appear in titles as grams ("500 g" → 500 mg). */
const COMMON_MG_AS_G = new Set([50, 100, 200, 250, 500, 750, 1000]);
const MIN_PLAUSIBLE_RATE_PER_GRAM = 4_000;

export function sanitizeGoldWeight(weightGrams: number | null | undefined, price: number | null | undefined) {
  if (weightGrams == null || weightGrams <= 0) return null;
  if (price == null || price <= 0) return weightGrams;
  const rate = price / weightGrams;
  if (rate >= MIN_PLAUSIBLE_RATE_PER_GRAM) return weightGrams;
  if (!COMMON_MG_AS_G.has(weightGrams)) return weightGrams;
  const asGrams = weightGrams / 1000;
  if (asGrams > 0 && price / asGrams >= MIN_PLAUSIBLE_RATE_PER_GRAM) return asGrams;
  return weightGrams;
}

/** Prefer in-progress live rows over published ones so the main grid picks up images mid-scan. */
export function mergeLiveItems(items: GoldCatalogueItem[], liveItems: GoldCatalogueItem[] | undefined): GoldCatalogueItem[] {
  if (!liveItems?.length) return items;
  const byId = new Map(items.map(item => [item.id, item]));
  for (const live of liveItems) {
    const previous = byId.get(live.id);
    byId.set(live.id, previous
      ? {
          ...previous,
          ...live,
          image: live.image ?? previous.image ?? null,
          mrp: live.mrp ?? previous.mrp ?? null,
          discountPct: live.discountPct ?? previous.discountPct ?? null,
        }
      : live);
  }
  return [...byId.values()];
}

export function recomputeDeals(items: GoldCatalogueItem[], maxRatePerGram: number): GoldCatalogueItem[] {
  return items.map(item => {
    const payable = item.payablePrice ?? item.coupon?.price ?? item.price;
    const weightGrams = sanitizeGoldWeight(item.weightGrams, payable);
    const ratePerGram = payable != null && weightGrams != null && weightGrams > 0
      ? Math.round((payable / weightGrams) * 100) / 100
      : null;
    return {
      ...item,
      weightGrams,
      ratePerGram,
      payablePrice: payable,
      isDeal: ratePerGram != null && ratePerGram <= maxRatePerGram,
    };
  });
}

export function filterAndSortItems(
  items: GoldCatalogueItem[],
  options: {
    brands?: string[];
    stock?: GoldCatalogueStockFilter;
    dealsOnly?: boolean;
    sort?: GoldCatalogueSort;
  },
) {
  const brands = new Set((options.brands ?? []).map(value => value.toLowerCase()));
  const stock = options.stock ?? 'all';
  const sort = options.sort ?? 'rate-asc';
  let rows = items.filter(item => {
    if (brands.size && !brands.has((item.brand ?? '').toLowerCase())) return false;
    if (options.dealsOnly && !item.isDeal) return false;
    if (stock === 'in_stock' && item.stockStatus !== 'in_stock') return false;
    if (stock === 'out_of_stock' && item.stockStatus !== 'out_of_stock') return false;
    return true;
  });
  rows = [...rows].sort((left, right) => {
    if (sort === 'price-asc' || sort === 'price-desc') {
      const a = left.payablePrice ?? left.price ?? Number.POSITIVE_INFINITY;
      const b = right.payablePrice ?? right.price ?? Number.POSITIVE_INFINITY;
      return sort === 'price-asc' ? a - b : b - a;
    }
    const a = left.ratePerGram ?? Number.POSITIVE_INFINITY;
    const b = right.ratePerGram ?? Number.POSITIVE_INFINITY;
    return sort === 'rate-asc' ? a - b : b - a;
  });
  return rows;
}
