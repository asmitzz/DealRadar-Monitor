/**
 * Recheck cashback catalogues against the live SuperCoins banner.
 * The worker remembers every known product. A banner coming back puts it on
 * the site again. A missing banner only removes it from the published list.
 * Then syncs brand-hunt.json and PUTs it to the VM (no Vercel deploy).
 *
 *   node --env-file=.env scripts/recheck-cashback-banners.mjs
 *   CATALOGS=home,electronics node --env-file=.env scripts/recheck-cashback-banners.mjs
 *   SKIP_PUBLISH=1 node --env-file=.env scripts/recheck-cashback-banners.mjs
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CATALOG_PUBLIC_PATH, catalogFilePath, writeCatalogFile } from '../src/lib/tapworthy-public-catalog.mjs';
import { convertWithExtraPe, looksLikeExtraPe } from '../src/lib/extrape-convert.mjs';

const BASE = process.env.BASE || 'http://127.0.0.1:3000';
const CHUNK = Math.max(1, Math.min(40, Number(process.env.BANNER_CHUNK || 20) || 20));
const PARALLEL = Math.max(1, Math.min(24, Number(process.env.BANNER_PARALLEL || 16) || 16));
const SKIP_PUBLISH = String(process.env.SKIP_PUBLISH || '') === '1';
const PUBLISH_URL = (process.env.CATALOG_PUBLIC_URL || `https://api.tapworthy.in${CATALOG_PUBLIC_PATH}`).replace(/\/$/, '');

/** Floors match what each tab is published as. Home + electronics are the ~100% loot. */
const ALL = [
  { key: 'home', dir: '.tmp/home-essentials-hunt', minPct: 90 },
  { key: 'electronics', dir: '.tmp/electronics-cashback-hunt', minPct: 90 },
  { key: 'watches', dir: '.tmp/brand-hunt', minPct: 40 },
  { key: 'beauty', dir: '.tmp/beauty-sunscreen-hunt', minPct: 40 },
  { key: 'fashion', dir: '.tmp/fashion-hunt', minPct: 19 },
];

