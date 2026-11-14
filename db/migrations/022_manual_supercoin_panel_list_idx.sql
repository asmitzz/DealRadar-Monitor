-- Panel list: active banner watches ordered by eligibility / SuperCoin % / freshness,
-- optionally filtered by in_stock. Keeps stock_pins out of the hot path (selected separately).
CREATE INDEX IF NOT EXISTS flipkart_manual_supercoin_panel_page_idx
  ON flipkart_manual_supercoin_watches (
    in_stock,
    eligible DESC,
    supercoin_percentage DESC NULLS LAST,
    updated_at DESC,
    product_id
  )
  WHERE active = true AND has_banner = true;

COMMENT ON INDEX flipkart_manual_supercoin_panel_page_idx IS
  'Manual SuperCoins panel pagination (50/page) — active + has_banner + stock filter + sort.';
