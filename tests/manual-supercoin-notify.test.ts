import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectManualSupercoinPriceChange,
  formatBrillareDigestTelegramMessage,
  formatManualSupercoinStockTelegramMessage,
  isBrillareManualSupercoinWatch,
  manualSupercoinReminderIntervalMs,
  decideManualSupercoinViewPins,
  preferSellerName,
  resolveManualSupercoinSeller,
  shouldRemindManualSupercoinStock,
  shouldRunManualSupercoinProductScan,
} from '../src/lib/manual-supercoin-notify';

test('detects price increased and decreased', () => {
  assert.equal(detectManualSupercoinPriceChange(7999, 8299), 'increased');
  assert.equal(detectManualSupercoinPriceChange(8299, 7999), 'decreased');
  assert.equal(detectManualSupercoinPriceChange(8299, 8299), null);
  assert.equal(detectManualSupercoinPriceChange(null, 8299), null);
});

test('reminds only after the in-stock notify interval', () => {
  const now = Date.parse('2026-11-12T12:00:00.000Z');
  const fourHours = manualSupercoinReminderIntervalMs({} as NodeJS.ProcessEnv);
  assert.equal(fourHours, 4 * 60 * 60 * 1000);
  assert.equal(shouldRemindManualSupercoinStock({ lastStockNotifiedAt: null, now }), false);
  assert.equal(shouldRemindManualSupercoinStock({
    lastStockNotifiedAt: new Date(now - fourHours + 60_000).toISOString(),
    now,
  }), false);
  assert.equal(shouldRemindManualSupercoinStock({
    lastStockNotifiedAt: new Date(now - fourHours).toISOString(),
    now,
  }), true);
  assert.equal(manualSupercoinReminderIntervalMs({ MANUAL_SUPERCOIN_REMINDER_HOURS: '6' } as unknown as NodeJS.ProcessEnv), 6 * 60 * 60 * 1000);
});

test('detects Brillare watches from title/label (not brand hex)', () => {
  assert.equal(isBrillareManualSupercoinWatch({ label: 'BRILLARE oil', title: null }), true);
  assert.equal(isBrillareManualSupercoinWatch({ label: 'x', title: 'Brillare shampoo' }), true);
  assert.equal(isBrillareManualSupercoinWatch({ label: 'Sonata', title: 'Analog Watch' }), false);
});

test('shouldRunManualSupercoinProductScan skips alerts-off and Brillare', () => {
  assert.equal(shouldRunManualSupercoinProductScan({ scanNotify: true, label: 'Titan' }), true);
  assert.equal(shouldRunManualSupercoinProductScan({ scanNotify: false, label: 'Titan' }), false);
  assert.equal(shouldRunManualSupercoinProductScan({ scanNotify: true, label: 'Brillare pack' }), false);
});

test('formats Brillare digest without reminder footer or images', () => {
  const text = formatBrillareDigestTelegramMessage([
    {
      title: 'BRILLARE 100% Pure Cold Pressed Almond Oil',
      label: 'Brillare',
      buyUrl: 'https://fkrt.co/HPysPD',
      price: 595,
      coinAmount: 590,
      supercoinPercentage: 99.16,
    },
  ]);
  assert.match(text, /<b>🔥 100% Supercoins offer on Brillare Products<\/b>/);
  assert.match(text, /1 in stock/);
  assert.match(text, /<a href="https:\/\/fkrt\.co\/HPysPD">/);
  assert.match(text, /₹595 · SuperCoins ₹590 \(99\.16%\)/);
  assert.doesNotMatch(text, /next reminder/i);
  assert.doesNotMatch(text, /View locations/);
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

test('View locations keeps the banner-seller list when a later pass is weak', () => {
  const wizrob = (pincode: string, place: string) => ({
    pincode,
    place,
    seller: 'Wizrob Fashion',
    price: 4094,
    delivery: null,
  });
  const saved = [wizrob('221001', 'Varanasi'), wizrob('390001', 'Vadodara'), wizrob('403512', 'Mapusa')];
  const kept = decideManualSupercoinViewPins({
    previousPins: saved,
    previousSeller: 'Wizrob Fashion',
    allPins: [],
    seller: 'Wizrob Fashion',
    pageSeller: 'Wizrob Fashion',
    hasBanner: true,
    complete: false,
    checked: 12,
    errors: 40,
  });
  assert.equal(kept.persist, false);
  assert.equal(kept.confidentOutOfStock, false);
  assert.equal(kept.pins.length, 3);

  const wrongLock = decideManualSupercoinViewPins({
    previousPins: saved,
    previousSeller: 'Wizrob Fashion',
    allPins: [],
    seller: 'BappaAssociates',
    pageSeller: 'BappaAssociates',
    hasBanner: true,
    complete: true,
    checked: 144,
    errors: 0,
  });
  assert.equal(wrongLock.persist, false);
  assert.equal(wrongLock.pins.length, 3);

  const unlocked = decideManualSupercoinViewPins({
    previousPins: saved,
    previousSeller: 'Wizrob Fashion',
    allPins: [
      ...saved,
      { pincode: '560001', place: 'Bengaluru', seller: 'BappaAssociates', price: 4094, delivery: null },
      { pincode: '560038', place: 'Bengaluru', seller: 'BappaAssociates', price: 4094, delivery: null },
    ],
    seller: 'BappaAssociates',
    pageSeller: null,
    hasBanner: false,
    complete: true,
    checked: 144,
    errors: 0,
  });
  assert.deepEqual(unlocked.pins.map(pin => pin.pincode), ['221001', '390001', '403512']);
  assert.equal(unlocked.persist, true);

  const realOut = decideManualSupercoinViewPins({
    previousPins: saved,
    previousSeller: 'Wizrob Fashion',
    allPins: [],
    seller: 'Wizrob Fashion',
    pageSeller: 'Wizrob Fashion',
    hasBanner: true,
    complete: true,
    checked: 144,
    errors: 0,
  });
  assert.equal(realOut.confidentOutOfStock, true);
  assert.equal(realOut.persist, true);
  assert.equal(realOut.pins.length, 0);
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
