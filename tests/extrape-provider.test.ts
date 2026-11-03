import assert from 'node:assert/strict';
import test from 'node:test';
import { parseExtraPeResponse } from '../src/lib/extrape-provider';

test('extracts an ExtraPe link from a nested conversion response', () => {
  assert.equal(parseExtraPeResponse({ data: { convertedText: 'Share https://extrape.com/s/abc123 now' } }, 'https://shop.example/product'), 'https://extrape.com/s/abc123');
});

test('decodes the URL-encoded response returned by ExtraPe', () => {
  assert.equal(parseExtraPeResponse({ convertedText: 'https%3A%2F%2Ffkrt.co%2Fm56wkt', slug: 'flipkartearn' }, 'https://www.flipkart.com/product'), 'https://fkrt.co/m56wkt');
});

test('rejects a response without a converted link', () => {
  assert.throws(() => parseExtraPeResponse({ success: false }, 'https://shop.example/product'), /did not return/);
});

test('surfaces ExtraPe rejection details', () => {
  assert.throws(() => parseExtraPeResponse({ errorCode: 'INVALID_URL', errorMessage: 'Store is unsupported' }, 'https://shop.example/product'), /Store is unsupported/);
});
