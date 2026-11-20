import assert from 'node:assert/strict';
import test from 'node:test';
import {
  emptyBlinkDealAppStatus,
  nextBlinkDealAppStatus,
  parseBlinkDealAppStatus,
} from '../src/lib/blinkdeal-status';

test('parseBlinkDealAppStatus reads status + last_active from JSON', () => {
  const parsed = parseBlinkDealAppStatus(JSON.stringify({
    status: 'active',
    last_active: '2026-11-20T10:00:00.000Z',
    last_ended_at: null,
    coupon_codes: ['BLINKDEAL8'],
    signature: 'sig-1',
  }));
  assert.equal(parsed.status, 'active');
  assert.equal(parsed.last_active, '2026-11-20T10:00:00.000Z');
  assert.equal(parsed.last_ended_at, null);
  assert.deepEqual(parsed.coupon_codes, ['BLINKDEAL8']);
  assert.equal(parsed.signature, 'sig-1');
});

test('nextBlinkDealAppStatus stamps last_active on activate and last_ended_at on expire', () => {
  const activatedAt = new Date('2026-11-20T10:00:00.000Z');
  const endedAt = new Date('2026-11-20T10:05:00.000Z');

  const live = nextBlinkDealAppStatus(emptyBlinkDealAppStatus(), {
    active: true,
    couponCodes: ['BLINKDEAL8'],
    signature: 'sig-live',
    at: activatedAt,
  });
  assert.equal(live.status, 'active');
  assert.equal(live.last_active, activatedAt.toISOString());
  assert.equal(live.last_ended_at, null);

  const stillLive = nextBlinkDealAppStatus(live, {
    active: true,
    couponCodes: ['BLINKDEAL8', 'BLINKDEAL60'],
    signature: 'sig-live-2',
    at: new Date('2026-11-20T10:02:00.000Z'),
  });
  assert.equal(stillLive.status, 'active');
  assert.equal(stillLive.last_active, activatedAt.toISOString());
  assert.deepEqual(stillLive.coupon_codes, ['BLINKDEAL8', 'BLINKDEAL60']);

  const ended = nextBlinkDealAppStatus(stillLive, {
    active: false,
    couponCodes: [],
    signature: 'sig-end',
    at: endedAt,
  });
  assert.equal(ended.status, 'inactive');
  assert.equal(ended.last_active, activatedAt.toISOString());
  assert.equal(ended.last_ended_at, endedAt.toISOString());

  const stillEnded = nextBlinkDealAppStatus(ended, {
    active: false,
    couponCodes: [],
    signature: 'sig-end-2',
    at: new Date('2026-11-20T10:10:00.000Z'),
  });
  assert.equal(stillEnded.last_active, activatedAt.toISOString());
  assert.equal(stillEnded.last_ended_at, endedAt.toISOString());
});
