import type { BlinkDealProduct } from './blinkdeal';
import { convertWithExtraPe } from './extrape-provider';

const MAX_DEALS = 5;
const AFFILIATE_CONCURRENCY = 3;

export type BlinkDealNotificationDeal = {
  product: BlinkDealProduct;
  link: string;
  affiliateConverted: boolean;
  affiliateError: string | null;
};

export type PreparedBlinkDealNotification = {
  message: string;
  deals: BlinkDealNotificationDeal[];
};

function goldPurityLabel(product: BlinkDealProduct): '24K' | '22K' | null {
  const fineness = product.purityFineness;
  if (fineness === null) return null;
  if (fineness >= 0.99) return '24K';
  if (fineness >= 0.91 && fineness <= 0.92) return '22K';
  return null;
}

export function rankBlinkDealGoldProducts(
  products: BlinkDealProduct[],
  limit = MAX_DEALS,
): BlinkDealProduct[] {
  return products
    .filter((product) =>
      product.available !== false &&
      goldPurityLabel(product) !== null &&
      product.weightGrams !== null &&
      product.weightGrams > 0 &&
      product.effectivePricePerFineGram !== null &&
      product.effectivePricePerFineGram > 0,
    )
    .sort((left, right) =>
      (left.effectivePricePerFineGram as number) -
      (right.effectivePricePerFineGram as number),
    )
    .slice(0, Math.max(0, limit));
}

function couponHeading(codes: string[], products: BlinkDealProduct[]): string {
  return codes.map((code) => {
    const percentages = products
      .filter((product) => product.couponCode === code && product.couponPercent !== null)
      .map((product) => product.couponPercent as number)
      .sort((left, right) => left - right);
    if (!percentages.length) return code;
    const median = percentages[Math.floor(percentages.length / 2)];
    const rounded = Math.round(median * 10) / 10;
    return `${code} @ ${rounded}%`;
  }).join(', ');
}

function compactRupees(value: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(value);
}

function rankEmoji(index: number): string {
  return ['🥇', '🥈', '🥉', '4️⃣', '5️⃣'][index] ?? `${index + 1}.`;
}

export function buildBlinkDealNotificationMessage(
  codes: string[],
  products: BlinkDealProduct[],
  deals: BlinkDealNotificationDeal[],
  detectedAt = new Date(),
): string {
  const timestamp = detectedAt.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'medium',
  });
  const lines = [
    `🚨 ${couponHeading(codes, products)} IS LIVE! ⚡`,
    '',
    '🔥 LOWEST 24K & 22K GOLD DEALS',
  ];

  if (!deals.length) {
    lines.push('', 'No verified 24K or 22K product with complete weight and price data was found.');
  } else {
    deals.forEach(({ product, link }, index) => {
      const purity = goldPurityLabel(product);
      const brand = product.brand?.trim();
      const name = brand && product.productName.toLowerCase().includes(brand.toLowerCase())
        ? product.productName
        : [brand, product.productName].filter(Boolean).join(' ');
      lines.push(
        '',
        `${rankEmoji(index)} ${compactRupees(product.effectivePricePerFineGram as number)}/fine gm`,
        `${product.weightGrams}g ${name} | ${purity} · ${product.purityLabel ?? ''}`.replace(/\s+·\s*$/, ''),
        `Coupon price: ${compactRupees(product.couponPrice)}`,
        `🛒 ${link}`,
      );
    });
  }

  lines.push(
    '',
    `⏰ Detected at: ${timestamp} IST`,
    'Verify coupon eligibility, purity, stock and final checkout price before purchasing.',
  );
  return lines.join('\n');
}

export async function prepareBlinkDealNotification(
  codes: string[],
  products: BlinkDealProduct[],
  converter: (url: string) => Promise<string> = convertWithExtraPe,
): Promise<PreparedBlinkDealNotification> {
  const ranked = rankBlinkDealGoldProducts(products);
  const deals: BlinkDealNotificationDeal[] = new Array(ranked.length);
  let cursor = 0;

  async function worker() {
    while (cursor < ranked.length) {
      const index = cursor++;
      const product = ranked[index];
      try {
        deals[index] = {
          product,
          link: await converter(product.productUrl),
          affiliateConverted: true,
          affiliateError: null,
        };
      } catch (error) {
        deals[index] = {
          product,
          link: product.productUrl,
          affiliateConverted: false,
          affiliateError: error instanceof Error ? error.message : String(error),
        };
      }
    }
  }

  await Promise.all(
    Array.from(
      { length: Math.min(AFFILIATE_CONCURRENCY, ranked.length) },
      () => worker(),
    ),
  );

  return {
    deals,
    message: buildBlinkDealNotificationMessage(codes, products, deals),
  };
}
