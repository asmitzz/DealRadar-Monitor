import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

const itemSchema = z.object({
  id: z.string().min(1), title: z.string().min(1), url: z.string().url(), imageUrl: z.string().url().nullable(),
  price: z.number().positive(), coinAmount: z.number().int().positive(), supercoinPercentage: z.number().gt(50),
  bannerText: z.string().regex(/SuperCoins?\s+cashback\s+on\s+this\s+product/i),
  source: z.object({ type: z.enum(['api_json', 'rendered_dom']), endpoint: z.string().url().nullable(), jsonPath: z.string().nullable() }),
  observedAt: z.string().datetime({ offset: true }),
});

const snapshotSchema = z.object({
  schemaVersion: z.literal(1), status: z.enum(['running', 'complete']), query: z.literal('watches'),
  checkedAt: z.string().datetime({ offset: true }), thresholdPercentage: z.literal(50),
  coverage: z.object({ pagesScanned: z.number().int().nonnegative(), candidatesDiscovered: z.number().int().nonnegative(), candidatesChecked: z.number().int().nonnegative(), candidatesFailed: z.number().int().nonnegative(), exhaustive: z.boolean() }),
  items: z.array(itemSchema),
});

export type FlipkartSupercoinWatchSnapshot = z.infer<typeof snapshotSchema>;

export function isSupercoinCashbackAboveThreshold(price: number, coinAmount: number, thresholdPercentage = 50) {
  return Number.isFinite(price) && price > 0 && Number.isFinite(coinAmount) && coinAmount > 0
    && (coinAmount / price) * 100 > thresholdPercentage;
}

export async function readFlipkartSupercoinWatchSnapshot(): Promise<FlipkartSupercoinWatchSnapshot | null> {
  // Keep the server fallback statically scoped so Next.js does not trace the
  // whole repository into the deployment bundle.
  const file = path.join(process.cwd(), '.dealradar', 'flipkart-supercoin-watches.json');
  try {
    return snapshotSchema.parse(JSON.parse(await readFile(file, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (error instanceof z.ZodError) throw new Error('The Flipkart Scrapling snapshot is invalid. Run the scanner again.');
    throw error;
  }
}
