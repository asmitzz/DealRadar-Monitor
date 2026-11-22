import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MYNTRA_BROWSER_UA,
} from '../src/lib/blinkdeal-cart-fetch';
import {
  fetchMyntraGoldCatalogueProducts,
  myntraGoldPageHeaders,
} from '../src/lib/blinkdeal-gold-fetch';

const htmlFor = (products: unknown[]) =>
  `<script>window.__myx = ${JSON.stringify({ searchData: { results: { products } } })}</script>`;

const product = () => ({
  productId: 42,
  product: '24K 999 Gold Coin - 1 gram',
  additionalInfo: '1g 24 KT',
  brand: 'Test',
  price: 1000,
  landingPageUrl: '/test/product/42',
  inventoryInfo: [{ available: true, inventory: 2 }],
  couponData: {
    couponDiscount: 80,
    couponDescription: { couponCode: 'BLINKDEAL8', bestPrice: 920 },
  },
});

test('myntraGoldPageHeaders include cookie and browser UA', () => {
  const headers = myntraGoldPageHeaders('session=abc');
  assert.equal(headers['user-agent'], MYNTRA_BROWSER_UA);
  assert.equal(headers.cookie, 'session=abc');
  assert.match(headers.accept, /text\/html/);
  assert.equal(headers.referer, 'https://www.myntra.com/');
});

test('fetchMyntraGoldCatalogueProducts retries after 403 then parses products', async () => {
  let attempt = 0;
  const fetchImpl: typeof fetch = async (_url, init) => {
    attempt += 1;
    assert.equal(init?.method, 'GET');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('user-agent'), MYNTRA_BROWSER_UA);
    if (attempt === 1) {
      return new Response('<HTML><TITLE>Access Denied</TITLE></HTML>', { status: 403 });
    }
    return new Response(htmlFor([product()]), {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  };

  const products = await fetchMyntraGoldCatalogueProducts({
    timeoutMs: 5_000,
    cookie: 'a=1',
    fetchImpl,
    sleep: async () => undefined,
    retryDelayMs: 0,
  });

  assert.equal(attempt, 2);
  assert.equal(products.length, 1);
  assert.equal(products[0]?.productId, 42);
  assert.equal(products[0]?.couponCode, 'BLINKDEAL8');
});
