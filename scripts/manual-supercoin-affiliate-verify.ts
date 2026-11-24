/**
 * Resolve Earnly / ExtraPe affiliate shorts and verify they land on the expected
 * Flipkart pid (+ listing_id / lid when stored).
 *
 * Usage:
 *   npx tsx --env-file=.env scripts/manual-supercoin-affiliate-verify.ts
 *   npx tsx --env-file=.env scripts/manual-supercoin-affiliate-verify.ts --provider=earnly
 *   npx tsx --env-file=.env scripts/manual-supercoin-affiliate-verify.ts --pid=WATGGDFTHM5UP7EF
 *   npx tsx --env-file=.env scripts/manual-supercoin-affiliate-verify.ts --limit=20
 *   npx tsx --env-file=.env scripts/manual-supercoin-affiliate-verify.ts --strict-lid
 *
 * Exit 1 if any pid mismatch (or lid mismatch when --strict-lid / listing_id set).
 */
import { db } from '../src/lib/db';
import {
  listManualSupercoinWatches,
  type ManualSupercoinWatch,
} from '../src/lib/manual-supercoin-watches';
import { normalizeWatchListingId } from '../src/lib/manual-supercoin-availability-probe';

type Provider = 'both' | 'earnly' | 'extrape';

const PROVIDER: Provider = (() => {
  const raw = process.argv.find(a => a.startsWith('--provider='))?.slice('--provider='.length);
  return raw === 'earnly' || raw === 'extrape' || raw === 'both' ? raw : 'both';
})();
const ONLY_PID = process.argv.find(a => a.startsWith('--pid='))?.slice('--pid='.length)?.trim().toUpperCase() || null;
const LIMIT = Number(process.argv.find(a => a.startsWith('--limit='))?.slice('--limit='.length) || '') || 0;
const STRICT_LID = process.argv.includes('--strict-lid');
const CONCURRENCY = Number(process.env.AFFILIATE_VERIFY_CONCURRENCY || 6) || 6;
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

type ResolveResult = {
  ok: boolean;
  finalUrl: string | null;
  hops: number;
  error?: string;
};

