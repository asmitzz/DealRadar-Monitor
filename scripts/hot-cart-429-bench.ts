/**
 * Local Mac bench: Hot worker-1..5 products → concurrent /api/5/cart loops.
 * Concurrency per worker = #products on that shard (matches live Hot c=N).
 * Each SKU loops until --passes done OR --minutes wall clock elapses.
 *
 * Usage:
 *   npx tsx --env-file=.env scripts/hot-cart-429-bench.ts --minutes=5
 *   npx tsx --env-file=.env scripts/hot-cart-429-bench.ts --minutes=2 --interval-ms=2000
 *   npx tsx --env-file=.env scripts/hot-cart-429-bench.ts --passes=20
 *   npx tsx --env-file=.env scripts/hot-cart-429-bench.ts --cookie   # use FLIPKART_COOKIE
 *   npx tsx --env-file=.env scripts/hot-cart-429-bench.ts --workers=1,2,3
 *
 * --interval-ms=N: after each cart call, sleep so the SKU's loop period is ≥ N ms
 * (burst if omitted / 0). No CART_REMOVE. Guest by default. Out .tmp/hot-cart-429-bench/
 */
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../src/lib/db';

type Item = {
  worker: string;
  productId: string;
  listingId: string;
  title: string;
};

type CallOutcome =
  | 'ok_in'
  | 'ok_oos'
  | 'ok_other'
  | 'http_429'
  | 'status_429'
  | 'http_other'
  | 'parse_err'
  | 'net_err';

type CallRow = {
  t: string;
  worker: string;
  productId: string;
  listingId: string;
  pass: number;
  ms: number;
  http: number | null;
  statusCode: number | null;
  outcome: CallOutcome;
  presentInCart: boolean | null;
  errorCode: string | null;
  errorMessage: string | null;
  err?: string;
};

const CART_URL = 'https://www.flipkart.com/api/5/cart';
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const FKUA = `${UA} FKUA/website/42/website/Desktop`;

function argNum(name: string, fallback: number): number {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const n = Number(hit.slice(name.length + 3));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function argList(name: string): string[] | null {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  if (!hit) return null;
  return hit
    .slice(name.length + 3)
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i]!;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function loadHotItems(workerNums: number[]): Promise<Item[]> {
  const workers = workerNums.map(n => `worker-${n}`);
  const { rows } = await db.query<{
    probe_worker: string;
    product_id: string;
    listing_id: string;
    title: string | null;
  }>(
    `SELECT probe_worker, product_id, listing_id, title
     FROM flipkart_manual_supercoin_watches
     WHERE probe_worker = ANY($1::text[])
       AND COALESCE(active, true) = true
       AND COALESCE(scan_notify, true) = true
       AND listing_id IS NOT NULL
       AND listing_id <> ''
     ORDER BY probe_worker, product_id`,
    [workers],
  );
  return rows.map(r => ({
    worker: r.probe_worker,
    productId: r.product_id,
    listingId: r.listing_id,
    title: (r.title || '').slice(0, 48),
  }));
}

async function cartCall(
  item: Item,
  pass: number,
  cookie: string | null,
): Promise<CallRow> {
  const started = Date.now();
  const base: Omit<CallRow, 'ms' | 'http' | 'statusCode' | 'outcome' | 'presentInCart' | 'errorCode' | 'errorMessage'> = {
    t: new Date().toISOString(),
    worker: item.worker,
    productId: item.productId,
    listingId: item.listingId,
    pass,
  };
  const body = {
    cartContext: {
      [item.listingId]: {
        productId: item.productId,
        quantity: 1,
        cashifyDiscountApplied: false,
        vulcanDiscountApplied: false,
        payWithEMISelected: false,
      },
    },
    pageType: 'ProductPage',
  };
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: '*/*',
    'User-Agent': UA,
    'X-User-Agent': FKUA,
    Origin: 'https://www.flipkart.com',
    Referer: `https://www.flipkart.com/?pid=${item.productId}&lid=${item.listingId}`,
  };
  if (cookie) headers.Cookie = cookie;

  try {
    const res = await fetch(CART_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    const ms = Date.now() - started;
    const http = res.status;
    const text = await res.text();
    if (http === 429) {
      return {
        ...base,
        ms,
        http,
        statusCode: null,
        outcome: 'http_429',
        presentInCart: null,
        errorCode: null,
        errorMessage: null,
      };
    }
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      return {
        ...base,
        ms,
        http,
        statusCode: null,
        outcome: 'parse_err',
        presentInCart: null,
        errorCode: null,
        errorMessage: null,
        err: text.slice(0, 200),
      };
    }
    const statusCode = typeof data?.STATUS_CODE === 'number' ? data.STATUS_CODE : null;
    if (statusCode === 429 || http === 429) {
      return {
        ...base,
        ms,
        http,
        statusCode,
        outcome: statusCode === 429 ? 'status_429' : 'http_429',
        presentInCart: null,
        errorCode: null,
        errorMessage: null,
      };
    }
    if (http !== 200) {
      return {
        ...base,
        ms,
        http,
        statusCode,
        outcome: 'http_other',
        presentInCart: null,
        errorCode: null,
        errorMessage: null,
        err: text.slice(0, 200),
      };
    }
    const entry = data?.RESPONSE?.cartResponse?.[item.listingId] ?? null;
    const presentInCart = entry ? Boolean(entry.presentInCart) : null;
    const errorCode = entry?.errorCode ?? null;
    const errorMessage = entry?.errorMessage ?? null;
    let outcome: CallOutcome = 'ok_other';
    if (presentInCart === true) outcome = 'ok_in';
    else if (errorCode === 'ERR_CO_007' || presentInCart === false) outcome = 'ok_oos';
    return {
      ...base,
      ms,
      http,
      statusCode,
      outcome,
      presentInCart,
      errorCode,
      errorMessage,
    };
  } catch (e: any) {
    return {
      ...base,
      ms: Date.now() - started,
      http: null,
      statusCode: null,
      outcome: 'net_err',
      presentInCart: null,
      errorCode: null,
      errorMessage: null,
      err: String(e?.message || e).slice(0, 200),
    };
  }
}

