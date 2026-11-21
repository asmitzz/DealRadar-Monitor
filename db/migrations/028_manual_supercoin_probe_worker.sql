-- Shard Manual SuperCoins watches across availability-probe processes.
-- Each probe sets AVAILABILITY_PROBE_WORKER=worker-1|worker-2 and only loads its shard.
ALTER TABLE flipkart_manual_supercoin_watches
  ADD COLUMN IF NOT EXISTS probe_worker text NOT NULL DEFAULT 'worker-1';

ALTER TABLE flipkart_manual_supercoin_watches
  DROP CONSTRAINT IF EXISTS flipkart_manual_supercoin_watches_probe_worker_check;

ALTER TABLE flipkart_manual_supercoin_watches
  ADD CONSTRAINT flipkart_manual_supercoin_watches_probe_worker_check
  CHECK (probe_worker IN ('worker-1', 'worker-2'));

CREATE INDEX IF NOT EXISTS flipkart_manual_supercoin_watches_probe_worker_active_idx
  ON flipkart_manual_supercoin_watches (probe_worker)
  WHERE active = true;

-- Balance probeable watches (active + scan_notify) half/half — drives pass wall time.
-- Inactive / alerts-off also split for bookkeeping.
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
WHERE w.product_id = a.product_id;
