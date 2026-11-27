/**
 * Re-assign flipkart_manual_supercoin_watches.probe_worker equally across worker-1..4.
 * Usage: npx tsx --env-file=.env scripts/rebalance-probe-workers.ts
 *
 * Probeable (active + scan_notify) and the rest are balanced separately so pass
 * wall-time stays even while bookkeeping rows still get a shard.
 */
import { db } from '../src/lib/db';

const WORKERS = ['worker-1', 'worker-2', 'worker-3', 'worker-4'] as const;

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

  await db.query(`
    WITH probeable AS (
      SELECT product_id,
             ((ROW_NUMBER() OVER (ORDER BY product_id) - 1) % 4) AS shard
      FROM flipkart_manual_supercoin_watches
      WHERE active = true AND COALESCE(scan_notify, true) = true
    ),
    other AS (
      SELECT product_id,
             ((ROW_NUMBER() OVER (ORDER BY product_id) - 1) % 4) AS shard
      FROM flipkart_manual_supercoin_watches
      WHERE NOT (active = true AND COALESCE(scan_notify, true) = true)
    ),
    assigned AS (
      SELECT product_id,
             CASE shard
               WHEN 0 THEN 'worker-1'
               WHEN 1 THEN 'worker-2'
               WHEN 2 THEN 'worker-3'
               ELSE 'worker-4'
             END AS probe_worker
      FROM probeable
      UNION ALL
      SELECT product_id,
             CASE shard
               WHEN 0 THEN 'worker-1'
               WHEN 1 THEN 'worker-2'
               WHEN 2 THEN 'worker-3'
               ELSE 'worker-4'
             END AS probe_worker
      FROM other
    )
    UPDATE flipkart_manual_supercoin_watches w
    SET probe_worker = a.probe_worker,
        updated_at = now()
    FROM assigned a
    WHERE w.product_id = a.product_id
      AND w.probe_worker IS DISTINCT FROM a.probe_worker
  `);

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
    workers: WORKERS,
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
