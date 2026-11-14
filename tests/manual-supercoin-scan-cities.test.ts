import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

test('scan city subset keeps NCR/metros plus the Tier C allowlist and drops the rest', () => {
  const full = JSON.parse(
    readFileSync(path.join(process.cwd(), 'data', 'india-city-pincodes.json'), 'utf8'),
  ) as Array<{ place: string; pincode: string }>;
  const scan = JSON.parse(
    readFileSync(path.join(process.cwd(), 'data', 'manual-supercoin-scan-city-pincodes.json'), 'utf8'),
  ) as Array<{ place: string; pincode: string }>;

  assert.equal(full.length, 144);
  assert.ok(scan.length < full.length);
  assert.equal(scan.length, 84);

  const scanPlaces = new Set(scan.map(row => row.place));
  for (const place of [
    'Delhi', 'Mumbai', 'Bengaluru',
    'Warangal', 'Vijayawada', 'Ujjain', 'Vapi', 'Ambala', 'Gandhinagar',
    'Kalyan', 'Jamshedpur', 'Jamnagar', 'Tirupati', 'Howrah', 'Cuttack',
    'Hubballi', 'Puducherry',
    'Raipur', 'Bilaspur', 'Bhawanipatna', 'Sambalpur',
  ]) {
    assert.ok(scanPlaces.has(place), `expected scan set to keep ${place}`);
  }
  for (const place of ['Leh', 'Port Blair', 'Agartala', 'Kohima', 'Shimla']) {
    assert.equal(scanPlaces.has(place), false, `expected scan set to drop ${place}`);
  }
});