const wanted = String(process.env.CATALOGS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const catalogs = wanted.length ? ALL.filter((c) => wanted.includes(c.key)) : ALL;
if (!catalogs.length) {
  console.log(JSON.stringify({ error: 'no_catalogs', wanted }));
  process.exit(1);
}

async function postBanner(pids) {
  const res = await fetch(`${BASE}/api/supercoin-deal-finder/banner`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pids }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`banner ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

async function mapPool(items, concurrency, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = i++;
      if (idx >= items.length) return;
      await fn(items[idx], idx);
    }
  }));
}

async function recheckOne(spec) {
  const dir = join(process.cwd(), spec.dir);
  const catalogPath = join(dir, 'catalog.json');
  if (!existsSync(catalogPath)) {
    console.log(JSON.stringify({ skip: spec.key, reason: 'missing', path: catalogPath }));
    return { key: spec.key, skipped: true };
  }
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
  const hits = Array.isArray(catalog.hits) ? catalog.hits : [];
  if (!hits.length) {
    console.log(JSON.stringify({ skip: spec.key, reason: 'empty' }));
    return { key: spec.key, skipped: true };
  }
  const minPct = wanted.length === 1 && process.env.MIN_PCT
    ? (Number(process.env.MIN_PCT) || spec.minPct)
    : spec.minPct;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  copyFileSync(catalogPath, join(dir, `catalog.prev-before-banner-recheck-${stamp}.json`));

  const byPid = new Map(hits.map((h) => [String(h.productId || '').toUpperCase(), h]));
  const pids = [...byPid.keys()].filter(Boolean);
  const chunks = [];
  for (let n = 0; n < pids.length; n += CHUNK) chunks.push(pids.slice(n, n + CHUNK));

  let ok = 0;
  let hide = 0;
  let err = 0;
  let probed = 0;
  console.log(JSON.stringify({
    start: spec.key,
    hits: pids.length,
    chunks: chunks.length,
    minPct,
    parallel: PARALLEL,
  }));

  await mapPool(chunks, PARALLEL, async (chunk) => {
    let rows = [];
    try {
      const data = await postBanner(chunk);
      rows = data.rows || [];
    } catch (error) {
      err += chunk.length;
      console.log(JSON.stringify({
        chunkError: error instanceof Error ? error.message : String(error),
        catalog: spec.key,
        size: chunk.length,
      }));
      return;
    }
    const seen = new Set();
    for (const row of rows) {
      const pid = String(row.productId || '').toUpperCase();
      if (!pid) continue;
      seen.add(pid);
      const hit = byPid.get(pid);
      if (!hit) continue;
      probed += 1;
      const pct = row.percentage != null && Number.isFinite(Number(row.percentage))
        ? Number(row.percentage)
        : null;
      const keep = Boolean(row.hasBanner) && pct != null && pct >= minPct && !row.error;
      hit.bannerCheckedAt = new Date().toISOString();
      hit.hasBanner = Boolean(row.hasBanner);
      if (row.error) hit.bannerError = String(row.error);
      else delete hit.bannerError;
      if (keep) {
        hit.hidden = false;
        hit.percentage = pct;
        if (row.price != null) hit.price = row.price;
        if (row.mrp != null) hit.mrp = row.mrp;
        if (row.coinAmount != null) hit.coinAmount = row.coinAmount;
        if (row.seller) hit.seller = row.seller;
        if (row.title) hit.title = row.title;
        if (row.imageUrl) hit.imageUrl = row.imageUrl;
        if (row.productUrl) hit.productUrl = row.productUrl;
        ok += 1;
      } else {
        hit.hidden = true;
        if (pct != null) hit.percentageLive = pct;
        hide += 1;
      }
    }
    for (const pid of chunk) {
      if (seen.has(pid)) continue;
      const hit = byPid.get(pid);
      if (!hit) continue;
      probed += 1;
      hit.hidden = true;
      hit.hasBanner = false;
      hit.bannerCheckedAt = new Date().toISOString();
      hit.bannerError = 'missing_row';
      hide += 1;
    }
    console.log(JSON.stringify({
      catalog: spec.key,
      progress: true,
      probed,
      ok,
      hide,
      err,
      remaining: pids.length - probed - err,
    }));
  });

  const nextHits = [...byPid.values()].sort(
    (a, b) => (b.percentage ?? 0) - (a.percentage ?? 0) || String(a.brand || '').localeCompare(String(b.brand || '')),
  );
  const next = {
    ...catalog,
    status: 'done',
    updatedAt: new Date().toISOString(),
    recheck: {
      at: new Date().toISOString(),
      minPct,
      probed,
      visible: ok,
      hidden: hide,
      errors: err,
    },
    hits: nextHits,
  };
  const text = `${JSON.stringify(next, null, 2)}\n`;
  writeFileSync(catalogPath, text);
  writeFileSync(join(dir, 'catalog.prev.json'), text);
  const summary = { key: spec.key, total: nextHits.length, visible: ok, hidden: hide, errors: err };
  console.log(JSON.stringify({ done: true, ...summary }));
  return summary;
}

async function publish() {
  const jsonPath = join(process.cwd(), 'apps', 'tapworthy-web', 'data', 'brand-hunt.json');
  const token = String(process.env.CATALOG_PUBLISH_TOKEN || process.env.APP_ADMIN_TOKEN || '').trim();
  if (!token) {
    console.log(JSON.stringify({ publish: false, error: 'missing CATALOG_PUBLISH_TOKEN or APP_ADMIN_TOKEN' }));
    process.exit(1);
  }
  const body = readFileSync(jsonPath);
  const res = await fetch(PUBLISH_URL, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body,
  });
  const text = await res.text();
  if (!res.ok) {
    console.log(JSON.stringify({ publish: false, status: res.status, body: text.slice(0, 300), url: PUBLISH_URL }));
    process.exit(1);
  }
  console.log(JSON.stringify({ publish: true, status: res.status, url: PUBLISH_URL, body: text.slice(0, 300) }));
}

const WORKER = process.argv.includes('--worker') || String(process.env.WORKER || '') === '1';
const KNOWN_SEED_PATH = join(process.cwd(), 'data', 'tapworthy-known-seed.json');

function knownRuntimePath() {
  return join(dirname(catalogFilePath()), 'brand-hunt-known.json');
}

function readJson(path) {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function productIdOf(hit) {
  return String(hit?.productId || '').toUpperCase();
}

function sectionHitList(doc, key) {
  const hits = doc?.sections?.[key]?.hits;
  return Array.isArray(hits) ? hits : [];
}

/** Later lists win field updates. Same PID stays one row. */
function mergeHits(...lists) {
  const map = new Map();
  for (const list of lists) {
    for (const hit of list || []) {
      const id = productIdOf(hit);
      if (!/^[A-Z0-9]{16}$/.test(id)) continue;
      const prev = map.get(id);
      map.set(id, prev ? { ...prev, ...hit, productId: id } : { ...hit, productId: id });
    }
  }
  return [...map.values()];
}

/**
 * Published rows are what the site shows. The known pool is rescanned every pass,
 * so a product that lost its banner can come back when the banner returns.
 * A huge drop of the already-visible rows is treated as a probe outage.
 */
function decideVisible({ prior, results, allowWaveEnd = false }) {
  const priorIds = new Set(prior.map(productIdOf));
  let priorDead = 0;
  let priorLive = 0;
  const liveHits = [];
  for (const [id, row] of results) {
    if (row.live) liveHits.push(row.hit);
    if (!priorIds.has(id) || row.uncertain) continue;
    if (row.live) priorLive += 1;
    else priorDead += 1;
  }
  const priorChecked = priorLive + priorDead;
  const guard = !allowWaveEnd && prior.length >= 20 && priorChecked > 0 && priorDead / priorChecked > 0.85;
  if (guard) {
    const liveById = new Map(liveHits.map((hit) => [productIdOf(hit), hit]));
    const visible = prior.map((hit) => liveById.get(productIdOf(hit)) || hit);
    for (const hit of liveHits) {
      if (!priorIds.has(productIdOf(hit))) visible.push(hit);
    }
    return { visible, guard: true };
  }
  const uncertainPrior = prior.filter((hit) => results.get(productIdOf(hit))?.uncertain);
  return { visible: [...liveHits, ...uncertainPrior], guard: false };
}

const BH_FIELDS = ['bhLowest', 'bhSignal', 'bhRatio', 'bhUrl', 'bhCheckedAt', 'mrp'];

/** Ratio/signal must describe the price the card shows, whoever last wrote price. */
function withConsistentBh(hit) {
  const price = Number(hit.price);
  const lowest = Number(hit.bhLowest);
  if (!(price > 0) || !(lowest > 0)) return hit;
  const ratio = price / lowest;
  const bhSignal = ratio <= 1.1 ? 'buy' : ratio <= 1.5 ? 'fair' : ratio <= 2.0 ? 'wait' : 'high';
  return { ...hit, bhRatio: Math.round(ratio * 100) / 100, bhSignal };
}

/**
 * A pass can run for minutes while the BuyHatke worker and manual adds write the
 * same files; re-read before writing so those edits are not reverted.
 */
function mergeDiskEdits(path, sections, { keepAdded }) {
  const disk = readJson(path);
  const out = Object.fromEntries(Object.entries(sections).map(([key, section]) => [
    key,
    section?.hits ? { ...section, hits: section.hits.map(withConsistentBh) } : section,
  ]));
  if (!disk?.sections) return out;
  for (const [key, diskSection] of Object.entries(disk.sections)) {
    const current = out[key];
    if (!current) continue;
    const diskById = new Map((diskSection?.hits || []).map((hit) => [productIdOf(hit), hit]));
    const hits = (current.hits || []).map((hit) => {
      const onDisk = diskById.get(productIdOf(hit));
      if (!onDisk) return hit;
      const merged = { ...hit };
      if (Date.parse(onDisk.bhCheckedAt || 0) > Date.parse(hit.bhCheckedAt || 0)) {
        for (const field of BH_FIELDS) if (onDisk[field] !== undefined) merged[field] = onDisk[field];
      }
      if (!merged.extrapeUrl && onDisk.extrapeUrl && onDisk.productUrl === merged.productUrl) {
        merged.extrapeUrl = onDisk.extrapeUrl;
      }
      return withConsistentBh(merged);
    });
    if (keepAdded) {
      const ids = new Set(hits.map(productIdOf));
      for (const [id, hit] of diskById) if (!ids.has(id)) hits.push(withConsistentBh(hit));
    }
    out[key] = { ...current, hits };
  }
  return out;
}

function writeKnownFile(payload) {
  const path = knownRuntimePath();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(payload));
  renameSync(tmp, path);
}
const FLOOR = { home: 90, electronics: 90, watches: 40, beauty: 40, fashion: 19 };
const SCAN_PAUSE_MS = Math.max(30_000, Number(process.env.SCAN_PAUSE_MS || 180_000) || 180_000);
const LOOT_RE = /(\d[\d,]*)\s*SuperCoins?\s+cashback\s+on\s+this\s+product/i;
const PLUS_RE = /(\d[\d,]*)\s*SuperCoins?\s+cashback\s+with(?:\s+Plus)?/i;
const FSP_RE = /"ppd"\s*:\s*\{[^}]{0,240}?"fsp"\s*:\s*(\d+)/;
const FINAL_RE = /"ppd"\s*:\s*\{[^}]{0,240}?"finalPrice"\s*:\s*(\d+)/;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function loadPublishedCatalog() {
  const candidates = [
    catalogFilePath(),
    join(process.cwd(), 'data', 'tapworthy-brand-hunt.json'),
    join(process.cwd(), 'apps', 'tapworthy-web', 'data', 'brand-hunt.json'),
  ];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const payload = JSON.parse(readFileSync(path, 'utf8'));
    if (payload?.sections && Array.isArray(payload.visibleSections)) return payload;
  }
  throw new Error('no published brand-hunt catalog');
}

function priceFrom(text) {
  const fsp = text.match(FSP_RE);
  const finalPrice = text.match(FINAL_RE);
  const fspN = fsp ? Number(fsp[1]) : null;
  const finalN = finalPrice ? Number(finalPrice[1]) : null;
  if (fspN > 0 && (finalN == null || fspN <= finalN)) return fspN;
  return finalN > 0 ? finalN : null;
}

function bannerFrom(text, price, plusMinExclusive = 50) {
  const loot = text.match(LOOT_RE);
  if (loot) {
    const coins = Number(String(loot[1]).replace(/,/g, ''));
    const pct = price > 0 && coins > 0 ? Math.round((coins / price) * 10000) / 100 : null;
    return { hasBanner: true, pct, coins };
  }
  const plus = text.match(PLUS_RE);
  if (!plus || !(price > 0)) return { hasBanner: false, pct: null, coins: null };
  const coins = Number(String(plus[1]).replace(/,/g, ''));
  const pct = coins > 0 ? Math.round((coins / price) * 10000) / 100 : null;
  // Watches pass 39.99 so 40% stays. Other tabs keep the old >50% Plus gate.
  if (pct == null || pct <= plusMinExclusive) return { hasBanner: false, pct, coins };
  return { hasBanner: true, pct, coins };
}

async function fetchText(url, cookie, init) {
  const res = await fetch(url, {
    ...init,
    headers: {
      'User-Agent': UA,
      Cookie: cookie,
      ...(init?.headers || {}),
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function probeHit(hit, cookie, plusMinExclusive = 50) {
  const pid = String(hit.productId || '').toUpperCase();
  const url = hit.productUrl || `https://www.flipkart.com/product/p/itm?pid=${pid}`;
  let pageUri = '/product/p/itm';
  try {
    const parsed = new URL(url);
    pageUri = `${parsed.pathname}${parsed.search}` || pageUri;
  } catch { /* keep default */ }
  let blob = '';
  try {
    blob = await fetchText('https://www.flipkart.com/api/4/page/fetch', cookie, {
      method: 'POST',
      headers: {
        Accept: '*/*',
        'Content-Type': 'application/json',
        'X-User-Agent': `${UA} FKUA/website/42/website/Desktop`,
        Origin: 'https://www.flipkart.com',
        Referer: url,
      },
      body: JSON.stringify({
        pageUri,
        pageContext: { trackingContext: { context: {} }, networkSpeed: 10000 },
      }),
    });
  } catch {
    blob = '';
  }
  if (!LOOT_RE.test(blob)) {
    try {
      const html = await fetchText(url, cookie, { headers: { Accept: 'text/html' } });
      if (LOOT_RE.test(html) || !blob) blob = html;
    } catch {
      if (!blob) throw new Error('fetch_failed');
    }
  }
  const parsedPrice = priceFrom(blob);
  const price = parsedPrice ?? hit.price ?? null;
  return { ...bannerFrom(blob, price, plusMinExclusive), parsedPrice };
}

async function sellerListingIds(pid, cookie) {
  try {
    const text = await fetchText('https://www.flipkart.com/api/3/page/dynamic/product-sellers', cookie, {
      method: 'POST',
      headers: {
        Accept: '*/*',
        'Content-Type': 'application/json',
        'X-User-Agent': `${UA} FKUA/website/42/website/Desktop`,
        Origin: 'https://www.flipkart.com',
        Referer: `https://www.flipkart.com/sellers?pid=${pid}`,
      },
      body: JSON.stringify({ requestContext: { productId: pid } }),
    });
    return [...new Set(text.match(new RegExp(`LST${pid}[A-Z0-9]+`, 'g')) || [])];
  } catch {
    return [];
  }
}

function withListingId(url, pid, lid) {
  try {
    const parsed = new URL(url || `https://www.flipkart.com/product/p/itm?pid=${pid}`);
    parsed.searchParams.set('pid', pid);
    parsed.searchParams.set('lid', lid);
    return parsed.toString();
  } catch {
    return `https://www.flipkart.com/product/p/itm?pid=${pid}&lid=${lid}`;
  }
}

/** Banner can sit on a non-default seller; try every other listing until one meets the floor. */
async function probeAltSellers(hit, cookies, plusMin, floor) {
  const pid = String(hit.productId || '').toUpperCase();
  if (!pid) return null;
  const current = (() => {
    try { return new URL(hit.productUrl).searchParams.get('lid'); } catch { return null; }
  })();
  for (const cookie of cookies) {
    const lids = (await sellerListingIds(pid, cookie)).filter((lid) => lid !== current);
    for (const lid of lids) {
      const productUrl = withListingId(hit.productUrl, pid, lid);
      const banner = await probeHit({ ...hit, productUrl }, cookie, plusMin);
      if (banner.hasBanner && banner.pct != null && banner.pct >= floor) return { banner, productUrl };
    }
  }
  return null;
}

const EXTRAPE_RETRY_MS = 30 * 60_000;
const extrapeFailedAt = new Map();

async function affiliateFor(productUrl) {
  const last = extrapeFailedAt.get(productUrl);
  if (last && Date.now() - last < EXTRAPE_RETRY_MS) return null;
  try {
    const converted = await convertWithExtraPe(productUrl);
    if (looksLikeExtraPe(converted, productUrl)) {
      extrapeFailedAt.delete(productUrl);
      return converted;
    }
  } catch (error) {
    console.log(JSON.stringify({ extrapeError: String(error?.message || error), productUrl }));
  }
  extrapeFailedAt.set(productUrl, Date.now());
  return null;
}

function flipkartCookie(envKey = 'FLIPKART_COOKIE') {
  const fromEnv = String(
    process.env[envKey] || (envKey === 'FLIPKART_COOKIE' ? process.env.FLIPKART_COOKIE_HEADER : '') || '',
  ).trim();
  if (fromEnv.includes(';')) return fromEnv;
  try {
    const text = readFileSync(join(process.cwd(), '.env'), 'utf8');
    const prefix = `${envKey}=`;
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith(prefix)) continue;
      let value = line.slice(prefix.length).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (value.length > fromEnv.length) return value.trim();
    }
  } catch { /* keep env */ }
  return fromEnv;
}

