import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAvailabilityPost, composeHookPost, fallbackHookBody, hookUsesOnlyKnownNumbers, verifiedFacts, xWeightedLength, X_LIMIT, type XThreadInput } from '../src/lib/x-thread-copy';

const sample: XThreadInput = {
  title: 'Titan Automatic Watch',
  price: 7993,
  seller: 'Titan',
  productUrl: 'https://fkrt.co/example',
  checked: 143,
  deliverable: [
    { pincode: '751001', place: 'Bhubaneswar', delivery: 'Delivery by tomorrow' },
    { pincode: '753001', place: 'Cuttack', delivery: 'Delivery by Friday' },
  ],
};

test('weights a product link as 23 characters', () => {
  assert.equal(xWeightedLength('See it\n\nhttps://www.flipkart.com/very/long/product/url?pid=ABCDEFGHIJKLMNOP'), 'See it\n\n'.length + 23);
});

test('fallback hook leads with the price and points at the pincode reply', () => {
  const hook = fallbackHookBody(sample);
  assert.match(hook, /^₹7,993\./);
  assert.match(hook, /Bhubaneswar/);
  assert.match(hook, /next/i);
  assert.equal(hookUsesOnlyKnownNumbers(hook, verifiedFacts(sample)), true);
});

test('empty delivery stays factual about the checked pincodes', () => {
  const hook = fallbackHookBody({ ...sample, deliverable: [] });
  assert.match(hook, /143 major-city pincodes/);
  assert.match(hook, /None can take delivery/);
  assert.doesNotMatch(hook, /India cannot|sold out|hurry/i);
});

test('composed hook stays inside the weighted limit and discloses the link once', () => {
  const post = composeHookPost(`${'word '.repeat(80)} https://evil.example #Affiliate`, sample.productUrl);
  assert.ok(xWeightedLength(post) <= X_LIMIT);
  assert.equal(post.split(sample.productUrl).length - 1, 1);
  assert.ok(post.endsWith('#Affiliate'));
  assert.equal(post.includes('evil.example'), false);
});

test('availability reply puts the fastest city first and stays within 280', () => {
  const post = buildAvailabilityPost(sample.deliverable, sample.checked);
  assert.match(post, /^Where it delivers/);
  assert.ok(post.indexOf('Bhubaneswar') < post.indexOf('Cuttack'));
  assert.match(post, /751001/);
  assert.ok(xWeightedLength(post) <= X_LIMIT);
});

test('a long city list is cut with a remainder instead of overflowing', () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({
    pincode: String(110001 + index),
    place: `City ${index + 1}`,
    delivery: 'Delivery by 20 Nov',
  }));
  const post = buildAvailabilityPost(rows, 143);
  assert.match(post, /more city pincodes/);
  assert.ok(xWeightedLength(post) <= X_LIMIT);
  assert.equal(post.includes('110040'), false);
});

test('rejects a hook that invents a price', () => {
  assert.equal(hookUsesOnlyKnownNumbers('Now ₹999.', verifiedFacts(sample)), false);
});
