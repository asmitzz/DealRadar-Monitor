import { z } from 'zod';
import { getEnv } from './env';

const optionalNumber = z.number().finite().nullable().optional();
const itemSchema = z.object({
  productId: z.union([z.string(), z.number()]),
  title: z.string().min(1),
  imageUrl: z.string().url().nullable().optional(),
  url: z.string().url(),
  category: z.string().min(1),
  mrp: optionalNumber,
  price: optionalNumber,
  priceAt: z.string().nullable().optional(),
  offersAt: z.string().nullable().optional(),
  offer: z.object({
    effective: optionalNumber,
    supercoinDiscount: optionalNumber,
    coinsUsed: z.number().int().nonnegative().nullable().optional(),
    coinsNeeded: z.number().int().nonnegative().nullable().optional(),
    supercoinLabel: z.string().nullable().optional(),
  }).passthrough().nullable().optional(),
  stock: z.object({ status: z.string().optional() }).passthrough().nullable().optional(),
}).passthrough();

const responseSchema = z.object({ items: z.array(itemSchema) }).passthrough();
export type WealthyDimesDeal = {
  productId: string; category: string; title: string; productUrl: string; imageUrl: string | null;
  mrp: number | null; listedPrice: number | null; effectivePrice: number | null; supercoinDiscount: number | null;
  coinsUsed: number | null; coinsNeeded: number | null; supercoinLabel: string | null; stockStatus: string | null;
  offerObservedAt: string | null;
};
const validDate = (value: string | null | undefined) => value && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null;
const positiveOrNull = (value: number | null | undefined) => value != null && value > 0 ? value : null;

export async function fetchWealthyDimesDeals(input: { page: number; category: string; noCoins: boolean }, fetcher: typeof fetch = fetch): Promise<WealthyDimesDeal[]> {
  const env = getEnv();
  if (!env.WEALTHYDIMES_BEARER_TOKEN) throw new Error('WEALTHYDIMES_BEARER_TOKEN is not configured.');
  const token = env.WEALTHYDIMES_BEARER_TOKEN.replace(/^Bearer\s+/i, '');
  const url = new URL('/public/v1/brands/listings', env.WEALTHYDIMES_API_URL);
  url.searchParams.set('brand', 'supercoin-deals');
  url.searchParams.set('page', String(input.page));
  url.searchParams.set('category', input.category);
  if (input.noCoins) url.searchParams.set('noCoins', 'true');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.WEALTHYDIMES_TIMEOUT_MS);
  try {
    const response = await fetcher(url, { headers: { accept: 'application/json', authorization: `Bearer ${token}` }, signal: controller.signal, cache: 'no-store' });
    if (!response.ok) {
      if (response.status === 401) throw new Error('WealthyDimes authorization expired or was rejected. Refresh WEALTHYDIMES_BEARER_TOKEN.');
      throw new Error(`WealthyDimes listings returned HTTP ${response.status}.`);
    }
    const payload = responseSchema.parse(await response.json());
    return payload.items.map(item => ({
      productId: String(item.productId), category: item.category, title: item.title, productUrl: item.url,
      imageUrl: item.imageUrl ?? null, mrp: item.mrp ?? null, listedPrice: item.price ?? null,
      effectivePrice: positiveOrNull(item.offer?.effective), supercoinDiscount: positiveOrNull(item.offer?.supercoinDiscount),
      coinsUsed: positiveOrNull(item.offer?.coinsUsed), coinsNeeded: positiveOrNull(item.offer?.coinsNeeded),
      supercoinLabel: item.offer?.supercoinLabel ?? null, stockStatus: item.stock?.status ?? null,
      offerObservedAt: validDate(item.offersAt) ?? validDate(item.priceAt),
    }));
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error(`WealthyDimes request timed out after ${env.WEALTHYDIMES_TIMEOUT_MS / 1000} seconds.`);
    throw error;
  } finally { clearTimeout(timer); }
}
