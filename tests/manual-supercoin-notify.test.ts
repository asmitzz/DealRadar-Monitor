import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyManualSupercoinNotifyDebounce,
  decideManualSupercoinStockNotify,
  detectManualSupercoinPriceChange,
  formatBrillareDigestTelegramMessage,
  formatManualSupercoinStockTelegramMessage,
  isBrillareManualSupercoinWatch,
  manualSupercoinReminderIntervalMs,
  decideManualSupercoinViewPins,
  preferSellerName,
  previouslyInStockAfterProbe,
  resolveTelegramPhotoRef,
  resolveManualSupercoinSeller,
  shouldRemindManualSupercoinStock,
  shouldRunManualSupercoinProductScan,
} from '../src/lib/manual-supercoin-notify';

test('resolveTelegramPhotoRef prefers cached file_id for matching source URL', () => {
  assert.deepEqual(resolveTelegramPhotoRef({
    imageUrl: '//rukminim2.flixcart.com/image.jpg',
    telegramPhotoFileId: 'AgACAgQAAxkBAAIB',
    telegramPhotoSourceUrl: 'https://rukminim2.flixcart.com/image.jpg',
  }), {
    ref: 'AgACAgQAAxkBAAIB',
    kind: 'file_id',
  });
  assert.deepEqual(resolveTelegramPhotoRef({
    imageUrl: 'https://rukminim2.flixcart.com/image.jpg',
    telegramPhotoFileId: 'AgACAgQAAxkBAAIB',
    telegramPhotoSourceUrl: 'https://other/image.jpg',
  }), {
    ref: 'https://rukminim2.flixcart.com/image.jpg',
    kind: 'url',
  });
});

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

