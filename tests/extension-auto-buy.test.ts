import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AUTO_BUY_NOTIFY_CHANNEL,
  publishExtensionAutoBuyEvent,
  setExtensionAutoBuyQueryForTests,
} from '../src/lib/extension-auto-buy';
import {
  EXTENSION_AUTO_BUY_POLICY,
  PROBE_NOTIFY_PHASE_ORDER,
  assertProbeNotifyPhaseOrder,
  autoBuyListens,
  buildAutoBuyInsertValues,
  formatAutoBuySseMessage,
  mapAutoBuyEventRow,
  normalizeAutoBuyProductId,
  sameAutoBuyEvent,
  shouldCancelExtensionOnFlickerRetract,
  shouldCancelExtensionOnTelegramOutcome,
} from '../src/lib/extension-auto-buy-format';

test('policy: Buy on Alert independent of Telegram; flicker ok cancels', () => {
  assert.equal(EXTENSION_AUTO_BUY_POLICY.publishBeforeTelegram, true);
  assert.equal(EXTENSION_AUTO_BUY_POLICY.cancelOnTelegramSkipOrFail, false);
  assert.equal(EXTENSION_AUTO_BUY_POLICY.cancelOnFlickerRetractOk, true);
  assert.equal(shouldCancelExtensionOnTelegramOutcome(false), false);
  assert.equal(shouldCancelExtensionOnTelegramOutcome(true), false);
  assert.equal(shouldCancelExtensionOnFlickerRetract(true), true);
  assert.equal(shouldCancelExtensionOnFlickerRetract(false), false);
});

test('probe notify phase order matches requirements (buy before TG, stock last)', () => {
  assert.deepEqual([...PROBE_NOTIFY_PHASE_ORDER], [
    'resolve_buy_url',
    'publish_extension_buy',
    'telegram_send',
    'arm_flicker_or_rollback',
    'stock_write',
  ]);
  assert.ok(
    PROBE_NOTIFY_PHASE_ORDER.indexOf('publish_extension_buy')
      < PROBE_NOTIFY_PHASE_ORDER.indexOf('telegram_send'),
  );
  assert.ok(
    PROBE_NOTIFY_PHASE_ORDER.indexOf('telegram_send')
      < PROBE_NOTIFY_PHASE_ORDER.indexOf('stock_write'),
  );
  assert.doesNotThrow(() => assertProbeNotifyPhaseOrder([
    'resolve_buy_url',
    'publish_extension_buy',
    'telegram_send',
    'stock_write',
  ]));
  assert.throws(() => assertProbeNotifyPhaseOrder([
    'telegram_send',
    'publish_extension_buy',
  ]));
});

test('normalize + insert values: uppercase pid, null messageId, truncates', () => {
  assert.equal(normalizeAutoBuyProductId('  watx  '), 'WATX');
  assert.equal(buildAutoBuyInsertValues({ action: 'buy', productId: '' }), null);
  const values = buildAutoBuyInsertValues({
    action: 'buy',
    productId: 'watgkHHBTRGYG26M',
    messageId: null,
    buyUrl: 'https://fkrt.co/x',
    label: 'Titan',
  });
  assert.deepEqual(values, ['buy', 'WATGKHHBTRGYG26M', null, 'https://fkrt.co/x', 'Titan']);
  const long = 'u'.repeat(2500);
  const truncated = buildAutoBuyInsertValues({
    action: 'cancel',
    productId: 'PID1234567890ABCD',
    messageId: 42.9,
    buyUrl: long,
    label: 'L'.repeat(400),
  });
  assert.equal(truncated?.[0], 'cancel');
  assert.equal(truncated?.[2], 42);
  assert.equal(truncated?.[3]?.length, 2000);
  assert.equal(truncated?.[4]?.length, 300);
});

test('mapAutoBuyEventRow + SSE payload match catalogue /auto-buy shape', () => {
  const event = mapAutoBuyEventRow({
    id: '17',
    action: 'buy',
    productId: 'WATGKHHBTRGYG26M',
    messageId: null,
    buyUrl: 'https://fkrt.co/x',
    label: 'Titan',
    createdAt: '2026-11-24T08:00:00.000Z',
  });
  assert.deepEqual(event, {
    id: 17,
    action: 'buy',
    productId: 'WATGKHHBTRGYG26M',
    messageId: null,
    buyUrl: 'https://fkrt.co/x',
    label: 'Titan',
    createdAt: '2026-11-24T08:00:00.000Z',
  });
  const cancel = mapAutoBuyEventRow({
    id: 18,
    action: 'cancel',
    productId: 'WATGKHHBTRGYG26M',
    messageId: 1362,
    buyUrl: '',
    label: '',
    createdAt: null,
  });
  assert.equal(cancel.action, 'cancel');
  assert.equal(cancel.messageId, 1362);
  // Legacy poll: { events: [...] }
  assert.deepEqual({ events: [event] }.events[0].productId, 'WATGKHHBTRGYG26M');
  // SSE EventSource wire
  const wire = formatAutoBuySseMessage(event);
  assert.match(wire, /^id: 17\ndata: /);
  assert.match(wire, /\n\n$/);
  const data = JSON.parse(wire.split('\n')[1].slice('data: '.length));
  assert.equal(data.id, 17);
  assert.equal(data.action, 'buy');
});

