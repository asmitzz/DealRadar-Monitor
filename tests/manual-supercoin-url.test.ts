import assert from 'node:assert/strict';
import test from 'node:test';
import {
  flipkartCanonicalProductUrl,
  isStubFlipkartProductTitle,
  isStubFlipkartProductUrl,
  pickFlipkartProductTitle,
} from '../src/lib/flipkart-supercoins';
import {
  pidFromProductHtml,
  pidFromProductUrl,
  withFlipkartProductPid,
} from '../src/lib/manual-supercoin-watches';

test('recovers pid from Flipkart product HTML when the share URL omits ?pid=', () => {
  const html = '{"productId":"WATGX34AKBGH98PG","pid":"WATGX34AKBGH98PG"}/sellers?pid=WATGX34AKBGH98PG';
  assert.equal(pidFromProductHtml(html), 'WATGX34AKBGH98PG');
});

test('attaches pid to a /p/itm share link', () => {
  const share = 'https://www.flipkart.com/unltd-timex-group-analog-watch-women/p/itm9e8554bb459b9';
  assert.equal(pidFromProductUrl(share), null);
  assert.equal(
    withFlipkartProductPid(share, 'WATGX34AKBGH98PG'),
    'https://www.flipkart.com/unltd-timex-group-analog-watch-women/p/itm9e8554bb459b9?pid=WATGX34AKBGH98PG',
  );
});

test('detects stub Flipkart shells and Store Online titles', () => {
  assert.equal(isStubFlipkartProductUrl('https://www.flipkart.com/a/p/i?pid=WATHGGFDDYGV6TJC'), true);
  assert.equal(isStubFlipkartProductUrl('https://www.flipkart.com/x/p/x?pid=WATHGGFDDYGV6TJC'), true);
  assert.equal(isStubFlipkartProductUrl('https://www.flipkart.com/casio-watch/p/itmabc?pid=WATHGGFDDYGV6TJC'), false);
  assert.equal(isStubFlipkartProductTitle('X Store Online - Buy X Online at Best Price in India'), true);
  assert.equal(isStubFlipkartProductTitle('I Store Online - Buy I Online at Best Price in India'), true);
  assert.equal(isStubFlipkartProductTitle('CASIO G-SHOCK Analog-Digital Watch - For Women'), false);
  assert.equal(
    flipkartCanonicalProductUrl('WATHGGFDDYGV6TJC'),
    'https://www.flipkart.com/product/p/itmwathggfddygv6tjc?pid=WATHGGFDDYGV6TJC',
  );
});

test('prefers non-stub product titles from HTML', () => {
  const html = '<title>I Store Online - Buy I Online at Best Price in India | Flipkart.com</title>'
    + '<meta property="og:title" content="CASIO GMA-P2110-7ADR G-SHOCK WOMEN Analog-Digital Watch - For Women | Flipkart.com">';
  assert.equal(
    pickFlipkartProductTitle(html, 'fallback'),
    'CASIO GMA-P2110-7ADR G-SHOCK WOMEN Analog-Digital Watch - For Women',
  );
});
