-- Dynamic scan queue + Telegram notification outbox (Postgres-only; no Redis).
-- Default live path stays the classic scan-loop until MANUAL_SUPERCOIN_QUEUE_MODE=on.

CREATE TABLE IF NOT EXISTS manual_supercoin_scan_jobs (
  id bigserial PRIMARY KEY,
  product_id text NOT NULL REFERENCES flipkart_manual_supercoin_watches(product_id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'leased', 'done', 'failed', 'dead')),
  scheduled_at timestamptz NOT NULL DEFAULT now(),
  leased_by text,
  lease_expires_at timestamptz,
  claim_token uuid,
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  required_worker text
    CHECK (required_worker IS NULL OR required_worker IN ('mac', 'vm')),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS manual_supercoin_scan_jobs_claim_idx
  ON manual_supercoin_scan_jobs (status, scheduled_at, id);

CREATE INDEX IF NOT EXISTS manual_supercoin_scan_jobs_lease_idx
  ON manual_supercoin_scan_jobs (status, lease_expires_at)
  WHERE status = 'leased';

-- At most one active (queued/leased) job per product.
CREATE UNIQUE INDEX IF NOT EXISTS manual_supercoin_scan_jobs_one_active_uidx
  ON manual_supercoin_scan_jobs (product_id)
  WHERE status IN ('queued', 'leased');

CREATE TRIGGER manual_supercoin_scan_jobs_updated_at
  BEFORE UPDATE ON manual_supercoin_scan_jobs
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS manual_supercoin_notification_outbox (
  id bigserial PRIMARY KEY,
  event_key text NOT NULL,
  product_id text NOT NULL REFERENCES flipkart_manual_supercoin_watches(product_id) ON DELETE CASCADE,
  kind text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'dead')),
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 8,
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_expires_at timestamptz,
  claim_token uuid,
  last_error text,
  telegram_message_id bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS manual_supercoin_notification_outbox_event_key_uidx
  ON manual_supercoin_notification_outbox (event_key);

CREATE INDEX IF NOT EXISTS manual_supercoin_notification_outbox_claim_idx
  ON manual_supercoin_notification_outbox (status, available_at, id);

CREATE TRIGGER manual_supercoin_notification_outbox_updated_at
  BEFORE UPDATE ON manual_supercoin_notification_outbox
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE manual_supercoin_scan_jobs IS
  'Postgres job queue for Manual SuperCoins product scans (Mac/VM claim via SKIP LOCKED).';
COMMENT ON TABLE manual_supercoin_notification_outbox IS
  'Deduped Telegram stock alerts; VM sender drains pending rows.';
