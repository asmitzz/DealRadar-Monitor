CREATE TABLE flipkart_manual_supercoin_watches (
  product_id text PRIMARY KEY,
  label text NOT NULL,
  source_short_url text,
  product_url text NOT NULL,
  listing_id text,
  title text,
  brand text,
  image_url text,
  price numeric,
  coin_amount integer,
  supercoin_percentage numeric,
  banner_text text,
  has_banner boolean NOT NULL DEFAULT false,
  eligible boolean NOT NULL DEFAULT false,
  session text,
  last_error text,
  last_checked_at timestamptz,
  first_added_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  active boolean NOT NULL DEFAULT true
);

CREATE INDEX flipkart_manual_supercoin_banner_idx
  ON flipkart_manual_supercoin_watches(has_banner, eligible, supercoin_percentage DESC NULLS LAST)
  WHERE active;
CREATE INDEX flipkart_manual_supercoin_checked_idx
  ON flipkart_manual_supercoin_watches(last_checked_at DESC NULLS LAST);

CREATE TRIGGER flipkart_manual_supercoin_watches_updated_at
  BEFORE UPDATE ON flipkart_manual_supercoin_watches
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE flipkart_manual_supercoin_scan_runs (
  id bigserial PRIMARY KEY,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  status text NOT NULL CHECK (status IN ('running', 'success', 'failed')),
  products_checked integer NOT NULL DEFAULT 0,
  products_with_banner integer NOT NULL DEFAULT 0,
  products_eligible integer NOT NULL DEFAULT 0,
  products_failed integer NOT NULL DEFAULT 0,
  error_message text
);

CREATE INDEX flipkart_manual_supercoin_scan_runs_recent_idx
  ON flipkart_manual_supercoin_scan_runs(started_at DESC);