async function scanPublishedOnce() {
  const cookie = flipkartCookie('FLIPKART_COOKIE');
  if (!cookie) throw new Error('FLIPKART_COOKIE missing');
  const fallbackCookie = flipkartCookie('FLIPKART_COOKIE_FALLBACK');
  const payload = loadPublishedCatalog();
  const seedDoc = readJson(KNOWN_SEED_PATH);
  const knownDoc = readJson(knownRuntimePath());
  const nextSections = { ...payload.sections };
  const nextKnown = { ...(knownDoc?.sections || {}) };
  const summary = {};
  let publishChain = Promise.resolve();
  const publishNow = () => {
    const sections = { ...nextSections };
    publishChain = publishChain
      .then(() => {
        writeCatalogFile({ ...payload, sections: mergeDiskEdits(catalogFilePath(), sections, { keepAdded: false }) });
      })
      .catch((error) => {
        console.log(JSON.stringify({
          publishError: error instanceof Error ? error.message : String(error),
        }));
      });
  };
  console.log(JSON.stringify({
    sectionsParallel: true,
    sections: payload.visibleSections || [],
    perSection: PARALLEL,
    knownSeed: Boolean(seedDoc),
    knownRuntime: Boolean(knownDoc),
  }));
  await Promise.all((payload.visibleSections || []).map(async (key) => {
    const section = payload.sections[key] || { hits: [] };
    const prior = Array.isArray(section.hits) ? section.hits : [];
    const pool = mergeHits(sectionHitList(seedDoc, key), sectionHitList(knownDoc, key), prior);
    const floor = FLOOR[key] ?? 40;
    const results = new Map();
    let hidden = 0;
    let errors = 0;
    let cursor = 0;
    await mapPool(pool, PARALLEL, async (hit) => {
      const id = productIdOf(hit);
      cursor += 1;
      try {
        const plusMin = key === 'watches' ? 39.99 : 50;
        let banner = await probeHit(hit, cookie, plusMin);
        let live = banner.hasBanner && banner.pct != null && banner.pct >= floor;
        if (!live && floor >= 90 && fallbackCookie) {
          const fb = await probeHit(hit, fallbackCookie, plusMin);
          if (fb.hasBanner && fb.pct != null && fb.pct >= floor) {
            banner = fb;
            live = true;
          }
        }
        let altUrl = null;
        if (!live && floor >= 90) {
          const alt = await probeAltSellers(hit, [fallbackCookie, cookie].filter(Boolean), plusMin, floor);
          if (alt) {
            banner = alt.banner;
            altUrl = alt.productUrl;
            live = true;
          }
        }
        let extrapeUrl = altUrl ? undefined : hit.extrapeUrl;
        if (live && floor >= 90 && !extrapeUrl) {
          extrapeUrl = (await affiliateFor(altUrl || hit.productUrl)) || undefined;
        }
        const uncertain = !live && banner.parsedPrice == null && !banner.hasBanner;
        const updated = live
          ? {
            ...hit,
            ...(altUrl ? { productUrl: altUrl } : {}),
            extrapeUrl,
            percentage: banner.pct,
            ...(banner.coins != null ? { coinAmount: banner.coins } : {}),
            ...(banner.parsedPrice > 0 ? { price: banner.parsedPrice } : {}),
          }
          : hit;
        results.set(id, { live, uncertain, hit: updated });
        if (!live) {
          if (uncertain) errors += 1;
          else hidden += 1;
        }
      } catch {
        errors += 1;
        results.set(id, { live: false, uncertain: true, hit });
      }
      if (cursor % 50 === 0 || cursor === pool.length) {
        console.log(JSON.stringify({
          section: key,
          probed: cursor,
          pool: pool.length,
          prior: prior.length,
          kept: [...results.values()].filter((row) => row.live).length,
          hidden,
          errors,
        }));
      }
    });
    const { visible, guard } = decideVisible({ prior, results, allowWaveEnd: floor >= 90 });
    const knownHits = pool.map((hit) => results.get(productIdOf(hit))?.hit || hit);
    nextKnown[key] = { hits: knownHits, updatedAt: new Date().toISOString() };
    if (guard) {
      console.log(JSON.stringify({
        section: key,
        keptSection: true,
        reason: 'drop_rate_guard',
        hidden,
        errors,
        prior: prior.length,
        pool: pool.length,
        added: visible.length - prior.length,
      }));
    }
    nextSections[key] = { ...section, hits: visible, updatedAt: new Date().toISOString() };
    const priorIds = new Set(prior.map(productIdOf));
    const restored = visible.filter((hit) => !priorIds.has(productIdOf(hit))).length;
    summary[key] = { kept: visible.length, hidden, errors, pool: pool.length, restored, guarded: guard };
    publishNow();
    console.log(JSON.stringify({ sectionDone: key, ...summary[key] }));
  }));
  await publishChain;
  writeKnownFile({
    visibleSections: payload.visibleSections,
    sections: mergeDiskEdits(knownRuntimePath(), nextKnown, { keepAdded: true }),
    updatedAt: new Date().toISOString(),
  });
  const saved = writeCatalogFile({
    ...payload,
    sections: mergeDiskEdits(catalogFilePath(), nextSections, { keepAdded: false }),
  });
  console.log(JSON.stringify({ published: true, hits: saved.hits, summary }));
  return summary;
}

