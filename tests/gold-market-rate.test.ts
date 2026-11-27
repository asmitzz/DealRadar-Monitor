import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearGoldMarketRateCache,
  compareProductRateToMarket,
  fetchIndian24kGoldMarketRate,
  formatVsMarketSummary,
  parseDharunBullion24k,
} from '../src/lib/gold-market-rate';

const samplePayload = {
  data: {
    date: '2026-11-26',
    rates: [
      {
        metal: 'gold',
        purity: '999',
        karat: '24K',
        session: 'PM',
        rupees: 130_000,
        unit: '10 grams',
        perGram: 13_000,
      },
      {
        metal: 'gold',
        purity: '916',
        karat: '22K',
        session: 'PM',
        perGram: 11_916,
      },
    ],
  },
  meta: {
    source: {
      name: 'IBJA',
      url: 'https://ibjarates.com/',
      attribution: 'IBJA rates without GST',
    },
  },
};

test('parseDharunBullion24k picks 999 / 24K and adds 3% GST', () => {
  const rate = parseDharunBullion24k(samplePayload, '2026-11-26T12:00:00.000Z');
  assert.ok(rate);
  assert.equal(rate!.ratePerGramExGst, 13_000);
  assert.equal(rate!.ratePerGram, 13_390); // 13000 * 1.03
  assert.equal(rate!.gstRate, 0.03);
  assert.equal(rate!.karat, '24K');
  assert.equal(rate!.sourceName, 'IBJA + 3% GST');
});

test('compareProductRateToMarket normalizes via fine-gram rates', () => {
  const below = compareProductRateToMarket(12_200, 13_000);
  assert.ok(below);
  assert.equal(below!.belowMarket, true);
  assert.equal(below!.label, 'BELOW MARKET');
  assert.equal(Math.round(below!.deltaPerGram), -800);
  assert.match(formatVsMarketSummary(below!), /BELOW MARKET/);

  const above = compareProductRateToMarket(13_500, 13_000);
  assert.ok(above);
  assert.equal(above!.belowMarket, false);
  assert.equal(above!.label, 'ABOVE MARKET');
});

test('fetchIndian24kGoldMarketRate caches and never fabricates on hard failure', async () => {
  clearGoldMarketRateCache();
  let calls = 0;
  const okFetcher: typeof fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify(samplePayload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const first = await fetchIndian24kGoldMarketRate(okFetcher);
  assert.equal(first.ok, true);
  assert.equal(first.rate?.ratePerGramExGst, 13_000);
  assert.equal(first.rate?.ratePerGram, 13_390);
  assert.equal(first.rate?.cached, false);

  const second = await fetchIndian24kGoldMarketRate(okFetcher);
  assert.equal(second.ok, true);
  assert.equal(second.rate?.cached, true);
  assert.equal(calls, 1);

  clearGoldMarketRateCache();
  const failFetcher: typeof fetch = async () => {
    throw new Error('network down');
  };
  const failed = await fetchIndian24kGoldMarketRate(failFetcher);
  assert.equal(failed.ok, false);
  assert.equal(failed.rate, null);
  assert.match(failed.error ?? '', /network down/);
});