test('probe/scan notify cadence matches expected buy + OOS rules', () => {
  const now = Date.parse('2026-11-12T12:00:00.000Z');
  const fourHours = 4 * 60 * 60 * 1000;
  const base = {
    eligible: true,
    inStock: true,
    hasSeller: true,
    priceChange: null as null,
    now,
  };

  // previously false → first notify
  const first = decideManualSupercoinStockNotify({
    ...base,
    wasInStock: false,
    lastStockNotifiedAt: null,
  });
  assert.equal(first.shouldNotifyNewStock, true);
  assert.equal(first.kind, 'first_stock');

  // previously false again after thin OOS left last_stock_notified_at set → restock
  // (claim must allowRestock; cadence is not cleared without Notify Me)
  const restock = decideManualSupercoinStockNotify({
    ...base,
    wasInStock: false,
    lastStockNotifiedAt: new Date(now - 60_000).toISOString(),
  });
  assert.equal(restock.shouldNotifyNewStock, true);
  assert.equal(restock.shouldNotify, true);
  assert.equal(restock.kind, 'restock');

  // previously true, <4h → silent
  const quiet = decideManualSupercoinStockNotify({
    ...base,
    wasInStock: true,
    lastStockNotifiedAt: new Date(now - fourHours + 60_000).toISOString(),
  });
  assert.equal(quiet.shouldNotify, false);

  // previously true, ≥4h → reminder
  const remind = decideManualSupercoinStockNotify({
    ...base,
    wasInStock: true,
    lastStockNotifiedAt: new Date(now - fourHours).toISOString(),
  });
  assert.equal(remind.shouldNotifyReminder, true);
  assert.equal(remind.kind, 'reminder');

  // failed send left prev=true, last=null → retry unsent
  const unsent = decideManualSupercoinStockNotify({
    ...base,
    wasInStock: true,
    lastStockNotifiedAt: null,
  });
  assert.equal(unsent.shouldNotifyUnsentFirst, true);
  assert.equal(unsent.kind, 'first_stock');

  // price change inside 4h → suppressed
  const priceEarly = decideManualSupercoinStockNotify({
    ...base,
    wasInStock: true,
    priceChange: 'decreased',
    lastStockNotifiedAt: new Date(now - 60_000).toISOString(),
  });
  assert.equal(priceEarly.shouldNotify, false);

  // price change after 4h → allowed
  const priceDue = decideManualSupercoinStockNotify({
    ...base,
    wasInStock: true,
    priceChange: 'decreased',
    lastStockNotifiedAt: new Date(now - fourHours).toISOString(),
  });
  assert.equal(priceDue.shouldNotifyPriceChange, true);
  assert.equal(priceDue.kind, 'price_change');

  // no seller → no notify
  const noSeller = decideManualSupercoinStockNotify({
    ...base,
    hasSeller: false,
    wasInStock: false,
    lastStockNotifiedAt: null,
  });
  assert.equal(noSeller.shouldNotify, false);

  assert.equal(previouslyInStockAfterProbe({ inStock: false, hasSeller: true, wasInStock: true }), false);
  assert.equal(previouslyInStockAfterProbe({ inStock: true, hasSeller: false, wasInStock: false }), false);
  assert.equal(previouslyInStockAfterProbe({ inStock: true, hasSeller: true, wasInStock: false }), true);
  assert.equal(previouslyInStockAfterProbe({ inStock: true, hasSeller: false, wasInStock: true }), true);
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

test('notify debounce needs 2 consecutive buyable / Notify Me passes', () => {
  const off = applyManualSupercoinNotifyDebounce({
    notifyDebounce: false,
    inStock: true,
    notifyMe: false,
    streak: null,
  });
  assert.equal(off.notifyInStock, true);
  assert.equal(off.clearNotified, false);

  const firstBuyable = applyManualSupercoinNotifyDebounce({
    notifyDebounce: true,
    inStock: true,
    notifyMe: false,
    streak: null,
    requiredPasses: 2,
  });
  assert.equal(firstBuyable.notifyInStock, false);
  assert.equal(firstBuyable.streak.buyable, 1);

  const secondBuyable = applyManualSupercoinNotifyDebounce({
    notifyDebounce: true,
    inStock: true,
    notifyMe: false,
    streak: firstBuyable.streak,
    requiredPasses: 2,
  });
  assert.equal(secondBuyable.notifyInStock, true);
  assert.equal(secondBuyable.streak.buyable, 2);

  const flickerOos = applyManualSupercoinNotifyDebounce({
    notifyDebounce: true,
    inStock: false,
    notifyMe: true,
    streak: secondBuyable.streak,
    requiredPasses: 2,
  });
  assert.equal(flickerOos.clearNotified, false);
  assert.equal(flickerOos.streak.notifyMeClear, 1);
  assert.equal(flickerOos.streak.buyable, 0);

  const confirmedOos = applyManualSupercoinNotifyDebounce({
    notifyDebounce: true,
    inStock: false,
    notifyMe: true,
    streak: flickerOos.streak,
    requiredPasses: 2,
  });
  assert.equal(confirmedOos.clearNotified, true);
  assert.equal(confirmedOos.streak.notifyMeClear, 2);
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

test('formats stock Telegram when pg numeric fields arrive as strings', () => {
  const text = formatManualSupercoinStockTelegramMessage({
    label: 'INVICTA',
    title: 'INVICTA Celestial Quartz Black Dial',
    brand: 'INVICTA',
    productId: 'WATHK63V8PRA98QV',
    // node-pg `numeric` → string (this threw value.toFixed is not a function)
    price: '3599' as unknown as number,
    coinAmount: 3564,
    supercoinPercentage: '99.03' as unknown as number,
    seller: 'RetailNet',
    locationCount: 0,
    buyUrl: 'https://fkrt.co/bvX8Gr',
    isRestock: true,
  });
  assert.match(text, /<b>Back in stock<\/b>/);
  assert.match(text, /Price: ₹3,599/);
  assert.match(text, /SuperCoins back: ₹3,564 \(99\.03%\)/);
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
    buyUrl: 'https://fkrt.co/exampleBuy',
    priceChange: 'increased',
  });
  assert.match(increased, /<b>Price increased<\/b>/);
  assert.match(increased, /Price: ₹7,999 → ₹8,299/);
  assert.match(
    increased,
    /Affiliate link: https:\/\/fkrt\.co\/exampleBuy/,
  );
  assert.match(
    increased,
    /<b>EXTRI X6066-C Analog Watch - For Men<\/b>\n\nAffiliate link:/,
  );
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
  assert.doesNotMatch(decreased, /<a href=/);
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
  // persist:false → pin-refresh must not re-save (would bump last_stock_available_pins_at).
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
