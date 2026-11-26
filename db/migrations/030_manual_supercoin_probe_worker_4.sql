-- Fourth availability-probe shard (worker-4).
ALTER TABLE flipkart_manual_supercoin_watches
  DROP CONSTRAINT IF EXISTS flipkart_manual_supercoin_watches_probe_worker_check;

ALTER TABLE flipkart_manual_supercoin_watches
  ADD CONSTRAINT flipkart_manual_supercoin_watches_probe_worker_check
  CHECK (probe_worker IN ('worker-1', 'worker-2', 'worker-3', 'worker-4'));
