CREATE TABLE supercoin_deals (
  source text NOT NULL DEFAULT 'wealthydimes',
  product_id text NOT NULL,
  category text NOT NULL,
  title text NOT NULL,
  product_url text NOT NULL,
  image_url text,
  mrp numeric,
  listed_price numeric,
  effective_price numeric,
  supercoin_discount numeric,
  coins_used integer,
  coins_needed integer,
  supercoin_label text,
  stock_status text,
  offer_observed_at timestamptz,
  source_page integer NOT NULL DEFAULT 1,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, product_id)
);
CREATE INDEX supercoin_deals_category_seen_idx ON supercoin_deals(category, last_seen_at DESC);

CREATE TABLE supercoin_sync_runs (
  id bigserial PRIMARY KEY,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  source text NOT NULL DEFAULT 'wealthydimes',
  category text NOT NULL,
  source_page integer NOT NULL,
  status text NOT NULL CHECK (status IN ('running','success','failed')),
  products_fetched integer NOT NULL DEFAULT 0,
  products_upserted integer NOT NULL DEFAULT 0,
  duration_ms integer,
  error_message text
);
CREATE INDEX supercoin_sync_runs_recent_idx ON supercoin_sync_runs(started_at DESC);
