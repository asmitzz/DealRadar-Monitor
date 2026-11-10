ALTER TABLE flipkart_manual_supercoin_watches
  ADD COLUMN in_stock boolean,
  ADD COLUMN stock_deliverable_count integer,
  ADD COLUMN stock_checked integer,
  ADD COLUMN stock_checked_at timestamptz,
  ADD COLUMN stock_error text;

CREATE INDEX flipkart_manual_supercoin_stock_idx
  ON flipkart_manual_supercoin_watches(in_stock, stock_checked_at DESC NULLS LAST)
  WHERE active;
