#!/usr/bin/env node
/**
 * Continuous BuyHatke worker for the Tapworthy catalogue.
 *
 * Each batch is picked fresh from the catalogue: live hits without a signal first,
 * then live hits older than BH_STALE_MS, then hidden known-pool rows. It asks the
 * local BuyHatke scraper (`.tmp/brand-hunt/serve.mjs`, no cache) for the current
 * price and 6-month low, and writes these onto each hit in the catalogue JSON:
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
 *   REDEEM_FILE    live redeem catalogue (default data/tapworthy-public/redeem.json)
 *   BH_SERVER      BuyHatke scraper base URL (default http://127.0.0.1:8766)
 *   BH_BATCH       items per scraper call, max 8 (default 8)
 *   BH_CYCLE_GAP_MS idle pause when nothing is due (default 60000)
 *   BH_STALE_MS    refresh age for rows that already have a signal (default 2h)
 *   BH_REDEEM_STALE_MS  refresh age for redeem rows (default 6h)
 *   BH_PARALLEL    concurrent scraper batches, max 4 (default 2)
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const CATALOG_FILE = path.resolve(root, process.env.CATALOG_FILE || 'data/tapworthy-public/brand-hunt.json');
const KNOWN_FILE = path.resolve(root, process.env.KNOWN_FILE || 'data/tapworthy-public/brand-hunt-known.json');
const REDEEM_FILE = path.resolve(root, process.env.REDEEM_FILE || 'data/tapworthy-public/redeem.json');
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

const STALE_MS = Math.max(10 * 60_000, Number(process.env.BH_STALE_MS || 2 * 60 * 60_000));
const REDEEM_STALE_MS = Math.max(STALE_MS, Number(process.env.BH_REDEEM_STALE_MS || 6 * 60 * 60_000));
const PARALLEL = Math.max(1, Math.min(4, Number(process.env.BH_PARALLEL || 2)));

/** Repeated BuyHatke misses back off so they cannot starve the rest of the queue. */
const failures = new Map();
function failBackoffMs(count) {
  return Math.min(2 * 60 * 60_000, 5 * 60_000 * 2 ** Math.max(0, count - 1));
}
function inBackoff(pid, now) {
  const f = failures.get(pid);
  return Boolean(f && now - f.at < failBackoffMs(f.count));
}

function toItem(h, section, live, redeem = false) {
  return {
    section,
    live,
    redeem,
    productId: h.productId,
    price: h.price,
    mrp: h.mrp,
    title: h.title,
    productUrl: h.productUrl,
    hasSignal: Boolean(h.bhSignal),
    checkedAt: h.bhCheckedAt ? Date.parse(h.bhCheckedAt) || 0 : 0,
  };
}

/**
 * Tiers: live cashback without a signal (shows "Price unavailable") → live cashback stale →
 * redeem missing/stale → hidden known-pool rows missing/stale → everything else oldest first.
 * Redeem sits below cashback so its ~3k rows cannot starve the cashback refresh.
 */
const FRESH_TIER = 4;
function tierOf(it, now) {
  if (it.redeem) return !it.hasSignal || now - it.checkedAt >= REDEEM_STALE_MS ? 2 : FRESH_TIER;
  const stale = now - it.checkedAt >= STALE_MS;
  if (it.live && !it.hasSignal) return 0;
  if (it.live && stale) return 1;
  if (!it.hasSignal || stale) return 3;
  return FRESH_TIER;
}

function allItems(liveDoc, knownDoc, redeemDoc) {
  const seen = new Set();
  const out = [];
  for (const [key, sec] of Object.entries(liveDoc?.sections || {})) {
    for (const h of sec?.hits || []) {
      if (!h?.productId || seen.has(h.productId)) continue;
      seen.add(h.productId);
      out.push(toItem(h, key, true));
    }
  }
  for (const [key, sec] of Object.entries(knownDoc?.sections || {})) {
    for (const h of sec?.hits || []) {
      if (!h?.productId || seen.has(h.productId)) continue;
      seen.add(h.productId);
      out.push(toItem(h, key, false));
    }
  }
  for (const [key, sec] of Object.entries(redeemDoc?.sections || {})) {
    for (const h of sec?.hits || []) {
      if (!h?.productId || seen.has(h.productId)) continue;
      seen.add(h.productId);
      out.push(toItem(h, key, true, true));
    }
  }
  return out;
}

function readAll() {
  return allItems(readJson(CATALOG_FILE), readJson(KNOWN_FILE), readJson(REDEEM_FILE));
}

function pickBatch(inFlight) {
  const now = Date.now();
  const items = readAll()
    .filter((it) => !inFlight.has(it.productId) && !inBackoff(it.productId, now))
    .map((it) => ({ it, tier: tierOf(it, now) }));
  items.sort((a, b) => a.tier - b.tier || a.it.checkedAt - b.it.checkedAt);
  return items.slice(0, BATCH).map(({ it, tier }) => ({ ...it, tier }));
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

const stats = { ok: 0, failed: 0, since: Date.now() };

function markFailed(pid) {
  const prev = failures.get(pid);
  failures.set(pid, { count: (prev?.count || 0) + 1, at: Date.now() });
  stats.failed += 1;
}

async function runBatch(batch) {
  const now = new Date().toISOString();
  let prices = {};
  try {
    prices = await scrape(batch);
  } catch (e) {
    for (const it of batch) markFailed(it.productId);
    log({ event: 'batch_error', error: String(e?.message || e) });
    await new Promise((r) => setTimeout(r, 2000));
    return;
  }

  {
    const updates = new Map();
    for (const it of batch) {
      const row = prices[it.productId];
      if (!row?.ok || !(row.bhLowest > 0)) {
        markFailed(it.productId);
        continue;
      }
      failures.delete(it.productId);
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
      stats.ok += 1;
    }

    if (updates.size) {
      applyUpdates(CATALOG_FILE, updates);
      if (fs.existsSync(KNOWN_FILE)) applyUpdates(KNOWN_FILE, updates);
      if (fs.existsSync(REDEEM_FILE)) applyUpdates(REDEEM_FILE, updates);
    }
  }
}

process.on('unhandledRejection', (e) => log({ event: 'unhandled', error: String(e?.stack || e) }));

log({ event: 'start', catalog: CATALOG_FILE, bhServer: BH_SERVER, batch: BATCH, parallel: PARALLEL, staleMs: STALE_MS });

const inFlight = new Set();
setInterval(() => {
  const now = Date.now();
  const items = readAll();
  const tiers = [0, 0, 0, 0, 0];
  for (const it of items) tiers[tierOf(it, now)] += 1;
  log({ event: 'progress', ok: stats.ok, failed: stats.failed, backoff: failures.size, liveMissing: tiers[0], liveStale: tiers[1], redeemDue: tiers[2], knownDue: tiers[3], fresh: tiers[FRESH_TIER] });
}, 5 * 60_000).unref();

async function lane() {
  for (;;) {
    let batch = [];
    try {
      batch = pickBatch(inFlight);
      if (!batch.length || batch.every((it) => it.tier === FRESH_TIER)) {
        await new Promise((r) => setTimeout(r, CYCLE_GAP_MS));
        continue;
      }
      for (const it of batch) inFlight.add(it.productId);
      await runBatch(batch);
    } catch (e) {
      log({ event: 'lane_error', error: String(e?.stack || e) });
      await new Promise((r) => setTimeout(r, 5000));
    } finally {
      for (const it of batch) inFlight.delete(it.productId);
    }
  }
}

await Promise.all(Array.from({ length: PARALLEL }, () => lane()));
