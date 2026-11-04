import test from 'node:test';
import assert from 'node:assert/strict';
import { extractLinks, normalizeUrl, resolveShortLink } from '../src/lib/link-utils';

test('normalizes tracking parameters and fragments', () => {
  assert.equal(normalizeUrl('https://www.example.com/a/?utm_source=x&keep=yes#details'), 'https://www.example.com/a?keep=yes');
});

test('resolves a t.co redirect to its destination', async () => {
  const fetcher = (async () => new Response(null, { status: 302, headers: { location: 'https://www.myntra.com/product?utm_source=x' } })) as typeof fetch;
  assert.equal(await resolveShortLink('https://t.co/example', fetcher), 'https://www.myntra.com/product?utm_source=x');
});

test('keeps a t.co link when its destination cannot be resolved', async () => {
  const fetcher = (async () => { throw new Error('offline'); }) as typeof fetch;
  assert.equal(await resolveShortLink('https://t.co/example', fetcher), 'https://t.co/example');
});

test('falls back to GET when t.co does not redirect HEAD requests', async () => {
  const methods: string[] = [];
  const fetcher = (async (_input, init) => {
    methods.push(init?.method ?? 'GET');
    return init?.method === 'HEAD'
      ? new Response(null, { status: 200 })
      : new Response(null, { status: 302, headers: { location: 'https://link.amazon/example' } });
  }) as typeof fetch;
  assert.equal(await resolveShortLink('https://t.co/example', fetcher), 'https://link.amazon/example');
  assert.deepEqual(methods, ['HEAD', 'GET']);
});
test('extracts unique outbound links from post text', () => {
  const links = extractLinks('Deal https://shop.example/p?utm_medium=social then https://shop.example/p');
  assert.equal(links.length, 1); assert.equal(links[0].domain, 'shop.example'); assert.equal(links[0].normalizedUrl, 'https://shop.example/p');
});
