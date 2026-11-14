-- Restock without a pin list must clear stock_pins to SQL NULL so View locations
-- treats it as a cache miss (Fetching) instead of confident empty [].
ALTER TABLE flipkart_manual_supercoin_watches
  ALTER COLUMN stock_pins DROP NOT NULL,
  ALTER COLUMN stock_pins SET DEFAULT NULL;
