-- Early-exit city-pin scans store a short pin sample; View locations must
-- run a full pass when this flag is true (do not key off pin count alone).
ALTER TABLE flipkart_manual_supercoin_watches
  ADD COLUMN IF NOT EXISTS stock_pins_partial boolean NOT NULL DEFAULT false;
