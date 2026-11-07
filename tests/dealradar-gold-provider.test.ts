import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getDealRadarGoldDeals } from '../src/lib/dealradar-gold-provider';

test('reads per-site checkpoints and repairs purity values mistaken for prices', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dealradar-gold-'));
  const aggregate = path.join(directory, 'scan.json');
  await writeFile(aggregate, JSON.stringify({
    status: 'running', query: '24K Gold', pincode: '412207', checkedAt: '2026-11-06T08:00:00Z', sites: {},
  }));
  await writeFile(path.join(directory, 'scan.amazon_in.json'), JSON.stringify({
    site: 'amazon_in', status: 'success', query: '24K Gold', pincode: '412207', pagesScanned: 1, pagesRequested: 3,
    items: [{
      id: 'A1', site: 'amazon_in', siteLabel: 'Amazon', title: 'Brand 24KT 1 gram Gold Coin',
      url: 'https://www.amazon.in/dp/A1', price: 24, mrp: 23073, weightGrams: 1, purity: '24KT',
      siteData: { displayedPrices: [24, 15849, 23073] }, observedAt: '2026-11-06T08:00:00Z',
    }],
  }));
  const result = await getDealRadarGoldDeals({ sort: 'rate', order: 'asc', limit: 24, offset: 0, sites: [], outputPath: aggregate });
  assert.equal(result.total, 1);
  assert.equal(result.items[0]?.price, 15849);
  assert.equal(result.items[0]?.mrp, 23073);
  assert.equal(result.items[0]?.ratePerGram, 15849);
  assert.equal(result.siteCounts.amazon_in, 1);
  assert.equal(result.status, 'running');
});

test('filters sites while retaining global site counts', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dealradar-gold-'));
  const aggregate = path.join(directory, 'scan.json');
  await writeFile(aggregate, JSON.stringify({ status: 'complete', sites: {
    flipkart: { status: 'success', items: [{ id: 'F1', site: 'flipkart', title: '24K Gold Coin', price: 15000, weightGrams: 1 }] },
    myntra: { status: 'success', items: [{ id: 'M1', site: 'myntra', title: '24K Gold Coin', price: 14900, weightGrams: 1 }] },
  } }));
  const result = await getDealRadarGoldDeals({ sort: 'price', order: 'asc', limit: 24, offset: 0, sites: ['flipkart'], outputPath: aggregate });
  assert.equal(result.total, 1);
  assert.equal(result.items[0]?.site, 'flipkart');
  assert.equal(result.siteCounts.flipkart, 1);
  assert.equal(result.siteCounts.myntra, 1);
});

test('normalizes stock and ranks in-stock cheaper products first', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dealradar-gold-'));
  const aggregate = path.join(directory, 'scan.json');
  await writeFile(aggregate, JSON.stringify({ status: 'complete', sites: {
    instamart: { status: 'success', items: [
      { id: 'OOS', site: 'instamart', title: '24K Gold Coin', price: 14000, weightGrams: 1, stockStatus: 'https://schema.org/OutOfStock' },
      { id: 'EXPENSIVE', site: 'instamart', title: '24K Gold Coin', price: 14500, weightGrams: 1, stockStatus: 'https://schema.org/InStock' },
      { id: 'CHEAP', site: 'instamart', title: '24K Gold Coin', price: 13500, weightGrams: 1, stockStatus: 'https://schema.org/InStock' },
    ] },
  } }));
  const result = await getDealRadarGoldDeals({ sort: 'price', order: 'asc', limit: 24, offset: 0, sites: [], outputPath: aggregate });
  assert.deepEqual(result.items.map(item => item.id), ['instamart:CHEAP', 'instamart:EXPENSIVE', 'instamart:OOS']);
  assert.equal(result.items[0]?.stockStatus, 'in_stock');
  assert.equal(result.items[2]?.stockStatus, 'out_of_stock');
});
