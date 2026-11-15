-- Snapshot of the last confident non-empty delivery pin list (survives restock NULL / OOS []).
-- Used by Telegram "Last pins" — same pagination as View locations, no live refresh.
ALTER TABLE flipkart_manual_supercoin_watches
  ADD COLUMN IF NOT EXISTS last_stock_available_pins jsonb,
  ADD COLUMN IF NOT EXISTS last_stock_available_pins_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_stock_available_pins_seller text;

-- Backfill from current non-empty, non-partial stock_pins only.
-- Partial early-exit samples must not be frozen as "last good".
UPDATE flipkart_manual_supercoin_watches
SET last_stock_available_pins = stock_pins,
    last_stock_available_pins_at = COALESCE(stock_checked_at, updated_at, now()),
    last_stock_available_pins_seller = seller
WHERE last_stock_available_pins IS NULL
  AND stock_pins IS NOT NULL
  AND jsonb_typeof(stock_pins) = 'array'
  AND jsonb_array_length(stock_pins) > 0
  AND COALESCE(stock_pins_partial, false) = false;
