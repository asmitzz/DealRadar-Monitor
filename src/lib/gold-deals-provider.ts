import { z } from 'zod';
import { getEnv } from './env';

export const goldDealSorts = ['price', 'rate', 'weight', 'discount', 'newest'] as const;
export const goldDealOrders = ['asc', 'desc'] as const;
export const goldDealSites = ['flipkart', 'amazon_in', 'tatacliq', 'myntra', 'ajio', 'blinkit', 'instamart', 'zepto', 'shopsy'] as const;

export type GoldDealSort = typeof goldDealSorts[number];
export type GoldDealOrder = typeof goldDealOrders[number];
export type GoldDealSite = typeof goldDealSites[number];

const itemSchema = z.object({
  id: z.string().min(1),
  siteId: z.string().min(1),
  siteName: z.string().min(1),
  skuId: z.union([z.string(), z.number()]),
  title: z.string().min(1),
  brand: z.string().nullable().optional(),
  metal: z.string().default('gold'),
  url: z.string().url(),
  image: z.string().url().nullable().optional(),
  price: z.number().finite().nonnegative(),
  mrp: z.number().finite().nonnegative().nullable().optional(),
  discountPct: z.number().finite().nullable().optional(),
  weightG: z.number().finite().positive().nullable().optional(),
  fineness: z.number().finite().positive().nullable().optional(),
  karat: z.number().finite().positive().nullable().optional(),
  purity: z.string().nullable().optional(),
  finenessLabel: z.string().nullable().optional(),
  pureGrams: z.number().finite().positive().nullable().optional(),
  ratePerPureGram: z.number().finite().positive().nullable().optional(),
  ratePerGram: z.number().finite().positive().nullable().optional(),
  firstSeenAt: z.number().finite().nullable().optional(),
  updatedAt: z.number().finite().nullable().optional(),
  priceAsOf: z.number().finite().nullable().optional(),
  netPrice: z.number().finite().nonnegative().nullable().optional(),
  netRatePerGram: z.number().finite().positive().nullable().optional(),
  netRatePerPureGram: z.number().finite().positive().nullable().optional(),
  netWipedOut: z.boolean().optional(),
  coupon: z.object({
    code: z.string().nullable().optional(),
    label: z.string().nullable().optional(),
    saving: z.number().finite().nonnegative().nullable().optional(),
    netSaving: z.number().finite().nullable().optional(),
    fee: z.number().finite().nonnegative().nullable().optional(),
    price: z.number().finite().nonnegative().nullable().optional(),
    kind: z.string().nullable().optional(),
    value: z.number().finite().nullable().optional(),
    maxOff: z.number().finite().nullable().optional(),
    minPrice: z.number().finite().nullable().optional(),
    note: z.string().nullable().optional(),
    endsAt: z.number().finite().nullable().optional(),
  }).passthrough().nullable().optional(),
  affiliateUrl: z.string().url().nullable().optional(),
  affiliated: z.boolean().optional(),
}).passthrough();

const responseSchema = z.object({
  metal: z.string(),
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  items: z.array(itemSchema),
  reference: z.object({
    goldPerPureGram: z.number().finite().positive().nullable().optional(),
    setAt: z.number().finite().nullable().optional(), source: z.string().nullable().optional(),
  }).passthrough().nullable().optional(),
}).passthrough();

export type GoldDeal = z.infer<typeof itemSchema>;
export type GoldDealsResponse = z.infer<typeof responseSchema>;

export async function fetchGoldDeals(
  input: { sort: GoldDealSort; order: GoldDealOrder; limit: number; offset: number; sites: GoldDealSite[] },
  fetcher: typeof fetch = fetch,
): Promise<GoldDealsResponse> {
  const env = getEnv();
  const url = new URL('/api/deals', env.GOLD_DEALS_API_URL);
  url.searchParams.set('sort', input.sort);
  url.searchParams.set('order', input.order);
  url.searchParams.set('limit', String(input.limit));
  url.searchParams.set('offset', String(input.offset));
  input.sites.forEach(site => url.searchParams.append('site', site));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.GOLD_DEALS_TIMEOUT_MS);
  try {
    const response = await fetcher(url, {
      headers: { accept: 'application/json' },
      signal: controller.signal,
      cache: 'no-store',
    });
    if (!response.ok) throw new Error(`Gold deals service returned HTTP ${response.status}.`);
    return responseSchema.parse(await response.json());
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error(`Gold deals request timed out after ${env.GOLD_DEALS_TIMEOUT_MS / 1000} seconds.`);
    }
    if (error instanceof z.ZodError) throw new Error('Gold deals service returned an unsupported response.');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
