import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const dealRadarGoldSorts = ['rate', 'price', 'discount', 'weight', 'newest'] as const;
export const dealRadarGoldSites = ['flipkart', 'amazon_in', 'tatacliq', 'myntra', 'ajio', 'blinkit', 'instamart', 'zepto', 'shopsy'] as const;
export type DealRadarGoldSort = typeof dealRadarGoldSorts[number];
export type DealRadarGoldSite = typeof dealRadarGoldSites[number];

const offerSchema = z.object({
  type: z.string().optional(), text: z.string().optional(), code: z.string().nullable().optional(),
  amount: z.number().nullable().optional(), percentage: z.number().nullable().optional(), source: z.string().optional(),
}).passthrough();

const itemSchema = z.object({
  id: z.union([z.string(), z.number()]), site: z.string(), siteLabel: z.string().optional(), title: z.string(),
  url: z.string().url().nullable().optional(), imageUrl: z.string().nullable().optional(), imageUrls: z.array(z.string()).optional(),
  price: z.number().nullable().optional(), mrp: z.number().nullable().optional(), weightGrams: z.number().nullable().optional(),
  purity: z.string().nullable().optional(), brand: z.string().nullable().optional(), stockStatus: z.string().nullable().optional(),
  delivery: z.object({ pincode: z.string().optional(), location: z.string().optional(), status: z.string().optional() }).passthrough().optional(),
  offers: z.array(offerSchema).optional(), observedAt: z.string().optional(), detailCheckedAt: z.string().optional(),
  pricing: z.object({ sellingPrice: z.number().nullable().optional(), mrp: z.number().nullable().optional(), discountPercentage: z.number().nullable().optional() }).passthrough().optional(),
  likelyPhysicalGold: z.boolean().optional(),
  siteData: z.object({ displayedPrices: z.array(z.number()).optional(), offerDataChecked: z.boolean().optional() }).passthrough().optional(),
}).passthrough();

const siteFileSchema = z.object({
  site: z.string(), query: z.string().optional(), pincode: z.string().optional(), checkedAt: z.string().optional(),
  status: z.string().optional(), pagesRequested: z.number().optional(), pagesScanned: z.number().optional(), detailsChecked: z.number().optional(),
  items: z.array(itemSchema).default([]), errors: z.array(z.unknown()).optional(),
}).passthrough();

const aggregateSchema = z.object({
  query: z.string().optional(), pincode: z.string().optional(), checkedAt: z.string().optional(), status: z.string().optional(),
  sites: z.record(z.string(), z.object({ status: z.string().optional(), pagesRequested: z.number().optional(), pagesScanned: z.number().optional(), detailsChecked: z.number().optional(), items: z.array(itemSchema).default([]) }).passthrough()),
}).passthrough();

export type DealRadarGoldItem = {
  id: string; site: string; siteLabel: string; title: string; url: string | null; image: string | null;
  brand: string | null; price: number; mrp: number | null; discountPct: number | null; weightG: number | null;
  purity: string | null; ratePerGram: number | null; stockStatus: string; deliveryStatus: string; pincode: string;
  location: string;
  offers: Array<{ type?: string; text?: string; code?: string | null; amount?: number | null; percentage?: number | null }>;
  observedAt: string | null; detailChecked: boolean; offersChecked: boolean;
};

type LoadedSite = z.infer<typeof siteFileSchema>;

function plausiblePrices(item: z.infer<typeof itemSchema>) {
  const displayed = item.siteData?.displayedPrices ?? [];
  const candidates = displayed.filter(value => Number.isFinite(value) && value >= 1_000);
  let price = item.price && item.price >= 1_000 ? item.price : candidates[0] ?? item.pricing?.sellingPrice ?? null;
  if (price != null && price < 1_000) price = candidates[0] ?? null;
  let mrp = item.mrp && price != null && item.mrp > price ? item.mrp : item.pricing?.mrp ?? null;
  if (price != null && (!mrp || mrp <= price)) mrp = candidates.find(value => value > price!) ?? null;
  return { price, mrp };
}

function normalizeImage(value: string | null | undefined) {
  if (!value) return null;
  if (value.startsWith('//')) return `https:${value}`;
  try { return new URL(value).toString(); } catch { return null; }
}

function normalize(item: z.infer<typeof itemSchema>, defaultPincode: string): DealRadarGoldItem | null {
  if (item.likelyPhysicalGold === false) return null;
  const { price, mrp } = plausiblePrices(item);
  if (!price || price <= 0) return null;
  const discountPct = mrp && mrp > price ? ((mrp - price) / mrp) * 100 : item.pricing?.discountPercentage ?? null;
  const weightG = item.weightGrams && item.weightGrams > 0 ? item.weightGrams : null;
  const url = item.url ?? null;
  return {
    id: `${item.site}:${item.id}`, site: item.site, siteLabel: item.siteLabel ?? item.site, title: item.title,
    url, image: normalizeImage(item.imageUrl ?? item.imageUrls?.[0]), brand: item.brand ?? item.title.split(/\s+/).slice(0, 2).join(' '),
    price, mrp, discountPct, weightG, purity: item.purity ?? null, ratePerGram: weightG ? price / weightG : null,
    stockStatus: /(?:schema\.org\/)?InStock$/i.test(item.stockStatus ?? '') ? 'in_stock' : /(?:schema\.org\/)?OutOfStock$/i.test(item.stockStatus ?? '') ? 'out_of_stock' : item.stockStatus ?? 'unknown', deliveryStatus: item.delivery?.status ?? 'unknown',
    pincode: item.delivery?.pincode ?? defaultPincode, location: item.delivery?.location ?? item.delivery?.pincode ?? defaultPincode, offers: (item.offers ?? []).filter(offer => offer.type !== 'other' && !/free delivery/i.test(offer.text ?? '')),
    observedAt: item.observedAt ?? item.detailCheckedAt ?? null, detailChecked: Boolean(item.detailCheckedAt), offersChecked: item.siteData?.offerDataChecked === true,
  };
}

