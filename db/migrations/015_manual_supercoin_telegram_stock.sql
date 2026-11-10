ALTER TABLE flipkart_manual_supercoin_watches
  ADD COLUMN seller text,
  ADD COLUMN stock_pins jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN previously_in_stock boolean NOT NULL DEFAULT false,
  ADD COLUMN last_stock_notified_at timestamptz;

CREATE INDEX flipkart_manual_supercoin_notify_idx
  ON flipkart_manual_supercoin_watches(previously_in_stock, in_stock, eligible)
  WHERE active;
