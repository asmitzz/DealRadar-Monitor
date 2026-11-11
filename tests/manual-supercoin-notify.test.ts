import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectManualSupercoinPriceChange,
  formatManualSupercoinStockTelegramMessage,
  preferSellerName,
  resolveManualSupercoinSeller,
} from '../src/lib/manual-supercoin-notify';

test('detects price increased and decreased', () => {
  assert.equal(detectManualSupercoinPriceChange(7999, 8299), 'increased');
  assert.equal(detectManualSupercoinPriceChange(8299, 7999), 'decreased');
  assert.equal(detectManualSupercoinPriceChange(8299, 8299), null);
  assert.equal(detectManualSupercoinPriceChange(null, 8299), null);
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
