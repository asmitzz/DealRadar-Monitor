import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  INDEPENDENT_LANES,
  QC_LANES,
  filterAndSortItems,
  isIndependentLane,
  isQcLane,
  mergeLiveItems,
  recomputeDeals,
  type GoldCatalogueItem,
} from '../src/lib/gold-catalogue-watch';

const sample = (overrides: Partial<GoldCatalogueItem> = {}): GoldCatalogueItem => ({
  id: 'flipkart:1',
  productId: '1',
  site: 'flipkart',
  siteLabel: 'Flipkart',
  title: '1 g 24K Gold Coin',
  brand: 'Augmont',
  url: 'https://www.flipkart.com/x/p/itm',
  price: 11_000,
  mrp: null,
  weightGrams: 1,
  ratePerGram: 11_000,
  purity: '24K',
  stockStatus: 'in_stock',
  deliveryStatus: null,
  isDeal: false,
  observedAt: null,
  ...overrides,
});

test('recomputeDeals flags rates at or under the threshold', () => {
  const items = recomputeDeals([
    sample({ id: 'a', price: 10_500, weightGrams: 1, ratePerGram: 10_500 }),
    sample({ id: 'b', price: 12_500, weightGrams: 1, ratePerGram: 12_500 }),
    sample({ id: 'c', price: null, weightGrams: null, ratePerGram: null, isDeal: true }),
  ], 12_000);
  assert.equal(items[0]?.isDeal, true);
  assert.equal(items[1]?.isDeal, false);
  assert.equal(items[2]?.isDeal, false);
});

test('recomputeDeals corrects 500 g titles that are really 500 mg', () => {
  const items = recomputeDeals([
    sample({
      id: 'mislabeled',
      title: 'C KRISHNIAH CHETTY JEWELLERS PVT LTD 24KT Gold Goddess Lakshmi Coin - 500 g',
      price: 8800,
      weightGrams: 500,
      ratePerGram: 17.6,
      isDeal: true,
    }),
  ], 12_000);
  assert.equal(items[0]?.weightGrams, 0.5);
  assert.equal(items[0]?.ratePerGram, 17_600);
  assert.equal(items[0]?.isDeal, false);
});

test('mergeLiveItems overlays in-progress images onto published cards', () => {
  const merged = mergeLiveItems(
    [sample({ id: 'blinkit:1', image: null, price: 14_000 }), sample({ id: 'blinkit:2', image: null })],
    [sample({ id: 'blinkit:1', image: 'https://cdn.example/coin.jpg', price: 13_500 })],
  );
  assert.equal(merged.find(item => item.id === 'blinkit:1')?.image, 'https://cdn.example/coin.jpg');
  assert.equal(merged.find(item => item.id === 'blinkit:1')?.price, 13_500);
  assert.equal(merged.find(item => item.id === 'blinkit:2')?.image, null);
});

test('filterAndSortItems sorts by rate and filters brand/stock', () => {
  const rows = filterAndSortItems([
    sample({ id: 'a', brand: 'Augmont', ratePerGram: 12_000, price: 12_000 }),
    sample({ id: 'b', brand: 'MMTC-PAMP', ratePerGram: 10_000, price: 10_000, stockStatus: 'out_of_stock' }),
    sample({ id: 'c', brand: 'Augmont', ratePerGram: 9_500, price: 9_500 }),
  ], { brands: ['Augmont'], stock: 'in_stock', sort: 'rate-asc' });
  assert.deepEqual(rows.map(item => item.id), ['c', 'a']);
});

test('large catalogues are independent from the QC scan group', () => {
  assert.deepEqual(QC_LANES, ['blinkit', 'zepto', 'instamart']);
  assert.deepEqual(INDEPENDENT_LANES, ['myntra', 'flipkart', 'amazon']);
  assert.equal(isQcLane('blinkit'), true);
  assert.equal(isIndependentLane('flipkart'), true);
  assert.equal(isIndependentLane('blinkit'), false);
});
