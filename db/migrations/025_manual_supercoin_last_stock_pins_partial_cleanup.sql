-- Migration 024 initially backfilled any non-empty stock_pins (including partial
-- early-exit samples). Clear those bad snapshots when they still match the
-- current partial stock_pins list. Confident last-pins (or a later full write)
-- are left alone.
UPDATE flipkart_manual_supercoin_watches
SET last_stock_available_pins = NULL,
    last_stock_available_pins_at = NULL,
    last_stock_available_pins_seller = NULL
WHERE COALESCE(stock_pins_partial, false) = true
  AND last_stock_available_pins IS NOT NULL
  AND stock_pins IS NOT NULL
  AND last_stock_available_pins = stock_pins;