function summarize(rows: CallRow[]) {
  const byOutcome: Record<string, number> = {};
  const msAll: number[] = [];
  const byWorker: Record<string, { n: number; r429: number; ok: number; ms: number[] }> = {};
  const bySku: Record<string, { n: number; r429: number; ok: number; in: number; oos: number; ms: number[] }> = {};

  for (const r of rows) {
    byOutcome[r.outcome] = (byOutcome[r.outcome] || 0) + 1;
    msAll.push(r.ms);
    const w = (byWorker[r.worker] ||= { n: 0, r429: 0, ok: 0, ms: [] });
    w.n += 1;
    w.ms.push(r.ms);
    const is429 = r.outcome === 'http_429' || r.outcome === 'status_429';
    const isOk = r.outcome === 'ok_in' || r.outcome === 'ok_oos' || r.outcome === 'ok_other';
    if (is429) w.r429 += 1;
    if (isOk) w.ok += 1;

    const key = `${r.worker}|${r.productId}`;
    const s = (bySku[key] ||= { n: 0, r429: 0, ok: 0, in: 0, oos: 0, ms: [] });
    s.n += 1;
    s.ms.push(r.ms);
    if (is429) s.r429 += 1;
    if (isOk) s.ok += 1;
    if (r.outcome === 'ok_in') s.in += 1;
    if (r.outcome === 'ok_oos') s.oos += 1;
  }

  msAll.sort((a, b) => a - b);
  const r429 = (byOutcome.http_429 || 0) + (byOutcome.status_429 || 0);
  const success = (byOutcome.ok_in || 0) + (byOutcome.ok_oos || 0) + (byOutcome.ok_other || 0);

  const workerStats = Object.entries(byWorker)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([worker, v]) => {
      const ms = [...v.ms].sort((a, b) => a - b);
      return {
        worker,
        calls: v.n,
        success: v.ok,
        r429: v.r429,
        r429_pct: v.n ? Math.round((1000 * v.r429) / v.n) / 10 : 0,
        ms_p50: percentile(ms, 50),
        ms_p95: percentile(ms, 95),
      };
    });

  const skuStats = Object.entries(bySku)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, v]) => {
      const [worker, productId] = key.split('|');
      const ms = [...v.ms].sort((a, b) => a - b);
      return {
        worker,
        productId,
        calls: v.n,
        success: v.ok,
        in: v.in,
        oos: v.oos,
        r429: v.r429,
        ms_p50: percentile(ms, 50),
        ms_p95: percentile(ms, 95),
      };
    });

  return {
    total: rows.length,
    success,
    r429,
    r429_pct: rows.length ? Math.round((1000 * r429) / rows.length) / 10 : 0,
    byOutcome,
    ms_p50: percentile(msAll, 50),
    ms_p95: percentile(msAll, 95),
    ms_max: msAll.length ? msAll[msAll.length - 1] : null,
    workers: workerStats,
    skus: skuStats,
  };
}

async function runWorker(
  worker: string,
  items: Item[],
  opts: {
    passes: number | null;
    untilMs: number | null;
    intervalMs: number;
    cookie: string | null;
    verbose: boolean;
    onRow: (row: CallRow) => void;
  },
): Promise<void> {
  // concurrency = product count — one in-flight call per SKU, loop until stop
  await Promise.all(
    items.map(async item => {
      let pass = 0;
      while (true) {
        if (opts.untilMs != null && Date.now() >= opts.untilMs) break;
        pass += 1;
        if (opts.passes != null && pass > opts.passes) break;
        const loopStarted = Date.now();
        const row = await cartCall(item, pass, opts.cookie);
        opts.onRow(row);
        const is429 = row.outcome === 'http_429' || row.outcome === 'status_429';
        if (opts.verbose || is429 || row.outcome === 'net_err' || row.outcome === 'http_other') {
          const tag = is429
            ? '429'
            : row.outcome === 'ok_in'
              ? 'IN'
              : row.outcome === 'ok_oos'
                ? 'OOS'
                : row.outcome;
          console.log(
            `[${worker} p${pass}] ${item.productId.slice(0, 16)}… ${tag} ${row.ms}ms` +
              (row.errorCode ? ` ${row.errorCode}` : ''),
          );
        }
        if (opts.intervalMs > 0) {
          const remain = opts.intervalMs - (Date.now() - loopStarted);
          if (remain > 0) {
            if (opts.untilMs != null) {
              const left = opts.untilMs - Date.now();
              if (left <= 0) break;
              await sleep(Math.min(remain, left));
            } else {
              await sleep(remain);
            }
          }
        }
      }
    }),
  );
}

