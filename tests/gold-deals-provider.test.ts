import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchGoldDeals } from '../src/lib/gold-deals-provider';

test('fetchGoldDeals forwards sorting, pagination and repeated site filters', async () => {
  let requested = '';
  const fetcher = (async (input: string | URL | Request) => {
    requested = String(input);
    return new Response(JSON.stringify({
      metal: 'gold', total: 1, offset: 24, limit: 24,
      reference: { goldPerPureGram: 14500, source: 'admin' }, items: [{
        id: 'flipkart:1', siteId: 'flipkart', siteName: 'Flipkart', skuId: '1', title: 'Gold coin',
        metal: 'gold', url: 'https://example.com/product', price: 15000, weightG: 1, purity: '24K',
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const result = await fetchGoldDeals({ sort: 'rate', order: 'asc', limit: 24, offset: 24, sites: ['flipkart', 'amazon_in'] }, fetcher);
  const url = new URL(requested);
  assert.equal(url.pathname, '/api/deals');
  assert.equal(url.searchParams.get('sort'), 'rate');
  assert.equal(url.searchParams.get('order'), 'asc');
  assert.equal(url.searchParams.get('limit'), '24');
  assert.equal(url.searchParams.get('offset'), '24');
  assert.deepEqual(url.searchParams.getAll('site'), ['flipkart', 'amazon_in']);
  assert.equal(result.items[0]?.title, 'Gold coin');
  assert.equal(result.reference?.goldPerPureGram, 14500);
});

test('fetchGoldDeals rejects unsupported upstream data', async () => {
  const fetcher = (async () => new Response(JSON.stringify({ metal: 'gold', total: 1, offset: 0, limit: 24, items: [{ id: 'broken' }] }), { status: 200 })) as typeof fetch;
  await assert.rejects(
    fetchGoldDeals({ sort: 'price', order: 'asc', limit: 24, offset: 0, sites: [] }, fetcher),
    /unsupported response/,
  );
});
