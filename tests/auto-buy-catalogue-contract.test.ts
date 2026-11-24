import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatAutoBuySseMessage,
  mapAutoBuyEventRow,
} from '../src/lib/extension-auto-buy-format';

/** Mirrors catalogue-poll-server `allowed` (header token). */
function allowed(token: string, headers: Record<string, string | undefined>) {
  if (!token) return true;
  const sent = String(
    headers['x-dealradar-extension-token'] || headers['x-extension-token'] || '',
  ).trim();
  return sent === token;
}

/** Mirrors GET /auto-buy?after= response builder. */
function legacyAutoBuyResponse(rows: Parameters<typeof mapAutoBuyEventRow>[0][], after: number) {
  const events = rows
    .map(mapAutoBuyEventRow)
    .filter((e) => e.id > after)
    .sort((a, b) => a.id - b.id);
  return { events };
}

test('legacy GET /auto-buy returns { events } with stable field names', () => {
  const body = legacyAutoBuyResponse([
    {
      id: 2,
      action: 'cancel',
      productId: 'PID2',
      messageId: 9,
      buyUrl: '',
      label: 'X',
      createdAt: '2026-11-24T08:01:00.000Z',
    },
    {
      id: 1,
      action: 'buy',
      productId: 'PID1',
      messageId: null,
      buyUrl: 'https://fkrt.co/a',
      label: 'A',
      createdAt: '2026-11-24T08:00:00.000Z',
    },
  ], 0);
  assert.equal(Object.keys(body).join(','), 'events');
  assert.equal(body.events.length, 2);
  assert.equal(body.events[0].id, 1);
  assert.deepEqual(Object.keys(body.events[0]).sort(), [
    'action',
    'buyUrl',
    'createdAt',
    'id',
    'label',
    'messageId',
    'productId',
  ]);
  const after = legacyAutoBuyResponse([
    { id: 1, action: 'buy', productId: 'PID1', messageId: null, buyUrl: '', label: '', createdAt: null },
    { id: 2, action: 'buy', productId: 'PID2', messageId: null, buyUrl: '', label: '', createdAt: null },
  ], 1);
  assert.equal(after.events.length, 1);
  assert.equal(after.events[0].id, 2);
});

test('SSE stream frames are EventSource-compatible', () => {
  const event = mapAutoBuyEventRow({
    id: 5,
    action: 'buy',
    productId: 'PID5',
    messageId: null,
    buyUrl: 'https://fkrt.co/b',
    label: 'B',
    createdAt: '2026-11-24T09:00:00.000Z',
  });
  const frame = formatAutoBuySseMessage(event);
  // Same shape catalogue sseEncodeEvent writes
  assert.equal(frame, `id: 5\ndata: ${JSON.stringify(event)}\n\n`);
  const parsed = JSON.parse(frame.match(/^id: 5\ndata: (.+)\n\n$/)?.[1] || '');
  assert.equal(parsed.productId, 'PID5');
});

test('catalogue auth: empty token allows; set token requires header', () => {
  assert.equal(allowed('', {}), true);
  assert.equal(allowed('secret', {}), false);
  assert.equal(allowed('secret', { 'x-dealradar-extension-token': 'secret' }), true);
  assert.equal(allowed('secret', { 'x-extension-token': 'secret' }), true);
  assert.equal(allowed('secret', { 'x-dealradar-extension-token': 'nope' }), false);
});
