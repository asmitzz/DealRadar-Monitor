#!/usr/bin/env node
/**
 * Continuous BuyHatke worker for the Tapworthy catalogue.
 *
 * Every cycle it walks every live catalogue hit (all sections), asks the local
 * BuyHatke scraper (`.tmp/brand-hunt/serve.mjs`, no cache) for the current price
 * and 6-month low, and writes these onto each hit in the catalogue JSON:
 *
 *   price, bhLowest (6-month low), bhSignal (buy|fair|wait|high), bhRatio, bhUrl, bhCheckedAt
 *
 * The website reads these fields directly; it never calls BuyHatke itself.
 *
 *   node --env-file=.env scripts/bh-catalogue-worker.mjs
 *
 * Env:
 *   CATALOG_FILE   live catalogue (default data/tapworthy-public/brand-hunt.json)
 *   KNOWN_FILE     known pool, kept in sync (default data/tapworthy-public/brand-hunt-known.json)
 *   BH_SERVER      BuyHatke scraper base URL (default http://127.0.0.1:8766)
 *   BH_BATCH       items per scraper call, max 8 (default 8)
 *   BH_CYCLE_GAP_MS pause between full cycles (default 60000)
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const CATALOG_FILE = path.resolve(root, process.env.CATALOG_FILE || 'data/tapworthy-public/brand-hunt.json');
const KNOWN_FILE = path.resolve(root, process.env.KNOWN_FILE || 'data/tapworthy-public/brand-hunt-known.json');
const BH_SERVER = (process.env.BH_SERVER || 'http://127.0.0.1:8766').replace(/\/$/, '');
const BATCH = Math.max(1, Math.min(8, Number(process.env.BH_BATCH || 8)));
const CYCLE_GAP_MS = Math.max(5_000, Number(process.env.BH_CYCLE_GAP_MS || 60_000));

const log = (obj) => console.log(JSON.stringify({ at: new Date().toISOString(), ...obj }));

function stickerSignal(price, lowest) {
  if (price == null || lowest == null || lowest <= 0) return null;
  const ratio = price / lowest;
  if (ratio <= 1.1) return 'buy';
  if (ratio <= 1.5) return 'fair';
  if (ratio <= 2.0) return 'wait';
  return 'high';
}

function readJson(file) {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Write atomically: tmp file then rename. */
function writeJsonAtomic(file, data) {
  const tmp = `${file}.bhw.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

/** Apply per-PID updates to every section of a catalogue file (re-read first to limit clobbering). */
function applyUpdates(file, updates) {
  const doc = readJson(file);
  if (!doc?.sections) return 0;
  let touched = 0;
  for (const sec of Object.values(doc.sections)) {
    for (const hit of sec.hits || []) {
      const u = updates.get(hit.productId);
      if (!u) continue;
      Object.assign(hit, u);
      touched += 1;
    }
  }
  if (touched) writeJsonAtomic(file, doc);
  return touched;
}

const PRIORITY_SECTIONS = ['beauty', 'electronics', 'home'];

function orderedHits(liveDoc, knownDoc) {
  const allKeys = new Set([
    ...Object.keys(liveDoc?.sections || {}),
    ...Object.keys(knownDoc?.sections || {}),
  ]);
  const sectionOrder = [
    ...PRIORITY_SECTIONS.filter((k) => allKeys.has(k)),
    ...[...allKeys].filter((k) => !PRIORITY_SECTIONS.includes(k)),
  ];

  const seen = new Set();
  const out = [];
  for (const key of sectionOrder) {
    const combined = [
      ...(liveDoc?.sections?.[key]?.hits || []),
      ...(knownDoc?.sections?.[key]?.hits || []),
    ];
    const secItems = [];
    for (const h of combined) {
      if (!h?.productId || seen.has(h.productId)) continue;
      seen.add(h.productId);
      secItems.push({
        section: key,
        productId: h.productId,
        price: h.price,
        mrp: h.mrp,
        title: h.title,
        productUrl: h.productUrl,
        hasSignal: Boolean(h.bhSignal),
        checkedAt: h.bhCheckedAt ? Date.parse(h.bhCheckedAt) || 0 : 0,
      });
    }
    // Missing signals first, then oldest-checked first.
    secItems.sort((a, b) => Number(a.hasSignal) - Number(b.hasSignal) || a.checkedAt - b.checkedAt);
    out.push(...secItems);
  }
  return out;
}

async function scrape(items) {
  const res = await fetch(`${BH_SERVER}/api/bh-prices`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items, force: true }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) throw new Error(`bh_server_http_${res.status}`);
  const j = await res.json();
  return j.prices || {};
}

async function runCycle() {
  const started = Date.now();
  const catalog = readJson(CATALOG_FILE);
  const known = readJson(KNOWN_FILE);
  const items = orderedHits(catalog, known);
  const bySection = {};
  for (const it of items) bySection[it.section] = (bySection[it.section] || 0) + 1;
  log({ event: 'cycle_start', items: items.length, bySection });
  let ok = 0;
  let failed = 0;
  const now = new Date().toISOString();

  for (let i = 0; i < items.length; i += BATCH) {
    const batch = items.slice(i, i + BATCH);
    let prices = {};
    try {
      prices = await scrape(batch);
    } catch (e) {
      failed += batch.length;
      log({ event: 'batch_error', error: String(e?.message || e) });
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }

    const updates = new Map();
    for (const it of batch) {
      const row = prices[it.productId];
      if (!row?.ok || !(row.bhLowest > 0)) {
        failed += 1;
        continue;
      }
      const price = it.price > 0 ? it.price : (row.price > 0 ? row.price : null);
      const update = {
        bhLowest: row.bhLowest,
        bhSignal: stickerSignal(price, row.bhLowest),
        bhRatio: price ? Math.round((price / row.bhLowest) * 100) / 100 : null,
        bhUrl: row.bhUrl ?? null,
        bhCheckedAt: now,
      };
      if (!(it.price > 0) && row.price > 0) update.price = row.price;
      if (row.mrp > 0) update.mrp = row.mrp;
      updates.set(it.productId, update);
      ok += 1;
    }

    if (updates.size) {
      applyUpdates(CATALOG_FILE, updates);
      if (fs.existsSync(KNOWN_FILE)) applyUpdates(KNOWN_FILE, updates);
    }
  }

  log({ event: 'cycle_done', items: items.length, ok, failed, seconds: Math.round((Date.now() - started) / 1000) });
}

process.on('unhandledRejection', (e) => log({ event: 'unhandled', error: String(e?.stack || e) }));

log({ event: 'start', catalog: CATALOG_FILE, bhServer: BH_SERVER, batch: BATCH, cycleGapMs: CYCLE_GAP_MS });
for (;;) {
  try {
    await runCycle();
  } catch (e) {
    log({ event: 'cycle_error', error: String(e?.stack || e) });
  }
  await new Promise((r) => setTimeout(r, CYCLE_GAP_MS));
}
