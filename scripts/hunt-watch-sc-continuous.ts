/**
 * Continuous VM worker: hunt NEW Flipkart SuperCoin watches,
 * upsert MSC catalogue, ExtraPe affiliate only (no Earnly), update site catalog.
 *
 * Store floor: --min (default 50%). Telegram new-find alerts: ≥70% only.
 * scan_notify is on only for ≥70% so Rest probe stock TG matches.
 *
 * Brand seed = Flipkart watches Brand-facet deep list (2026-12-09), same queries
 * used for the all-brand hunt: data/flipkart-watch-brand-queries.json (~2700 brands).
 *
 *   npx tsx --env-file=.env scripts/hunt-watch-sc-continuous.ts --min=50 --pages=3
 *   WATCH_SC_QUERIES_FILE=path/to.json  # optional override
 *   touch .dealradar/watch-sc-hunt.STOP   # graceful stop
 *
 * pm2: dealradar-watch-hunt
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { db } from '../src/lib/db';
import {
  deriveSuperCoinPercentage,
  flipkartCanonicalProductUrl,
  pickFlipkartProductTitle,
  readProductHtmlOffer,
} from '../src/lib/flipkart-supercoins';
import { ensureManualSupercoinAffiliate } from '../src/lib/manual-supercoin-affiliate';
import {
  formatManualSupercoinNewFindTelegramMessage,
  notifyManualSupercoinStockIfConfigured,
} from '../src/lib/manual-supercoin-notify';
import {
  checkManualSupercoinUrl,
  flipkartCookieHeader,
  getManualSupercoinWatch,
  setManualSupercoinScanNotify,
  setManualSupercoinTelegramMessageId,
  upsertManualSupercoinWatch,
} from '../src/lib/manual-supercoin-watches';

const OUT_DIR = path.join(process.cwd(), '.dealradar');
const REPORT_PATH = path.join(OUT_DIR, 'watch-sc-hunt.json');
const LOG_PATH = path.join(OUT_DIR, 'watch-sc-hunt.log');
const STOP_FILE = path.join(OUT_DIR, 'watch-sc-hunt.STOP');
const HITS_FILE = path.join(OUT_DIR, 'watch-sc-hunt-hits.jsonl');
const PID_FILE = path.join(OUT_DIR, 'watch-sc-hunt.pid');
const DEFAULT_QUERIES_FILE = path.join(process.cwd(), 'data', 'flipkart-watch-brand-queries.json');
const BRAND_HUNT_CATALOG = path.join(process.cwd(), '.tmp', 'brand-hunt', 'catalog.json');
const PUBLIC_CATALOG = path.join(process.cwd(), 'data', 'tapworthy-public', 'brand-hunt.json');
const PUBLIC_KNOWN = path.join(process.cwd(), 'data', 'tapworthy-public', 'brand-hunt-known.json');

/** Default store floor for new watches in DB + site catalogue. */
const DEFAULT_STORE_MIN_PCT = 50;
/** Telegram new-find + Rest scan_notify only at/above this. */
const TG_ALERT_MIN_PCT = 70;
/** Match Tapworthy watches tab price floor. */
const SITE_MIN_PRICE = 1000;

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const INCLUDE_OUT_OF_STOCK =
  'p%5B%5D=facets.availability%255B%255D%3DInclude%2BOut%2Bof%2BStock';
const WAT_PID = /^WAT[A-Z0-9]{13}$/;

