/**
 * Re-assign flipkart_manual_supercoin_watches.probe_worker half/half by product_id.
 * Usage: npx tsx --env-file=.env scripts/rebalance-probe-workers.ts
 */
import { db } from '../src/lib/db';

async function main() {
  const before = await db.query<{ probe_worker: string; n: string }>(
    `SELECT probe_worker, COUNT(*)::text AS n
     FROM flipkart_manual_supercoin_watches
     GROUP BY probe_worker
     ORDER BY probe_worker`,
  );
  console.log(JSON.stringify({ event: 'probe_worker_before', rows: before.rows }));

  // Balance the probeable set (active + scan_notify) — that drives pass wall time.
  // Inactive / alerts-off watches still get a shard for bookkeeping.
  await db.query(`
    WITH probeable AS (
      SELECT product_id,
             ROW_NUMBER() OVER (ORDER BY product_id) AS rn,
             COUNT(*) OVER () AS n
      FROM flipkart_manual_supercoin_watches
      WHERE active = true AND COALESCE(scan_notify, true) = true
    ),
    other AS (
      SELECT product_id,
             ROW_NUMBER() OVER (ORDER BY product_id) AS rn,
             COUNT(*) OVER () AS n
      FROM flipkart_manual_supercoin_watches
      WHERE NOT (active = true AND COALESCE(scan_notify, true) = true)
    ),
    assigned AS (
      SELECT product_id,
             CASE WHEN rn <= CEIL(n / 2.0) THEN 'worker-1' ELSE 'worker-2' END AS probe_worker
      FROM probeable
      UNION ALL
      SELECT product_id,
             CASE WHEN rn <= CEIL(n / 2.0) THEN 'worker-1' ELSE 'worker-2' END AS probe_worker
      FROM other
    )
    UPDATE flipkart_manual_supercoin_watches w
    SET probe_worker = a.probe_worker,
        updated_at = now()
    FROM assigned a
    WHERE w.product_id = a.product_id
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
  console.log(JSON.stringify({ event: 'probe_worker_after', rows: after.rows }));
}

main()
  .catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.end().catch(() => undefined);
  });
