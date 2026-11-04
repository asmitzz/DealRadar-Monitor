import assert from 'node:assert/strict';
import test from 'node:test';
import { detectMarketplace, marketplacesForLinks } from '../src/lib/marketplace';

test('detects supported marketplaces from regular and short domains', () => {
  assert.equal(detectMarketplace('https://www.amazon.in/example').name, 'Amazon');
  assert.equal(detectMarketplace('https://link.amazon/example').name, 'Amazon');
  assert.equal(detectMarketplace('https://fkrt.co/example').name, 'Flipkart');
  assert.equal(detectMarketplace('https://fktr.in/example').name, 'Flipkart');
  assert.equal(detectMarketplace('https://ajiio.co/example').name, 'AJIO');
  assert.equal(detectMarketplace('https://www.myntra.com/example').name, 'Myntra');
});

test('marks unresolved X short links without guessing a merchant', () => {
  assert.deepEqual(detectMarketplace('https://t.co/example'), { name: 'Redirect', key: 'redirect' });
});

test('returns unique marketplace tags for a post', () => {
  const result = marketplacesForLinks(['https://amazon.in/one', 'https://www.amazon.in/two', 'https://myntra.com/three']);
  assert.deepEqual(result.map(item => item.name), ['Amazon', 'Myntra']);
});
