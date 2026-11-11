import assert from 'node:assert/strict';
import test from 'node:test';
import { pickBestInstamartCoupon } from '../src/lib/instamart-coupons';

test('picks the highest-net-saving Instamart cart coupon for a list price', () => {
  const offers = [
    { type: 'cart_coupon', code: 'YESGOLD', percentage: 5, maximumDiscount: 1000, minimumOrder: 4999, text: '5% off up to ₹1,000 on ₹4,999+' },
    { type: 'cart_coupon', code: 'RBLGOLD', percentage: 7.5, maximumDiscount: 1000, minimumOrder: 7999, text: '7.5% off up to ₹1,000 on ₹7,999+', note: 'RBL Cards' },
  ];
  const best = pickBestInstamartCoupon(14799, offers);
  assert.equal(best?.code, 'RBLGOLD');
  assert.equal(best?.saving, 1000);
  assert.equal(best?.price, 13799);
  const mid = pickBestInstamartCoupon(6000, offers);
  assert.equal(mid?.code, 'YESGOLD');
  assert.equal(mid?.saving, 300);
});