async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
}

async function loadSiteFiles(outputPath: string): Promise<{ sites: LoadedSite[]; aggregateStatus: string; query: string; pincode: string; checkedAt: string | null }> {
  const directory = path.dirname(outputPath);
  const extension = path.extname(outputPath) || '.json';
  const stem = path.basename(outputPath, extension);
  const sites: LoadedSite[] = [];
  let aggregateStatus = 'unavailable';
  let query = '24K Gold';
  let pincode = '412207';
  let checkedAt: string | null = null;

  try {
    const aggregate = aggregateSchema.parse(await readJson(outputPath));
    aggregateStatus = aggregate.status ?? 'unknown';
    query = aggregate.query ?? query; pincode = aggregate.pincode ?? pincode; checkedAt = aggregate.checkedAt ?? null;
    for (const [site, value] of Object.entries(aggregate.sites)) sites.push({ site, query, pincode, checkedAt: aggregate.checkedAt, ...value, items: value.items });
  } catch { /* A running first scan may not have written the aggregate yet. */ }

  let files: string[] = [];
  try { files = await fs.readdir(directory); } catch { return { sites, aggregateStatus, query, pincode, checkedAt }; }
  const perSite = new Map<string, LoadedSite>();
  for (const name of files.filter(name => name.startsWith(`${stem}.`) && name.endsWith(extension))) {
    try {
      const parsed = siteFileSchema.parse(await readJson(path.join(directory, name)));
      perSite.set(parsed.site, parsed);
      query = parsed.query ?? query; pincode = parsed.pincode ?? pincode;
      if (parsed.checkedAt && (!checkedAt || Date.parse(parsed.checkedAt) > Date.parse(checkedAt))) checkedAt = parsed.checkedAt;
    } catch { /* Ignore a stale or partially written non-atomic file. */ }
  }
  const merged = new Map(sites.map(site => [site.site, site]));
  perSite.forEach((value, key) => merged.set(key, value));
  return { sites: [...merged.values()], aggregateStatus, query, pincode, checkedAt };
}

export async function getDealRadarGoldDeals(input: {
  sort: DealRadarGoldSort; order: 'asc' | 'desc'; limit: number; offset: number; sites: DealRadarGoldSite[];
  outputPath?: string;
}) {
  const configured = process.env.MULTISTORE_GOLD_OUTPUT ?? '.dealradar/multistore-24k-gold.json';
  const outputPath = input.outputPath
    ? path.resolve(/* turbopackIgnore: true */ input.outputPath)
    : path.join(process.cwd(), '.dealradar', path.basename(configured));
  const loaded = await loadSiteFiles(outputPath);
  const selectedSites = input.sites.length ? new Set(input.sites) : null;
  const allDeduped = new Map<string, DealRadarGoldItem>();
  for (const site of loaded.sites) {
    for (const raw of site.items) {
      const item = normalize(raw, site.pincode ?? loaded.pincode);
      if (item) allDeduped.set(item.id, item);
    }
  }
  const allItems = [...allDeduped.values()];
  const items = selectedSites ? allItems.filter(item => selectedSites.has(item.site as DealRadarGoldSite)) : allItems;
  const value = (item: DealRadarGoldItem) => input.sort === 'price' ? item.price
    : input.sort === 'discount' ? item.discountPct ?? -1
    : input.sort === 'weight' ? item.weightG ?? -1
    : input.sort === 'newest' ? Date.parse(item.observedAt ?? '') || 0
    : item.ratePerGram ?? Number.MAX_SAFE_INTEGER;
  const stockRank = (item: DealRadarGoldItem) => item.stockStatus === 'in_stock' || item.stockStatus === 'listed' ? 0 : item.stockStatus === 'out_of_stock' ? 2 : 1;
  items.sort((first, second) => stockRank(first) - stockRank(second) || (value(first) - value(second)) * (input.order === 'asc' ? 1 : -1));
  const counts = Object.fromEntries(dealRadarGoldSites.map(site => [site, allItems.filter(item => item.site === site).length]));
  return {
    query: loaded.query, pincode: loaded.pincode, checkedAt: loaded.checkedAt, status: loaded.aggregateStatus,
    scans: loaded.sites.map(site => ({ site: site.site, status: site.status ?? 'unknown', pagesScanned: site.pagesScanned ?? 0, pagesRequested: site.pagesRequested ?? 0, detailsChecked: site.detailsChecked ?? 0, products: site.items.length })),
    total: items.length, offset: input.offset, limit: input.limit, siteCounts: counts,
    items: items.slice(input.offset, input.offset + input.limit),
  };
}
