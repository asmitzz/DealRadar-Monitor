-- Earnly affiliate links are stored separately from ExtraPe (affiliate_*).
-- Existing catalogue rows are marked skipped so scans/alerts do not call Earnly.
ALTER TABLE flipkart_manual_supercoin_watches
  ADD COLUMN earnly_affiliate_url text,
  ADD COLUMN earnly_affiliate_status text NOT NULL DEFAULT 'pending'
    CHECK (earnly_affiliate_status IN ('pending', 'ready', 'failed', 'skipped')),
  ADD COLUMN earnly_affiliate_error text,
  ADD COLUMN earnly_affiliate_last_attempted_at timestamptz;

UPDATE flipkart_manual_supercoin_watches
SET earnly_affiliate_status = 'skipped'
WHERE earnly_affiliate_url IS NULL
  AND earnly_affiliate_status = 'pending';

CREATE TABLE IF NOT EXISTS app_settings (
  key text PRIMARY KEY,
  value text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO app_settings(key, value)
VALUES ('manual_supercoin_affiliate_provider', 'earnly')
ON CONFLICT (key) DO NOTHING;
