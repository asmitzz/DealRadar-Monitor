/**
 * Trim extension_auto_buy_events so the table stays small.
 *
 * Default: delete rows OLDER than 24 hours (keep the last day for Buy on Alert).
 * That is what you want for “less data” — not wiping the last 24h (those are the
 * useful recent buy/cancel events the extension may still poll).
 *
 * Usage:
 *   npx tsx --env-file=.env scripts/clear-extension-auto-buy-events.ts
 *   npx tsx --env-file=.env scripts/clear-extension-auto-buy-events.ts --hours=48
 *   npx tsx --env-file=.env scripts/clear-extension-auto-buy-events.ts --dry-run
 *
 * Mac .env DATABASE_URL → VM via SSH tunnel (5433) when that tunnel is up.
 */
import { query } from '../src/lib/db';

function argValue(name: string): string | null {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return null;
  if (hit.includes('=')) return hit.split('=').slice(1).join('=') || null;
  const i = process.argv.indexOf(hit);
  return process.argv[i + 1] && !process.argv[i + 1].startsWith('-')
    ? process.argv[i + 1]
    : null;
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const hoursRaw = argValue('hours') ?? process.env.HOURS ?? '24';  const hours = Math.max(1, Number(hoursRaw) || 24);

  const before = await query<{ count: string; oldest: Date | null; newest: Date | null }>(
    `SELECT count(*)::text AS count,
            min(created_at) AS oldest,
            max(created_at) AS newest
     FROM extension_auto_buy_events`,
  );
  const stale = await query<{ count: string }>(
    `SELECT count(*)::text AS count
     FROM extension_auto_buy_events
     WHERE created_at < now() - ($1::text || ' hours')::interval`,
    [String(hours)],
  );

  const summary = {
    event: dryRun ? 'auto_buy_events_trim_dry_run' : 'auto_buy_events_trim',
    keepLastHours: hours,
    total: Number(before[0]?.count || 0),
    olderThanCutoff: Number(stale[0]?.count || 0),
    oldest: before[0]?.oldest ?? null,
    newest: before[0]?.newest ?? null,
  };

  if (dryRun) {
    console.log(JSON.stringify({ ...summary, deleted: 0 }, null, 2));
    return;
  }

  const deleted = await query<{ id: string }>(
    `DELETE FROM extension_auto_buy_events
     WHERE created_at < now() - ($1::text || ' hours')::interval
     RETURNING id`,
    [String(hours)],
  );

  const after = await query<{ count: string }>(
    `SELECT count(*)::text AS count FROM extension_auto_buy_events`,
  );

  console.log(JSON.stringify({
    ...summary,
    deleted: deleted.length,
    remaining: Number(after[0]?.count || 0),
  }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