/** Extra depth for brands/lines Flipkart Brand facet may omit or under-cover. */
const FALLBACK_BRANDS: string[] = [
  'Titan', 'Fastrack', 'Sonata', 'Timex', 'Casio', 'Fossil', 'Daniel Klein', 'Nautica',
  'Tommy Hilfiger', 'Guess', 'Michael Kors', 'Coach', 'Armani Exchange', 'Emporio Armani',
  'Diesel', 'Skagen', 'Police', 'Hugo Boss', 'Invicta', 'Citizen', 'Seiko', 'Orient',
  'Wrogn', 'Roadster', 'HRX', 'Allen Solly', 'Peter England', 'Lee Cooper', 'US Polo',
  'Van Heusen', 'Being Human', 'Maxima', 'Zoop', 'Espoir', 'French Connection', 'Giordano',
  'Puma', 'Adidas', 'Fila', 'Reebok', 'Noise', 'boat', 'Fire Boltt', 'Amazfit', 'Garmin',
  'Curren', 'MVMT', 'Anne Klein', 'DKNY', 'Calvin Klein', 'Lacoste', 'Swiss Military',
  'Tissot', 'Kenneth Cole', 'Steve Madden', 'Bulova', 'Ingersoll', 'Hamilton', 'Obaku',
];

const EXTRA_QUERIES = [
  'analog watch men', 'analog watch women', 'chronograph watch men',
  'leather strap watch men', 'stainless steel watch women', 'automatic watch men',
  'minimalist watch women', 'couple watch', 'luxury analog watch',
  'casio edifice watch', 'casio g-shock watch', 'titan raga watch', 'titan edge watch',
  'fastrack analog watch', 'timex expedition watch', 'fossil machine watch',
  'invicta pro diver watch', 'citizen eco drive watch', 'seiko 5 watch',
];

type Stats = {
  pass: number;
  searched: number;
  probed: number;
  hits: number;
  added: number;
  tg: number;
  affiliateOk: number;
  affiliateFail: number;
  skippedDb: number;
  errors: number;
  startedAt: string;
  updatedAt: string;
  lastQuery: string | null;
  lastHit: string | null;
  status: 'running' | 'stopping' | 'stopped';
  brands: number;
  queries: number;
  queriesFile: string | null;
};

function argNum(name: string, fallback: number) {
  const raw = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (!raw) return fallback;
  const n = Number(raw.slice(name.length + 3));
  return Number.isFinite(n) ? n : fallback;
}