test('autoBuyListens: null=all, empty=none, partial, all-selected', () => {
  assert.equal(autoBuyListens(null, 'AAA'), true);
  assert.equal(autoBuyListens(new Set(), 'AAA'), false);
  assert.equal(autoBuyListens(new Set(['AAA', 'BBB']), 'aaa'), true);
  assert.equal(autoBuyListens(new Set(['AAA']), 'BBB'), false);
  assert.equal(autoBuyListens(new Set(['AAA', 'BBB']), 'CCC', 2), true);
});

test('sameAutoBuyEvent falls back to productId when messageId missing', () => {
  assert.equal(
    sameAutoBuyEvent({ messageId: null, productId: 'AAA' }, { messageId: 9, productId: 'aaa' }),
    true,
  );
  assert.equal(
    sameAutoBuyEvent({ messageId: 1, productId: 'AAA' }, { messageId: 2, productId: 'AAA' }),
    false,
  );
  assert.equal(
    sameAutoBuyEvent({ messageId: 5, productId: 'AAA' }, { messageId: 5, productId: 'BBB' }),
    true,
  );
});

test('publishExtensionAutoBuyEvent INSERT then pg_notify; skips empty pid', async () => {
  const calls: { sql: string; values: unknown[] }[] = [];
  setExtensionAutoBuyQueryForTests(async (sql, values = []) => {
    calls.push({ sql, values });
    if (/CREATE TABLE/i.test(sql)) return { rows: [] };
    if (/INSERT/i.test(sql)) return { rows: [{ id: '101' }] };
    if (/pg_notify/i.test(sql)) return { rows: [] };
    return { rows: [] };
  });
  try {
    await publishExtensionAutoBuyEvent({ action: 'buy', productId: '  ' });
    assert.equal(calls.length, 0);

    await publishExtensionAutoBuyEvent({
      action: 'buy',
      productId: 'wat1',
      messageId: null,
      buyUrl: 'https://fkrt.co/y',
      label: 'Demo',
    });
    assert.equal(AUTO_BUY_NOTIFY_CHANNEL, 'extension_auto_buy');
    assert.ok(calls.some((c) => /CREATE TABLE/i.test(c.sql)));
    const insert = calls.find((c) => /INSERT/i.test(c.sql));
    assert.ok(insert);
    assert.deepEqual(insert?.values, ['buy', 'WAT1', null, 'https://fkrt.co/y', 'Demo']);
    const notify = calls.find((c) => /pg_notify/i.test(c.sql));
    assert.ok(notify);
    assert.deepEqual(notify?.values, ['extension_auto_buy', '101']);
    // INSERT before NOTIFY
    assert.ok(calls.findIndex((c) => /INSERT/i.test(c.sql)) < calls.findIndex((c) => /pg_notify/i.test(c.sql)));
  } finally {
    setExtensionAutoBuyQueryForTests(null);
  }
});

test('publish cancel for flicker retract still notifies SSE channel', async () => {
  const calls: { sql: string; values: unknown[] }[] = [];
  setExtensionAutoBuyQueryForTests(async (sql, values = []) => {
    calls.push({ sql, values });
    if (/CREATE TABLE/i.test(sql)) return { rows: [] };
    if (/INSERT/i.test(sql)) return { rows: [{ id: '202' }] };
    return { rows: [] };
  });
  try {
    assert.equal(shouldCancelExtensionOnFlickerRetract(true), true);
    await publishExtensionAutoBuyEvent({
      action: 'cancel',
      productId: 'WATFLICKER',
      messageId: 1366,
      label: 'Blink',
    });
    const insert = calls.find((c) => /INSERT/i.test(c.sql));
    assert.deepEqual(insert?.values?.slice(0, 3), ['cancel', 'WATFLICKER', 1366]);
    assert.ok(calls.some((c) => /pg_notify/i.test(c.sql)));
  } finally {
    setExtensionAutoBuyQueryForTests(null);
  }
});

test('pg_notify failure must not throw after successful INSERT', async () => {
  setExtensionAutoBuyQueryForTests(async (sql) => {
    if (/CREATE TABLE/i.test(sql)) return { rows: [] };
    if (/INSERT/i.test(sql)) return { rows: [{ id: '303' }] };
    if (/pg_notify/i.test(sql)) throw new Error('notify down');
    return { rows: [] };
  });
  try {
    await assert.doesNotReject(() => publishExtensionAutoBuyEvent({
      action: 'buy',
      productId: 'WATNOTIFYFAIL',
    }));
  } finally {
    setExtensionAutoBuyQueryForTests(null);
  }
});