async function runWorker() {
  console.log(JSON.stringify({
    worker: true,
    pauseMs: SCAN_PAUSE_MS,
    perSection: PARALLEL,
    sectionsParallel: true,
  }));
  for (;;) {
    try {
      await scanPublishedOnce();
    } catch (error) {
      console.log(JSON.stringify({
        workerError: error instanceof Error ? error.message : String(error),
      }));
    }
    await new Promise((resolve) => setTimeout(resolve, SCAN_PAUSE_MS));
  }
}

if (process.argv.includes('--self-test')) {
  const prior = [{ productId: 'MONHFBUZ6RJGH9TB', price: 1 }];
  const back = decideVisible({
    prior: [],
    results: new Map([
      ['MONHFBUZ6RJGH9TB', { live: true, uncertain: false, hit: { productId: 'MONHFBUZ6RJGH9TB', price: 15469 } }],
      ['PROHPHTYBM4HKQEX', { live: false, uncertain: false, hit: { productId: 'PROHPHTYBM4HKQEX' } }],
    ]),
  });
  if (back.guard || back.visible.length !== 1 || back.visible[0].price !== 15469) {
    throw new Error(`restore failed ${JSON.stringify(back.visible)}`);
  }
  const many = Array.from({ length: 20 }, (_, i) => ({ productId: `WATCHPID${String(i).padStart(8, '0')}` }));
  const outage = new Map(many.map((hit) => [hit.productId, { live: false, uncertain: false, hit }]));
  outage.set('MONHFBUZ6RJGH9TB', { live: true, uncertain: false, hit: { productId: 'MONHFBUZ6RJGH9TB' } });
  const guarded = decideVisible({ prior: many, results: outage });
  if (!guarded.guard || guarded.visible.length !== 21) {
    throw new Error(`guard failed ${guarded.guard} ${guarded.visible.length}`);
  }
  const waveEnd = decideVisible({ prior: many, results: outage, allowWaveEnd: true });
  if (waveEnd.guard || waveEnd.visible.length !== 1) {
    throw new Error(`waveEnd failed ${waveEnd.guard} ${waveEnd.visible.length}`);
  }
  const kept = decideVisible({
    prior,
    results: new Map([
      ['MONHFBUZ6RJGH9TB', { live: false, uncertain: true, hit: prior[0] }],
    ]),
  });
  if (kept.visible.length !== 1) throw new Error('uncertain prior was dropped');
  console.log(JSON.stringify({ selfTest: true }));
  process.exit(0);
}

const sampleAt = process.argv.indexOf('--sample');
if (sampleAt !== -1) {
  const pid = String(process.argv[sampleAt + 1] || '').toUpperCase();
  const payload = loadPublishedCatalog();
  const hits = Object.values(payload.sections || {}).flatMap((section) => section?.hits || []);
  const hit = hits.find((row) => String(row.productId || '').toUpperCase() === pid) || { productId: pid };
  const cookie = flipkartCookie();
  console.log(JSON.stringify({ pid: hit.productId, cookieLen: cookie.length, ...(await probeHit(hit, cookie)) }));
  process.exit(0);
}

if (WORKER) {
  await runWorker();
}

const summaries = [];
for (const spec of catalogs) {
  summaries.push(await recheckOne(spec));
}

const sync = spawnSync(process.execPath, ['apps/tapworthy-web/scripts/sync-catalogs.mjs'], {
  cwd: process.cwd(),
  stdio: 'inherit',
});
if (sync.status !== 0) {
  console.log(JSON.stringify({ sync: false, status: sync.status }));
  process.exit(sync.status || 1);
}

if (SKIP_PUBLISH) {
  console.log(JSON.stringify({ publish: false, skipped: true, summaries }));
} else {
  await publish();
}