function argStr(name: string): string | null {
  const raw = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (!raw) return null;
  const v = raw.slice(name.length + 3).trim();
  return v || null;
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function resolveQueriesFile(): string {
  const fromArg = argStr('queries-file');
  if (fromArg) return path.isAbsolute(fromArg) ? fromArg : path.join(process.cwd(), fromArg);
  const fromEnv = (process.env.WATCH_SC_QUERIES_FILE || '').trim();
  if (fromEnv) return path.isAbsolute(fromEnv) ? fromEnv : path.join(process.cwd(), fromEnv);
  return DEFAULT_QUERIES_FILE;
}

function loadDeepResearchQueries(filePath: string): { queries: string[]; brandCount: number } {
  if (!existsSync(filePath)) {
    throw new Error(`WATCH_SC queries file missing: ${filePath}`);
  }
  const raw = JSON.parse(readFileSync(filePath, 'utf8')) as {
    queries?: unknown;
    brandCount?: unknown;
    brands?: unknown;
  };
  const queries: string[] = [];
  if (Array.isArray(raw.queries)) {
    for (const q of raw.queries) {
      if (typeof q === 'string' && q.trim()) queries.push(q.trim());
      else if (q && typeof q === 'object' && typeof (q as { query?: unknown }).query === 'string') {
        const s = String((q as { query: string }).query).trim();
        if (s) queries.push(s);
      }
    }
  } else if (Array.isArray(raw.brands)) {
    for (const b of raw.brands) {
      const brand =
        typeof b === 'string'
          ? b.trim()
          : b && typeof b === 'object' && typeof (b as { brand?: unknown }).brand === 'string'
            ? String((b as { brand: string }).brand).trim()
            : '';
      if (brand) queries.push(`${brand} watch`);
    }
  }
  if (!queries.length) throw new Error(`WATCH_SC queries file empty: ${filePath}`);
  const brandCount =
    typeof raw.brandCount === 'number' && Number.isFinite(raw.brandCount)
      ? raw.brandCount
      : Array.isArray(raw.brands)
        ? raw.brands.length
        : queries.length;
  return { queries, brandCount };
}

function buildQueries(seedQueries: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (q: string) => {
    const key = q.toLowerCase().trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(q.trim());
  };
  // Same shape as yesterday's Flipkart all-brand deep hunt.
  for (const q of seedQueries) add(q);
  // Keep prior shortlist depth for facet gaps + popular line queries.
  for (const brand of FALLBACK_BRANDS) {
    add(`${brand} watch`);
    add(`${brand} analog watch`);
    add(`${brand} watch men`);
    add(`${brand} watch women`);
  }
  for (const q of EXTRA_QUERIES) add(q);
  return out;
}

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function log(line: string) {
  const stamped = `[${new Date().toISOString()}] ${line}`;
  console.log(stamped);
  try {
    appendFileSync(LOG_PATH, `${stamped}\n`);
  } catch {
    // ignore
  }
}

function writeReport(stats: Stats) {
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(REPORT_PATH, `${JSON.stringify(stats, null, 2)}\n`);
}

function shouldStop() {
  return existsSync(STOP_FILE);
}

function searchUrl(query: string, page: number) {
  const q = encodeURIComponent(query.trim()).replace(/%20/g, '+');
  const base = `https://www.flipkart.com/search?q=${q}&marketplace=FLIPKART&${INCLUDE_OUT_OF_STOCK}`;
  return page > 1 ? `${base}&page=${page}` : base;
}

function collectWatchPids(html: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (pidRaw: string) => {
    const pid = pidRaw.toUpperCase();
    if (!WAT_PID.test(pid) || seen.has(pid)) return;
    seen.add(pid);
    out.push(pid);
  };
  for (const match of html.matchAll(/(?:href="|\\?")[^"\\]*?\/p\/itm[^"\\]*?[?&]pid=([A-Z0-9]{16})/gi)) {
    add(match[1]);
  }
  const state = html.match(/window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\});/);
  const blob = state?.[1] || html;
  for (const hit of blob.matchAll(/"productId"\s*:\s*"([A-Z0-9]{16})"/g)) {
    add(hit[1]);
  }
  return out;
}

function isWatchTitle(title: string | null | undefined) {
  const t = (title || '').toLowerCase();
  if (!t) return true;
  if (/\b(bag|belt|wallet|perfume|sunglass|shoe|t-shirt|shirt|jeans|earbud|headphone|backpack|cap)\b/.test(t)) {
    return false;
  }
  return true;
}

async function loadExcludedPids() {
  const result = await db.query<{ productId: string }>(
    `SELECT product_id AS "productId" FROM flipkart_manual_supercoin_watches WHERE active = true`,
  );
  return new Set(result.rows.map((r) => r.productId.toUpperCase()));
}

type SiteWatchHit = {
  brand: string;
  query: string;
  productId: string;
  title: string | null;
  percentage: number | null;
  price: number | null;
  mrp: number | null;
  coinAmount: number | null;
  seller: string | null;
  productUrl: string;
  imageUrl: string | null;
  extrapeUrl?: string | null;
  inDb: boolean;
};

function upsertHitList(hits: SiteWatchHit[], next: SiteWatchHit) {
  const pid = next.productId.toUpperCase();
  const idx = hits.findIndex((h) => String(h.productId || '').toUpperCase() === pid);
  if (idx >= 0) hits[idx] = { ...hits[idx], ...next, productId: pid };
  else hits.push({ ...next, productId: pid });
  hits.sort(
    (a, b) =>
      (b.percentage ?? 0) - (a.percentage ?? 0) ||
      String(a.brand || '').localeCompare(String(b.brand || '')),
  );
  return hits;
}

