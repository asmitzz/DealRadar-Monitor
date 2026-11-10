ALTER TABLE flipkart_manual_supercoin_scan_runs
  ADD COLUMN products_total integer NOT NULL DEFAULT 0,
  ADD COLUMN progress_label text;
