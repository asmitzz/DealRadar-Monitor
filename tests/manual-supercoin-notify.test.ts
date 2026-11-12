import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectManualSupercoinPriceChange,
  formatManualSupercoinStockTelegramMessage,
  manualSupercoinReminderIntervalMs,
  preferSellerName,
  resolveManualSupercoinSeller,
  shouldRemindManualSupercoinStock,
} from '../src/lib/manual-supercoin-notify';

test('detects price increased and decreased', () => {
  assert.equal(detectManualSupercoinPriceChange(7999, 8299), 'increased');
  assert.equal(detectManualSupercoinPriceChange(8299, 7999), 'decreased');
  assert.equal(detectManualSupercoinPriceChange(8299, 8299), null);
  assert.equal(detectManualSupercoinPriceChange(null, 8299), null);
});

test('reminds only after the in-stock notify interval', () => {
  const now = Date.parse('2026-11-12T12:00:00.000Z');
  const twelveHours = manualSupercoinReminderIntervalMs({} as NodeJS.ProcessEnv);
  assert.equal(twelveHours, 12 * 60 * 60 * 1000);
  assert.equal(shouldRemindManualSupercoinStock({ lastStockNotifiedAt: null, now }), false);
  assert.equal(shouldRemindManualSupercoinStock({
    lastStockNotifiedAt: new Date(now - twelveHours + 60_000).toISOString(),
    now,
  }), false);
  assert.equal(shouldRemindManualSupercoinStock({
    lastStockNotifiedAt: new Date(now - twelveHours).toISOString(),
    now,
  }), true);
  assert.equal(manualSupercoinReminderIntervalMs({ MANUAL_SUPERCOIN_REMINDER_HOURS: '6' } as unknown as NodeJS.ProcessEnv), 6 * 60 * 60 * 1000);
});

test('formats price-change Telegram headers in English', () => {
  const increased = formatManualSupercoinStockTelegramMessage({
    label: 'EXTRI',
    title: 'EXTRI X6066-C Analog Watch - For Men',
    brand: 'EXTRI',
    productId: 'WATGUHUGYGZ79P2J',
    price: 8299,
    previousPrice: 7999,
    coinAmount: 8217,
    supercoinPercentage: 99.01,
    seller: 'RetailNet',
    locationCount: 67,
    priceChange: 'increased',
  });
  assert.match(increased, /<b>Price increased<\/b>/);
  assert.match(increased, /Price: ₹7,999 → ₹8,299/);
  assert.doesNotMatch(increased, /Back in stock/);

  const decreased = formatManualSupercoinStockTelegramMessage({
    label: 'EXTRI',
    title: 'EXTRI X6066-C',
    brand: 'EXTRI',
    productId: 'WATGUHUGYGZ79P2J',
    price: 7999,
    previousPrice: 8299,
    coinAmount: 7900,
    supercoinPercentage: 99,
    seller: 'RetailNet',
    locationCount: 10,
    priceChange: 'decreased',
  });
  assert.match(decreased, /<b>Price decreased<\/b>/);
  assert.match(decreased, /Price: ₹8,299 → ₹7,999/);
});

test('locks pin seller to yellow-banner PDP seller when present', () => {
  assert.equal(
    resolveManualSupercoinSeller({
      hasBanner: true,
      bannerSeller: 'Wizrob Fashion',
      candidates: ['Wizrob Fashion', 'BappaAssociates', 'BappaAssociates', 'BappaAssociates'],
    }),
    'Wizrob Fashion',
  );
  assert.equal(
    resolveManualSupercoinSeller({
      hasBanner: false,
      bannerSeller: 'Wizrob Fashion',
      candidates: ['Wizrob Fashion', 'BappaAssociates', 'BappaAssociates', 'BappaAssociates'],
    }),
    preferSellerName(['Wizrob Fashion', 'BappaAssociates', 'BappaAssociates', 'BappaAssociates']),
  );
});