/** Follow redirects for fkrt.co / fkrtt.in / Flipkart affiliate hops (max 12). */
export async function resolveAffiliateDestination(startUrl: string): Promise<ResolveResult> {
  let current = startUrl.trim();
  const seen = new Set<string>();
  let hops = 0;
  try {
    for (let i = 0; i < 12; i += 1) {
      if (seen.has(current)) {
        return { ok: false, finalUrl: current, hops, error: 'redirect_loop' };
      }
      seen.add(current);
      const parsed = new URL(current);
      const host = parsed.hostname.toLowerCase();
      // Landed on Flipkart (or dl.) product / home with tracking — stop.
      if (host.includes('flipkart.com') || host.endsWith('flipkart.net')) {
        return { ok: true, finalUrl: current, hops };
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12_000);
      let response: Response;
      try {
        response = await fetch(current, {
          method: 'GET',
          redirect: 'manual',
          cache: 'no-store',
          signal: controller.signal,
          headers: {
            Accept: 'text/html,application/xhtml+xml',
            'User-Agent': USER_AGENT,
          },
        });
      } finally {
        clearTimeout(timer);
      }

      hops += 1;
      const location = response.headers.get('location');
      if (location) {
        current = new URL(location, current).toString();
        continue;
      }

      // Some shorteners return 200 + HTML meta refresh / JS — try Location-less body.
      if (response.ok) {
        const text = await response.text();
        const meta = text.match(/http-equiv=["']?refresh["']?[^>]*content=["'][^"']*url=([^"'>\s]+)/i);
        const js = text.match(/location\.(?:href|replace)\s*=\s*["'](https?:\/\/[^"']+)["']/i);
        const next = meta?.[1] || js?.[1];
        if (next) {
          current = new URL(next, current).toString();
          continue;
        }
        // Already final non-FK page
        return { ok: true, finalUrl: current, hops };
      }

      return {
        ok: false,
        finalUrl: current,
        hops,
        error: `HTTP ${response.status}`,
      };
    }
    return { ok: false, finalUrl: current, hops, error: 'too_many_hops' };
  } catch (error) {
    return {
      ok: false,
      finalUrl: current,
      hops,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function pidLidFromUrl(url: string | null | undefined): { pid: string | null; lid: string | null; host: string | null } {
  if (!url) return { pid: null, lid: null, host: null };
  try {
    const parsed = new URL(url);
    const pid = (parsed.searchParams.get('pid') || '').trim().toUpperCase() || null;
    const lid = (parsed.searchParams.get('lid') || '').trim().toUpperCase() || null;
    // Sometimes pid only in path slug? keep searchParams primary.
    return { pid: pid && /^[A-Z0-9]{16}$/.test(pid) ? pid : null, lid, host: parsed.hostname.toLowerCase() };
  } catch {
    return { pid: null, lid: null, host: null };
  }
}

type CheckRow = {
  pid: string;
  provider: 'earnly' | 'extrape';
  shortUrl: string;
  expectedLid: string | null;
  finalUrl: string | null;
  finalPid: string | null;
  finalLid: string | null;
  hops: number;
  status: 'ok' | 'pid_mismatch' | 'lid_mismatch' | 'resolve_failed' | 'not_flipkart';
  error?: string;
};

function evaluate(
  watch: ManualSupercoinWatch,
  provider: 'earnly' | 'extrape',
  shortUrl: string,
  resolved: ResolveResult,
): CheckRow {
  const expectedLid = normalizeWatchListingId(watch.productId, watch.listingId);
  const base: CheckRow = {
    pid: watch.productId,
    provider,
    shortUrl,
    expectedLid,
    finalUrl: resolved.finalUrl,
    finalPid: null,
    finalLid: null,
    hops: resolved.hops,
    status: 'ok',
  };
  if (!resolved.ok || !resolved.finalUrl) {
    return { ...base, status: 'resolve_failed', error: resolved.error || 'resolve_failed' };
  }
  const { pid, lid, host } = pidLidFromUrl(resolved.finalUrl);
  base.finalPid = pid;
  base.finalLid = lid;
  if (!host?.includes('flipkart')) {
    return { ...base, status: 'not_flipkart', error: `host=${host}` };
  }
  if (pid !== watch.productId) {
    return { ...base, status: 'pid_mismatch' };
  }
  // Lid: required when DB has listing_id (or --strict-lid always when expected).
  if (expectedLid) {
    if (lid !== expectedLid) {
      return { ...base, status: 'lid_mismatch' };
    }
  } else if (STRICT_LID && !lid) {
    return { ...base, status: 'lid_mismatch', error: 'no_lid_on_destination' };
  }
  return base;
}

async function main() {
  let watches = await listManualSupercoinWatches({ activeOnly: true });
  if (ONLY_PID) watches = watches.filter(w => w.productId === ONLY_PID);
  const jobs: Array<{ watch: ManualSupercoinWatch; provider: 'earnly' | 'extrape'; shortUrl: string }> = [];
  for (const watch of watches) {
    if (PROVIDER !== 'extrape' && watch.earnlyAffiliateStatus === 'ready' && watch.earnlyAffiliateUrl) {
      jobs.push({ watch, provider: 'earnly', shortUrl: watch.earnlyAffiliateUrl });
    }
    if (PROVIDER !== 'earnly' && watch.affiliateStatus === 'ready' && watch.affiliateUrl) {
      jobs.push({ watch, provider: 'extrape', shortUrl: watch.affiliateUrl });
    }
  }
  const queue = LIMIT > 0 ? jobs.slice(0, LIMIT) : jobs;

  console.log(JSON.stringify({
    event: 'affiliate_verify_start',
    provider: PROVIDER,
    strictLid: STRICT_LID,
    totalWatches: watches.length,
    jobs: queue.length,
    concurrency: CONCURRENCY,
  }));

  const results: CheckRow[] = [];
  let cursor = 0;

  async function worker() {
    while (cursor < queue.length) {
      const job = queue[cursor++];
      const resolved = await resolveAffiliateDestination(job.shortUrl);
      const row = evaluate(job.watch, job.provider, job.shortUrl, resolved);
      results.push(row);
      if (row.status !== 'ok') {
        console.log(JSON.stringify({ event: 'affiliate_verify_fail', ...row }));
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, Math.max(queue.length, 1)) }, () => worker()),
  );

  const summary = {
    event: 'affiliate_verify_done',
    total: results.length,
    ok: results.filter(r => r.status === 'ok').length,
    pid_mismatch: results.filter(r => r.status === 'pid_mismatch').length,
    lid_mismatch: results.filter(r => r.status === 'lid_mismatch').length,
    resolve_failed: results.filter(r => r.status === 'resolve_failed').length,
    not_flipkart: results.filter(r => r.status === 'not_flipkart').length,
    byProvider: {
      earnly: {
        ok: results.filter(r => r.provider === 'earnly' && r.status === 'ok').length,
        fail: results.filter(r => r.provider === 'earnly' && r.status !== 'ok').length,
      },
      extrape: {
        ok: results.filter(r => r.provider === 'extrape' && r.status === 'ok').length,
        fail: results.filter(r => r.provider === 'extrape' && r.status !== 'ok').length,
      },
    },
  };
  console.log(JSON.stringify(summary));

  // pid must match; lid must match when DB has listing_id (see evaluate).
  if (summary.ok !== summary.total) {
    process.exitCode = 1;
  }
}

main()
  .catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.end().catch(() => undefined);
  });
