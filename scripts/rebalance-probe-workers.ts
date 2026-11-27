/**
 * Re-assign rest catalogue (not on hot worker-1..15) equally across worker-16..19.
 * Hot 1-SKU shards are left untouched.
 *
 * Usage: npx tsx --env-file=.env scripts/rebalance-probe-workers.ts
 *
 * Probeable (active + scan_notify) and the rest are balanced separately so pass
 * wall-time stays even while bookkeeping rows still get a shard.
 */
import { AVAILABILITY_PROBE_REST_WORKERS } from '../src/lib/manual-supercoin-availability-probe';
import { db } from '../src/lib/db';

const HOT_WORKERS = Array.from({ length: 15 }, (_, i) => `worker-${i + 1}`);
const REST_WORKERS = [...AVAILABILITY_PROBE_REST_WORKERS];
const REST_COUNT = REST_WORKERS.length;

async function main() {
  const before = await db.query<{ probe_worker: string; n: string; active: string; probeable: string }>(
    `SELECT probe_worker,
            COUNT(*)::text AS n,
            COUNT(*) FILTER (WHERE active)::text AS active,
            COUNT(*) FILTER (WHERE active AND COALESCE(scan_notify, true))::text AS probeable
     FROM flipkart_manual_supercoin_watches
     GROUP BY probe_worker
     ORDER BY probe_worker`,
  );
  console.log(JSON.stringify({ event: 'probe_worker_before', rows: before.rows }));

  await db.query(
    `
    WITH rest_rows AS (
      SELECT product_id,
             active,
             COALESCE(scan_notify, true) AS scan_notify
      FROM flipkart_manual_supercoin_watches
      WHERE probe_worker IS NULL
         OR probe_worker NOT IN (${HOT_WORKERS.map((_, i) => `$${i + 1}`).join(', ')})
    ),
    probeable AS (
      SELECT product_id,
             ((ROW_NUMBER() OVER (ORDER BY product_id) - 1) % ${REST_COUNT}) AS shard
      FROM rest_rows
      WHERE active = true AND scan_notify = true
    ),
    other AS (
      SELECT product_id,
             ((ROW_NUMBER() OVER (ORDER BY product_id) - 1) % ${REST_COUNT}) AS shard
      FROM rest_rows
      WHERE NOT (active = true AND scan_notify = true)
    ),
    assigned AS (
      SELECT product_id,
             CASE shard
               WHEN 0 THEN '${REST_WORKERS[0]}'
               WHEN 1 THEN '${REST_WORKERS[1]}'
               WHEN 2 THEN '${REST_WORKERS[2]}'
               ELSE '${REST_WORKERS[3]}'
             END AS probe_worker
      FROM probeable
      UNION ALL
      SELECT product_id,
             CASE shard
               WHEN 0 THEN '${REST_WORKERS[0]}'
               WHEN 1 THEN '${REST_WORKERS[1]}'
               WHEN 2 THEN '${REST_WORKERS[2]}'
               ELSE '${REST_WORKERS[3]}'
             END AS probe_worker
      FROM other
    )
    UPDATE flipkart_manual_supercoin_watches w
    SET probe_worker = a.probe_worker,
        updated_at = now()
    FROM assigned a
    WHERE w.product_id = a.product_id
      AND w.probe_worker IS DISTINCT FROM a.probe_worker
    `,
    HOT_WORKERS,
  );

  const after = await db.query<{ probe_worker: string; n: string; active: string; probeable: string }>(
    `SELECT probe_worker,
            COUNT(*)::text AS n,
            COUNT(*) FILTER (WHERE active)::text AS active,
            COUNT(*) FILTER (WHERE active AND COALESCE(scan_notify, true))::text AS probeable
     FROM flipkart_manual_supercoin_watches
     GROUP BY probe_worker
     ORDER BY probe_worker`,
  );
  console.log(JSON.stringify({
    event: 'probe_worker_after',
    restWorkers: REST_WORKERS,
    rows: after.rows,
  }));
}

main()
  .catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.end().catch(() => undefined);
  });
