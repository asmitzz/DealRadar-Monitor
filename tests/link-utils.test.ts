import test from 'node:test';
import assert from 'node:assert/strict';
import { extractLinks, normalizeUrl } from '../src/lib/link-utils';

test('normalizes tracking parameters and fragments', () => {
  assert.equal(normalizeUrl('https://www.example.com/a/?utm_source=x&keep=yes#details'), 'https://www.example.com/a?keep=yes');
});
test('extracts unique outbound links from post text', () => {
  const links = extractLinks('Deal https://shop.example/p?utm_medium=social then https://shop.example/p');
  assert.equal(links.length, 1); assert.equal(links[0].domain, 'shop.example'); assert.equal(links[0].normalizedUrl, 'https://shop.example/p');
});
