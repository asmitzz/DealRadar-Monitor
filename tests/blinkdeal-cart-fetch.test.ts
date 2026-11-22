import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MYNTRA_BROWSER_UA,
  fetchMyntraCartCouponPayload,
  formatFetchFailureMessage,
  isRetryableCartFetchError,
  myntraCartCouponHeaders,
} from '../src/lib/blinkdeal-cart-fetch';

function jsonResponse(status: number, body: unknown, headers?: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...(headers || {}) },
  });
}

function html403() {
  return new Response(
    '<HTML><HEAD><TITLE>Access Denied</TITLE></HEAD><BODY><H1>Access Denied</H1></BODY></HTML>',
    { status: 403, headers: { 'content-type': 'text/html' } },
  );
}

test('myntraCartCouponHeaders looks like a browser cart request', () => {
  const headers = myntraCartCouponHeaders('session=abc');
  assert.equal(headers.origin, 'https://www.myntra.com');
  assert.equal(headers.referer, 'https://www.myntra.com/checkout/cart');
  assert.equal(headers['user-agent'], MYNTRA_BROWSER_UA);
  assert.match(headers['user-agent'], /Chrome\//);
  assert.equal(headers['x-myntra-public-endpoint'], 'true');
  assert.equal(headers.cookie, 'session=abc');
  assert.equal(headers['sec-fetch-site'], 'same-origin');
});

test('formatFetchFailureMessage appends undici cause', () => {
  const err = Object.assign(new Error('fetch failed'), {
    cause: new Error('connect ETIMEDOUT'),
  });
  assert.equal(formatFetchFailureMessage(err), 'fetch failed (connect ETIMEDOUT)');
});

test('isRetryableCartFetchError covers 403, network, and abort', () => {
  assert.equal(isRetryableCartFetchError(Object.assign(new Error('x'), { status: 403 })), true);
  assert.equal(isRetryableCartFetchError(Object.assign(new Error('x'), { status: 429 })), true);
  assert.equal(isRetryableCartFetchError(Object.assign(new Error('x'), { status: 500 })), true);
  assert.equal(isRetryableCartFetchError(Object.assign(new Error('x'), { status: 400, retryable: false })), false);
  assert.equal(isRetryableCartFetchError(new Error('fetch failed')), true);
  assert.equal(isRetryableCartFetchError(Object.assign(new Error('aborted'), { name: 'AbortError' })), true);
});

test('retries after HTTP 403 then succeeds', async () => {
  const calls: Array<{ method?: string; headers: Headers }> = [];
  let attempt = 0;
  const fetchImpl: typeof fetch = async (_url, init) => {
    attempt += 1;
    calls.push({ method: init?.method, headers: new Headers(init?.headers) });
    if (attempt === 1) return html403();
    return jsonResponse(200, {
      count: 1,
      applicableCoupons: [{ code: 'BLINKDEAL8', description: '8% off' }],
    });
  };

  const result = await fetchMyntraCartCouponPayload({
    url: 'https://www.myntra.com/gateway/v1/cart/default/coupon/edit',
    timeoutMs: 5_000,
    cookie: 'a=1',
    fetchImpl,
    sleep: async () => undefined,
    retryDelayMs: 0,
  });

  assert.equal(attempt, 2);
  assert.equal(result.status, 200);
  assert.equal(calls[0]?.method, 'PUT');
  assert.equal(calls[0]?.headers.get('origin'), 'https://www.myntra.com');
  assert.equal(calls[0]?.headers.get('referer'), 'https://www.myntra.com/checkout/cart');
  assert.equal(calls[0]?.headers.get('user-agent'), MYNTRA_BROWSER_UA);
  assert.equal(
    (result.payload as { applicableCoupons: Array<{ code: string }> }).applicableCoupons[0]?.code,
    'BLINKDEAL8',
  );
});

test('retries after fetch failed then succeeds', async () => {
  let attempt = 0;
  const fetchImpl: typeof fetch = async () => {
    attempt += 1;
    if (attempt === 1) {
      throw Object.assign(new TypeError('fetch failed'), {
        cause: new Error('read ECONNRESET'),
      });
    }
    return jsonResponse(200, { applicableCoupons: [{ code: 'BLINKDEAL6', description: '6% off' }] });
  };

  const result = await fetchMyntraCartCouponPayload({
    url: 'https://www.myntra.com/gateway/v1/cart/default/coupon/edit',
    timeoutMs: 5_000,
    fetchImpl,
    sleep: async () => undefined,
    retryDelayMs: 0,
  });

  assert.equal(attempt, 2);
  assert.equal(result.status, 200);
});

test('throws HTTP 403 after retries are exhausted', async () => {
  let attempt = 0;
  const fetchImpl: typeof fetch = async () => {
    attempt += 1;
    return html403();
  };

  await assert.rejects(
    () => fetchMyntraCartCouponPayload({
      url: 'https://www.myntra.com/gateway/v1/cart/default/coupon/edit',
      timeoutMs: 5_000,
      fetchImpl,
      maxAttempts: 3,
      sleep: async () => undefined,
      retryDelayMs: 0,
    }),
    (error: unknown) => {
      assert.equal(attempt, 3);
      assert.ok(error instanceof Error);
      assert.match(error.message, /HTTP 403/);
      assert.equal((error as { status?: number }).status, 403);
      return true;
    },
  );
});