async function main() {
  const minutesHit = process.argv.find(a => a.startsWith('--minutes='));
  const minutes = minutesHit ? argNum('minutes', 0) : 0;
  const durationMode = minutes > 0;
  const passes = durationMode ? null : argNum('passes', 10);
  const intervalRaw = process.argv.find(a => a.startsWith('--interval-ms='));
  const intervalMs = intervalRaw ? Math.max(0, Number(intervalRaw.split('=')[1]) || 0) : 0;
  const workerArg = argList('workers');
  const workerNums = workerArg
    ? workerArg.map(s => Number(s.replace(/^worker-/, ''))).filter(n => n >= 1 && n <= 5)
    : [1, 2, 3, 4, 5];
  const useCookie = process.argv.includes('--cookie');
  const verbose = process.argv.includes('--verbose');
  const cookie = useCookie ? (process.env.FLIPKART_COOKIE || '').trim() || null : null;
  if (useCookie && !cookie) {
    console.error('`--cookie` set but FLIPKART_COOKIE empty');
    process.exit(1);
  }

  const items = await loadHotItems(workerNums);
  if (!items.length) {
    console.error('No Hot items with listing_id for', workerNums);
    process.exit(1);
  }

  const byWorker = new Map<string, Item[]>();
  for (const it of items) {
    const list = byWorker.get(it.worker) || [];
    list.push(it);
    byWorker.set(it.worker, list);
  }

  const outDir = path.join(process.cwd(), '.tmp', 'hot-cart-429-bench');
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const jsonlPath = path.join(outDir, `${stamp}.jsonl`);
  const summaryPath = path.join(outDir, `${stamp}.summary.json`);

  const started = Date.now();
  const untilMs = durationMode ? started + minutes * 60_000 : null;

  console.log(
    JSON.stringify({
      event: 'hot_cart_bench_start',
      mode: durationMode ? 'duration' : 'passes',
      minutes: durationMode ? minutes : null,
      passes,
      intervalMs,
      cookie: Boolean(cookie),
      verbose,
      workers: [...byWorker.entries()].map(([w, list]) => ({
        worker: w,
        products: list.length,
        concurrency: list.length,
        pids: list.map(i => i.productId),
      })),
      totalProducts: items.length,
      approxCallsPerSec:
        intervalMs > 0 ? Math.round((items.length / (intervalMs / 1000)) * 10) / 10 : null,
      note: durationMode
        ? `each SKU loops until wall clock${intervalMs ? ` @ ≥${intervalMs}ms period` : ' (burst)'}; heartbeat 15s; 429/errors only unless --verbose`
        : 'fixed passes per SKU',
    }),
  );

  const rows: CallRow[] = [];
  let lastBeat = started;
  const heartbeat = setInterval(() => {
    const snap = summarize(rows);
    const elapsedSec = Math.round((Date.now() - started) / 1000);
    console.log(
      JSON.stringify({
        event: 'hot_cart_bench_heartbeat',
        elapsedSec,
        total: snap.total,
        success: snap.success,
        r429: snap.r429,
        r429_pct: snap.r429_pct,
        ms_p50: snap.ms_p50,
        ms_p95: snap.ms_p95,
        rate_per_sec: elapsedSec ? Math.round((snap.total / elapsedSec) * 10) / 10 : null,
      }),
    );
    lastBeat = Date.now();
  }, 15_000);

  await Promise.all(
    [...byWorker.entries()].map(([worker, list]) =>
      runWorker(worker, list, {
        passes,
        untilMs,
        intervalMs,
        cookie,
        verbose,
        onRow: row => {
          rows.push(row);
          fs.appendFileSync(jsonlPath, `${JSON.stringify(row)}\n`);
        },
      }),
    ),
  );
  clearInterval(heartbeat);
  void lastBeat;

  const wallMs = Date.now() - started;
  const summary = {
    event: 'hot_cart_bench_done',
    wallMs,
    mode: durationMode ? 'duration' : 'passes',
    minutes: durationMode ? minutes : null,
    passes,
    intervalMs,
    cookie: Boolean(cookie),
    out: { jsonl: jsonlPath, summary: summaryPath },
    ...summarize(rows),
  };
  fs.writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
