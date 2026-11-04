import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchWealthyDimesDeals } from '../src/lib/wealthydimes-provider';

test('normalizes WealthyDimes listings without exposing authorization data', async () => {
  const previous = process.env.WEALTHYDIMES_BEARER_TOKEN;
  process.env.WEALTHYDIMES_BEARER_TOKEN = 'test-token-with-safe-length';
  let authorization = '';
  try {
    const deals = await fetchWealthyDimesDeals({ page: 1, category: 'mens_watches', noCoins: true }, async (input, init) => {
      authorization = new Headers(init?.headers).get('authorization') ?? '';
      const url = new URL(String(input));
      assert.equal(url.searchParams.get('brand'), 'supercoin-deals');
      assert.equal(url.searchParams.get('category'), 'mens_watches');
      assert.equal(url.searchParams.get('noCoins'), 'true');
      return new Response(JSON.stringify({ items: [{ productId: 42, title: 'Test watch', imageUrl: null, url: 'https://www.flipkart.com/watch/p/itm42', category: 'mens_watches', mrp: 5000, price: 4000, offersAt: '2026-11-04T18:00:00Z', offer: { effective: 4000, supercoinDiscount: 3900, coinsNeeded: 3900 }, stock: { status: 'IN_STOCK' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    assert.equal(authorization, 'Bearer test-token-with-safe-length');
    assert.equal(deals[0].productId, '42');
    assert.equal(deals[0].supercoinDiscount, 3900);
    assert.equal(deals[0].offerObservedAt, '2026-11-04T18:00:00.000Z');
    assert.equal('authorization' in deals[0], false);
  } finally {
    if (previous === undefined) delete process.env.WEALTHYDIMES_BEARER_TOKEN;
    else process.env.WEALTHYDIMES_BEARER_TOKEN = previous;
  }
});

test('turns upstream authorization failures into an actionable error', async () => {
  const previous = process.env.WEALTHYDIMES_BEARER_TOKEN;
  process.env.WEALTHYDIMES_BEARER_TOKEN = 'expired-token-safe-length';
  try {
    await assert.rejects(
      fetchWealthyDimesDeals({ page: 1, category: 'mens_watches', noCoins: true }, async () => new Response('{}', { status: 401 })),
      /authorization expired or was rejected/,
    );
  } finally {
    if (previous === undefined) delete process.env.WEALTHYDIMES_BEARER_TOKEN;
    else process.env.WEALTHYDIMES_BEARER_TOKEN = previous;
  }
});

test('treats zero-valued SuperCoin fields as unavailable rather than a real zero benefit', async () => {
  const previous = process.env.WEALTHYDIMES_BEARER_TOKEN;
  process.env.WEALTHYDIMES_BEARER_TOKEN = 'test-token-with-safe-length';
  try {
    const [deal] = await fetchWealthyDimesDeals(
      { page: 1, category: 'mens_watches', noCoins: true },
      async () => new Response(JSON.stringify({
        items: [{
          productId: 'watch-1', title: 'Test watch', url: 'https://www.flipkart.com/watch/p/watch-1',
          category: 'mens_watches', price: 2000,
          offer: { effective: 2000, supercoinDiscount: 0, coinsUsed: 0, coinsNeeded: 0 },
        }],
      }), { status: 200 }),
    );
    assert.equal(deal.supercoinDiscount, null);
    assert.equal(deal.coinsUsed, null);
    assert.equal(deal.coinsNeeded, null);
  } finally {
    if (previous === undefined) delete process.env.WEALTHYDIMES_BEARER_TOKEN;
    else process.env.WEALTHYDIMES_BEARER_TOKEN = previous;
  }
});