/** Keep hunt catalog + live published watches tab in sync with new MSC finds. */
function publishWatchToSiteCatalogs(input: {
  productId: string;
  brand: string | null;
  title: string | null;
  label: string;
  percentage: number | null;
  price: number | null;
  coinAmount: number | null;
  seller: string | null;
  productUrl: string;
  imageUrl: string | null;
  extrapeUrl: string | null;
  query: string;
}) {
  const hit: SiteWatchHit = {
    brand: (input.brand || input.label.split('·')[0] || 'Watch').trim() || 'Watch',
    query: input.query || 'watch-sc-hunt',
    productId: input.productId.toUpperCase(),
    title: input.title || input.label,
    percentage: input.percentage,
    price: input.price,
    mrp: null,
    coinAmount: input.coinAmount,
    seller: input.seller,
    productUrl: input.productUrl,
    imageUrl: input.imageUrl,
    extrapeUrl: input.extrapeUrl,
    inDb: true,
  };

  // Local hunt catalog (source for sync / merge tooling).
  try {
    mkdirSync(path.dirname(BRAND_HUNT_CATALOG), { recursive: true });
    const catalog = existsSync(BRAND_HUNT_CATALOG)
      ? JSON.parse(readFileSync(BRAND_HUNT_CATALOG, 'utf8'))
      : { status: 'running', hits: [], minPct: DEFAULT_STORE_MIN_PCT };
    const hits = Array.isArray(catalog.hits) ? catalog.hits : [];
    catalog.hits = upsertHitList(hits, hit);
    catalog.updatedAt = new Date().toISOString();
    catalog.status = catalog.status || 'running';
    writeFileSync(BRAND_HUNT_CATALOG, `${JSON.stringify(catalog, null, 2)}\n`);
  } catch (error) {
    log(`SITE_CATALOG_HUNT_FAIL ${input.productId}: ${error instanceof Error ? error.message : String(error)}`);
  }

  // Site tab floors: ≥ store min + ₹1000 (same as Tapworthy watches).
  const eligibleForSite =
    (hit.percentage ?? 0) >= DEFAULT_STORE_MIN_PCT
    && hit.price != null
    && hit.price >= SITE_MIN_PRICE;
  if (!eligibleForSite) return { published: false as const, reason: 'below_site_floor' };

  const patchPublic = (filePath: string, kind: 'published' | 'known') => {
    if (!existsSync(filePath)) return false;
    const doc = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!doc.sections || typeof doc.sections !== 'object') return false;
    const section = doc.sections.watches || { hits: [] };
    const hits = Array.isArray(section.hits) ? section.hits : [];
    section.hits = upsertHitList(hits, hit);
    section.updatedAt = new Date().toISOString();
    doc.sections.watches = section;
    if (Array.isArray(doc.visibleSections) && !doc.visibleSections.includes('watches')) {
      doc.visibleSections = ['watches', ...doc.visibleSections];
    }
    doc.updatedAt = new Date().toISOString();
    writeFileSync(filePath, JSON.stringify(doc));
    log(`SITE_CATALOG_${kind.toUpperCase()} ${hit.productId} ${hit.percentage}%`);
    return true;
  };

  let published = false;
  try {
    published = patchPublic(PUBLIC_CATALOG, 'published') || published;
  } catch (error) {
    log(`SITE_CATALOG_PUB_FAIL ${input.productId}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    patchPublic(PUBLIC_KNOWN, 'known');
  } catch (error) {
    log(`SITE_CATALOG_KNOWN_FAIL ${input.productId}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { published, reason: published ? 'ok' : 'no_public_file' };
}

async function searchPage(query: string, page: number, cookie: string): Promise<string[]> {
  const res = await fetch(searchUrl(query, page), {
    headers: {
      Accept: 'text/html',
      'User-Agent': USER_AGENT,
      Cookie: cookie,
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(30_000),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`search HTTP ${res.status}`);
  return collectWatchPids(await res.text());
}

async function quickBannerPct(productId: string, cookie: string): Promise<{
  percentage: number | null;
  hasBanner: boolean;
  title: string | null;
  price: number | null;
}> {
  const url = flipkartCanonicalProductUrl(productId);
  const res = await fetch(url, {
    headers: {
      Accept: 'text/html',
      'User-Agent': USER_AGENT,
      Cookie: cookie,
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(25_000),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`pdp HTTP ${res.status}`);
  const html = await res.text();
  const offer = readProductHtmlOffer(html);
  const percentage = deriveSuperCoinPercentage(offer.coinAmount, offer.price);
  return {
    percentage,
    hasBanner: Boolean(offer.bannerText),
    title: pickFlipkartProductTitle(html, null),
    price: offer.price,
  };
}

async function mapPool<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next;
      next += 1;
      results[i] = await fn(items[i]);
    }
  }
  const n = Math.max(1, Math.min(concurrency, items.length || 1));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return results;
}

async function ingestHit(input: {
  productId: string;
  query: string;
  cookie: string;
  minPct: number;
  stats: Stats;
  excluded: Set<string>;
}) {
  const pid = input.productId.toUpperCase();
  if (input.excluded.has(pid)) {
    input.stats.skippedDb += 1;
    return;
  }

  const existing = await getManualSupercoinWatch(pid);
  if (existing?.active) {
    input.excluded.add(pid);
    input.stats.skippedDb += 1;
    return;
  }

  const check = await checkManualSupercoinUrl({
    label: existing?.label || `Watch · ${pid}`,
    url: flipkartCanonicalProductUrl(pid),
    cookie: input.cookie,
  });

  if (!isWatchTitle(check.title)) return;
  if (!check.hasBanner) return;
  const pct = check.supercoinPercentage ?? 0;
  if (pct < input.minPct || pct > 100) return;

  const brand = check.brand?.trim();
  const titleSlice = (check.title || check.label || pid).slice(0, 80);
  check.label = brand ? `${brand} · ${titleSlice}` : titleSlice;

  await upsertManualSupercoinWatch(check, true);
  // Restock TG via probe only for ≥70%. 50–69.9% stay in DB/catalogue silently.
  const alertEligible = pct >= TG_ALERT_MIN_PCT;
  await setManualSupercoinScanNotify(pid, alertEligible).catch(() => undefined);
  input.excluded.add(pid);
  input.stats.hits += 1;
  input.stats.added += 1;
  input.stats.lastHit = `${pct}% ${pid}`;

  const hitLine = {
    productId: pid,
    title: check.title,
    percentage: check.supercoinPercentage,
    coinAmount: check.coinAmount,
    price: check.price,
    seller: check.seller,
    query: input.query,
    at: new Date().toISOString(),
  };
  appendFileSync(HITS_FILE, `${JSON.stringify(hitLine)}\n`);
  log(`HIT ${pct}% ${pid} ${(check.title || '').slice(0, 55)} | ${check.seller || '-'} | scan_notify=${alertEligible}`);

  let withAffiliate = await ensureManualSupercoinAffiliate(
    pid,
    check.productUrl,
    { convertEarnly: false },
  );
  if (withAffiliate?.affiliateStatus === 'ready' && withAffiliate.affiliateUrl) {
    input.stats.affiliateOk += 1;
  } else {
    input.stats.affiliateFail += 1;
    log(`AFFILIATE_FAIL ${pid} ${withAffiliate?.affiliateError || 'unknown'}`);
  }

  const buyUrl = (withAffiliate?.affiliateStatus === 'ready' && withAffiliate.affiliateUrl)
    || withAffiliate?.productUrl
    || check.productUrl;

  publishWatchToSiteCatalogs({
    productId: pid,
    brand: check.brand,
    title: check.title,
    label: check.label,
    percentage: check.supercoinPercentage,
    price: check.price,
    coinAmount: check.coinAmount,
    seller: check.seller,
    productUrl: check.productUrl || flipkartCanonicalProductUrl(pid),
    imageUrl: check.imageUrl,
    extrapeUrl: (withAffiliate?.affiliateStatus === 'ready' && withAffiliate.affiliateUrl) || null,
    query: input.query,
  });

  if (!alertEligible) {
    log(`TG_SKIP ${pid} below_${TG_ALERT_MIN_PCT}pct (${pct}%)`);
    return;
  }

  const text = formatManualSupercoinNewFindTelegramMessage({
    label: check.label,
    title: check.title,
    brand: check.brand,
    productId: pid,
    price: check.price,
    coinAmount: check.coinAmount,
    supercoinPercentage: check.supercoinPercentage,
    seller: check.seller,
    buyUrl,
    query: input.query,
  });

  try {
    const tg = await notifyManualSupercoinStockIfConfigured({
      text,
      buyUrl: buyUrl || check.productUrl,
      productId: pid,
      imageUrl: check.imageUrl,
      telegramPhotoFileId: withAffiliate?.telegramPhotoFileId,
      telegramPhotoSourceUrl: withAffiliate?.telegramPhotoSourceUrl,
    });
    if (tg.sent) {
      input.stats.tg += 1;
      if (tg.messageId != null) {
        await setManualSupercoinTelegramMessageId(pid, tg.messageId).catch(() => undefined);
      }
      log(`TG_OK ${pid}`);
    } else {
      log(`TG_SKIP ${pid} ${'reason' in tg ? tg.reason : 'not sent'}`);
    }
  } catch (error) {
    input.stats.errors += 1;
    log(`TG_FAIL ${pid}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function main() {
  const pages = Math.max(1, Math.min(8, Math.floor(argNum('pages', 3))));
  const minPct = Math.max(40, Math.min(100, argNum('min', DEFAULT_STORE_MIN_PCT)));
  const probeConcurrency = Math.max(1, Math.min(6, Math.floor(argNum('concurrency', 3))));
  const passSleepMs = Math.max(10_000, Math.floor(argNum('pass-sleep-ms', 45_000)));

  mkdirSync(OUT_DIR, { recursive: true });
  if (existsSync(STOP_FILE)) {
    try { unlinkSync(STOP_FILE); } catch { /* ignore */ }
  }
  writeFileSync(PID_FILE, `${process.pid}\n`);
  if (!existsSync(HITS_FILE)) writeFileSync(HITS_FILE, '');

  const queriesFile = resolveQueriesFile();
  const deep = loadDeepResearchQueries(queriesFile);
  const queries = buildQueries(deep.queries);
  const stats: Stats = {
    pass: 0,
    searched: 0,
    probed: 0,
    hits: 0,
    added: 0,
    tg: 0,
    affiliateOk: 0,
    affiliateFail: 0,
    skippedDb: 0,
    errors: 0,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastQuery: null,
    lastHit: null,
    status: 'running',
    brands: deep.brandCount,
    queries: queries.length,
    queriesFile,
  };

  let stopping = false;
  const requestStop = (why: string) => {
    if (stopping) return;
    stopping = true;
    stats.status = 'stopping';
    writeReport(stats);
    log(`STOP_REQUESTED ${why}`);
  };
  process.on('SIGINT', () => requestStop('SIGINT'));
  process.on('SIGTERM', () => requestStop('SIGTERM'));

  const cookie = await flipkartCookieHeader();
  if (!cookie?.trim()) throw new Error('FLIPKART_COOKIE missing');

  let excluded = await loadExcludedPids();
  log(
    `START watch-sc continuous brands=${deep.brandCount} seedQueries=${deep.queries.length} queries=${queries.length} pages=${pages} storeMinPct=${minPct} tgMinPct=${TG_ALERT_MIN_PCT} concurrency=${probeConcurrency} excludedDb=${excluded.size} file=${queriesFile}`,
  );
  writeReport(stats);

  const heartbeat = setInterval(() => {
    stats.updatedAt = new Date().toISOString();
    writeReport(stats);
    console.log(JSON.stringify({
      event: 'watch_sc_hunt_heartbeat',
      pass: stats.pass,
      probed: stats.probed,
      added: stats.added,
      tg: stats.tg,
      lastQuery: stats.lastQuery,
    }));
  }, 30_000);

  try {
    while (!stopping && !shouldStop()) {
      stats.pass += 1;
      try {
        excluded = await loadExcludedPids();
      } catch (e) {
        log(`EXCLUDE_REFRESH_FAIL ${e instanceof Error ? e.message : String(e)}`);
      }

      const passQueries = shuffle(queries);
      log(`PASS ${stats.pass} start queries=${passQueries.length} excludedDb=${excluded.size}`);

      for (let qi = 0; qi < passQueries.length; qi += 1) {
        if (stopping || shouldStop()) break;
        const query = passQueries[qi];
        stats.lastQuery = query;
        stats.updatedAt = new Date().toISOString();
        writeReport(stats);
        log(`QUERY p${stats.pass} ${qi + 1}/${passQueries.length}: ${query}`);

        const pagePids: string[] = [];
        const seenPage = new Set<string>();
        try {
          for (let page = 1; page <= pages; page += 1) {
            if (stopping || shouldStop()) break;
            const list = await searchPage(query, page, cookie);
            stats.searched += 1;
            if (!list.length) break;
            for (const pid of list) {
              if (excluded.has(pid)) {
                stats.skippedDb += 1;
                continue;
              }
              if (seenPage.has(pid)) continue;
              seenPage.add(pid);
              pagePids.push(pid);
            }
            await sleep(150);
          }
        } catch (error) {
          stats.errors += 1;
          log(`SEARCH_FAIL ${query}: ${error instanceof Error ? error.message : String(error)}`);
          await sleep(1000);
          continue;
        }

        if (!pagePids.length) {
          await sleep(80);
          continue;
        }

        const probed = await mapPool(pagePids, probeConcurrency, async (pid) => {
          if (stopping || shouldStop() || excluded.has(pid)) return null;
          try {
            const quick = await quickBannerPct(pid, cookie);
            stats.probed += 1;
            if (!quick.hasBanner) return null;
            if (!isWatchTitle(quick.title)) return null;
            const pct = quick.percentage ?? 0;
            if (pct < minPct || pct > 100) return null;
            return pid;
          } catch (error) {
            stats.errors += 1;
            log(`PROBE_FAIL ${pid}: ${error instanceof Error ? error.message : String(error)}`);
            return null;
          }
        });
        const candidates = probed.filter((pid): pid is string => Boolean(pid));

        for (const pid of candidates) {
          if (stopping || shouldStop()) break;
          try {
            await ingestHit({
              productId: pid,
              query,
              cookie,
              minPct,
              stats,
              excluded,
            });
          } catch (error) {
            stats.errors += 1;
            log(`INGEST_FAIL ${pid}: ${error instanceof Error ? error.message : String(error)}`);
          }
          await sleep(200);
        }

        await sleep(120);
      }

      if (stopping || shouldStop()) break;
      log(`PASS ${stats.pass} done — sleeping ${passSleepMs}ms`);
      stats.updatedAt = new Date().toISOString();
      writeReport(stats);
      await sleep(passSleepMs);
    }
  } finally {
    clearInterval(heartbeat);
    stats.status = 'stopped';
    stats.updatedAt = new Date().toISOString();
    writeReport(stats);
    try { unlinkSync(PID_FILE); } catch { /* ignore */ }
    if (existsSync(STOP_FILE)) {
      try { unlinkSync(STOP_FILE); } catch { /* ignore */ }
    }
    log(
      `DONE pass=${stats.pass} probed=${stats.probed} added=${stats.added} tg=${stats.tg} affiliateOk=${stats.affiliateOk} err=${stats.errors}`,
    );
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.end().catch(() => undefined);
  });
