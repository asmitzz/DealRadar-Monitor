import assert from 'node:assert/strict';
import test from 'node:test';
import {
  manualSupercoinPinsCallbackData,
  manualSupercoinPinsHtmlCallbackData,
} from '../src/lib/manual-supercoin-notify';
import {
  buildManualSupercoinPinsFilterHtml,
  manualSupercoinPinsHtmlFilename,
} from '../src/lib/manual-supercoin-pins-html';
import {
  manualSupercoinPinsPagerKeyboard,
  parseManualSupercoinPinsCallback,
} from '../src/lib/manual-supercoin-telegram-pins';

const PID = 'WATGX34ABY8V5GUU';

test('pins callback parses page and html modes', () => {
  assert.deepEqual(parseManualSupercoinPinsCallback(manualSupercoinPinsCallbackData(PID, 2)), {
    productId: PID,
    mode: 'page',
    page: 2,
  });
  assert.deepEqual(parseManualSupercoinPinsCallback(manualSupercoinPinsHtmlCallbackData(PID)), {
    productId: PID,
    mode: 'html',
    page: 0,
  });
  assert.equal(parseManualSupercoinPinsCallback('other:x'), null);
});

test('locations keyboard hides Filter at ≤25 pins and pages at 25/page', () => {
  const few = manualSupercoinPinsPagerKeyboard(PID, 0, 1, 20);
  assert.deepEqual(few, []);

  const exactPage = manualSupercoinPinsPagerKeyboard(PID, 0, 1, 25);
  assert.deepEqual(exactPage, []);

  const many = manualSupercoinPinsPagerKeyboard(PID, 0, 6, 138);
  assert.equal(many.length, 2);
  assert.equal(many[0]?.some(button => button.text.includes('Next')), true);
  assert.equal(many[1]?.[0]?.text, '🔍 Filter in browser');
  assert.equal(many[1]?.[0]?.callback_data, manualSupercoinPinsHtmlCallbackData(PID));
});

test('isPublicAppBaseUrl rejects localhost and private hosts', async () => {
  const { isPublicAppBaseUrl } = await import('../src/lib/manual-supercoin-telegram-pins');
  assert.equal(isPublicAppBaseUrl('http://127.0.0.1:3000'), false);
  assert.equal(isPublicAppBaseUrl('http://localhost:3000'), false);
  assert.equal(isPublicAppBaseUrl('https://deals.example.com'), true);
});

test('filter HTML embeds compact pins, Tapworthy mark, green theme, no PID', () => {
  const html = buildManualSupercoinPinsFilterHtml({
    productId: PID,
    label: 'Timex',
    title: 'Unltd. by TIMEX Group Analog Watch - For Women',
    seller: 'RetailNet',
    pins: [
      { pincode: '400001', place: 'Mumbai', seller: 'RetailNet', price: 2109, delivery: '17 Nov, Tuesday' },
      { pincode: '560001', place: 'Bengaluru', seller: 'RetailNet', price: 2109, delivery: '18 Nov, Wednesday' },
    ],
  });
  assert.match(html, /const D=/);
  assert.match(html, /400001/);
  assert.match(html, /Bengaluru/);
  assert.match(html, /#C6FF00/);
  assert.match(html, /#0B0D17/);
  assert.match(html, /Tapworthy/);
  assert.match(html, /viewBox="0 0 128 128"/);
  assert.match(html, /class="cards"/);
  assert.match(html, /Search pincode, city, seller/);
  assert.doesNotMatch(html, /PID ·/);
  assert.doesNotMatch(html, new RegExp(PID));
});

test('HTML filename uses nanoid-style id, not product id', () => {
  const name = manualSupercoinPinsHtmlFilename();
  assert.match(name, /^locations-[A-Za-z0-9_-]{12}\.html$/);
  assert.doesNotMatch(name, new RegExp(PID));
  assert.notEqual(manualSupercoinPinsHtmlFilename(), name);
});
