ALTER TABLE supercoin_deals
  ADD COLUMN affiliate_url text,
  ADD COLUMN affiliate_provider text,
  ADD COLUMN affiliate_status text NOT NULL DEFAULT 'pending'
    CHECK (affiliate_status IN ('pending', 'ready', 'failed')),
  ADD COLUMN affiliate_last_attempted_at timestamptz,
  ADD COLUMN affiliate_error text;

CREATE INDEX supercoin_deals_affiliate_pending_idx
  ON supercoin_deals(affiliate_status, affiliate_last_attempted_at)
  WHERE affiliate_status <> 'ready';
