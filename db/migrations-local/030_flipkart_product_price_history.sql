-- Deal-finder price snapshots (Mac Docker only — do not apply on VM).
CREATE TABLE IF NOT EXISTS flipkart_product_price_history (
  id bigserial PRIMARY KEY,
  product_id text NOT NULL,
  price numeric,
  mrp numeric,
  seller text,
  has_banner boolean NOT NULL DEFAULT false,
  coin_amount numeric,
  sc_percentage numeric,
  mrp_discount_pct numeric,
  seen_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS flipkart_product_price_history_pid_seen_idx
  ON flipkart_product_price_history (product_id, seen_at DESC);
