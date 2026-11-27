-- Hot 1-SKU shards worker-1..15 + rest catalogue split across worker-16..19.
ALTER TABLE flipkart_manual_supercoin_watches
  DROP CONSTRAINT IF EXISTS flipkart_manual_supercoin_watches_probe_worker_check;

ALTER TABLE flipkart_manual_supercoin_watches
  ADD CONSTRAINT flipkart_manual_supercoin_watches_probe_worker_check
  CHECK (probe_worker IN (
    'worker-1', 'worker-2', 'worker-3', 'worker-4',
    'worker-5', 'worker-6', 'worker-7', 'worker-8',
    'worker-9', 'worker-10', 'worker-11', 'worker-12',
    'worker-13', 'worker-14', 'worker-15', 'worker-16',
    'worker-17', 'worker-18', 'worker-19'
  ));
