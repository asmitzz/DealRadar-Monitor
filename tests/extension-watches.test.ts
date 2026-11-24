import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EXTENSION_PROBE_SCAN_MIN_PERCENT,
  normalizeExtensionProductIds,
} from '../src/lib/extension-probe-scan';

test('normalizeExtensionProductIds uppercases, dedupes, and drops empties', () => {
  assert.deepEqual(
    normalizeExtensionProductIds(['abc123xyz0000001', 'ABC123XYZ0000001', '', null, '  def456  ']),
    ['ABC123XYZ0000001', 'DEF456'],
  );
  assert.deepEqual(normalizeExtensionProductIds(null), []);
  assert.deepEqual(normalizeExtensionProductIds('nope'), []);
});

test('extension probe scan documents the live >50% SuperCoins banner gate', () => {
  assert.equal(EXTENSION_PROBE_SCAN_MIN_PERCENT, 50);
});
