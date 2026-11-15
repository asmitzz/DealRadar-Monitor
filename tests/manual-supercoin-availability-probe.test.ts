import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isAvailableSomewhere,
  readAvailabilitySignals,
} from '../src/lib/manual-supercoin-availability-probe';

test('select delivery location is not the change button', () => {
  const html = `
    {"isLoggedIn":true}"ppd":{"finalPrice":8000}
    9102 SuperCoins cashback on this product
    "productActionButtonType":"NOTIFY_ME_V4"
    "text":"Notify Me"
    "text":"Select delivery location"
    "default_fk_pp_delivery_widget"
    "contentValue":"Change pincode to exchange item"
  `;
  const signals = readAvailabilitySignals(html);
  assert.equal(signals.banner, true);
  assert.equal(signals.notify, true);
  assert.equal(signals.addressControl, 'Select delivery location');
  assert.equal(signals.changeAddress, false);
});

test('a saved-address Change control is the change button', () => {
  const html = `
    {"isLoggedIn":true}"ppd":{"finalPrice":2000}
    1851 SuperCoins cashback on this product
    "productActionButtonType":"BUY_NOW"
    "text":"Change"
    default_fk_pp_delivery_widget
  `;
  const signals = readAvailabilitySignals(html);
  assert.equal(signals.notify, false);
  assert.equal(signals.addressControl, 'Change');
  assert.equal(signals.changeAddress, true);
  assert.equal(isAvailableSomewhere(signals), true);
});

test('banner + Buy Now without Change is available somewhere', () => {
  const html = `
    {"isLoggedIn":true}"ppd":{"finalPrice":2000}
    1851 SuperCoins cashback on this product
    "productActionButtonType":"BUY_NOW"
    "text":"Select delivery location"
    default_fk_pp_delivery_widget
  `;
  const signals = readAvailabilitySignals(html);
  assert.equal(signals.banner, true);
  assert.equal(signals.notify, false);
  assert.equal(signals.changeAddress, false);
  assert.equal(isAvailableSomewhere(signals), true);
});

test('Plus SuperCoins cashback counts as banner when cashback is over 50%', () => {
  const html = `
    {"isLoggedIn":true}"ppd":{"finalPrice":546}
    551 SuperCoins cashback with Plus
    "productActionButtonType":"BUY_NOW"
    "text":"Select delivery location"
    default_fk_pp_delivery_widget
  `;
  const signals = readAvailabilitySignals(html);
  assert.equal(signals.banner, true);
  assert.match(signals.bannerText ?? '', /551 SuperCoins cashback with/i);
  assert.equal(isAvailableSomewhere(signals), true);
});

test('SuperCoins cashback at or below 50% is not a banner', () => {
  const low = `
    {"isLoggedIn":true}"ppd":{"finalPrice":2000}
    551 SuperCoins cashback with Plus
    "productActionButtonType":"BUY_NOW"
    "text":"Select delivery location"
    default_fk_pp_delivery_widget
  `;
  const equal = `
    {"isLoggedIn":true}"ppd":{"finalPrice":1102}
    551 SuperCoins cashback on this product
    "productActionButtonType":"BUY_NOW"
    "text":"Select delivery location"
    default_fk_pp_delivery_widget
  `;
  assert.equal(readAvailabilitySignals(low).banner, false);
  assert.equal(readAvailabilitySignals(equal).banner, false);
  assert.equal(isAvailableSomewhere(readAvailabilitySignals(low)), false);
});

test('banner text without a parseable price is not treated as banner', () => {
  const html = `
    1851 SuperCoins cashback on this product
    "productActionButtonType":"BUY_NOW"
    "text":"Select delivery location"
    default_fk_pp_delivery_widget
  `;
  const signals = readAvailabilitySignals(html);
  assert.equal(signals.banner, false);
  assert.equal(signals.bannerText, null);
});

test('recommendation NOTIFY_ME does not shadow buy-box BUY_NOW', () => {
  const html = `
    {"isLoggedIn":true}"ppd":{"finalPrice":1399}
    1386 SuperCoins cashback with Plus
    "productActionButtonData_0":{"value":{"productActionButtonType":"BUY_NOW","text":"Buy now"}}
    "productActionButtonData_1":{"value":{"productActionButtonType":"CART_ADD","text":"Add to cart"}}
    "RECOMMENDATION":{"cta":{"productActionButtonType":"NOTIFY_ME","text":"Notify Me"}}
    "text":"Select delivery location"
    default_fk_pp_delivery_widget
  `;
  const signals = readAvailabilitySignals(html);
  assert.equal(signals.banner, true);
  assert.equal(signals.notify, false);
  assert.equal(isAvailableSomewhere(signals), true);
});

test('buy-box CHANGE_ADDRESS still passes when Notify Me is absent and cashback is over 50%', () => {
  const html = `
    {"isLoggedIn":true}"ppd":{"finalPrice":1399}
    1386 SuperCoins cashback with Plus
    "productActionButtonData_0":{"value":{"productActionButtonType":"BUY_NOW","text":"Buy now"}}
    "productActionButtonData_1":{"value":{"productActionButtonType":"CHANGE_ADDRESS","text":"Change Address"}}
    "text":"Select delivery location"
    default_fk_pp_delivery_widget
  `;
  const signals = readAvailabilitySignals(html);
  assert.equal(signals.banner, true);
  assert.equal(signals.notify, false);
  assert.equal(signals.changeAddress, true);
  assert.equal(isAvailableSomewhere(signals), true);
});

test('buy-box NOTIFY_ME wins over recommendation BUY_NOW', () => {
  const html = `
    {"isLoggedIn":true}"ppd":{"finalPrice":1499}
    1485 SuperCoins cashback on this product
    "productActionButtonData_0":{"value":{"productActionButtonType":"NOTIFY_ME","text":"Notify Me"}}
    "RECOMMENDATION":{"cta":{"productActionButtonType":"BUY_NOW","text":"Buy now"}}
    "text":"Select delivery location"
    default_fk_pp_delivery_widget
  `;
  const signals = readAvailabilitySignals(html);
  assert.equal(signals.notify, true);
  assert.equal(isAvailableSomewhere(signals), false);
});
