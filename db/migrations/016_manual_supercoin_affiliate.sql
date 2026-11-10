ALTER TABLE flipkart_manual_supercoin_watches
  ADD COLUMN affiliate_url text,
  ADD COLUMN affiliate_provider text,
  ADD COLUMN affiliate_status text NOT NULL DEFAULT 'pending'
    CHECK (affiliate_status IN ('pending', 'ready', 'failed')),
  ADD COLUMN affiliate_last_attempted_at timestamptz,
  ADD COLUMN affiliate_error text;

CREATE INDEX flipkart_manual_supercoin_affiliate_pending_idx
  ON flipkart_manual_supercoin_watches(affiliate_status, affiliate_last_attempted_at)
  WHERE active AND affiliate_status <> 'ready';
