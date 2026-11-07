CREATE TABLE flipkart_catalog_products (
  product_id text PRIMARY KEY,
  search_query text NOT NULL,
  canonical_url text NOT NULL UNIQUE,
  title text NOT NULL,
  brand text,
  category text,
  description text,
  image_urls jsonb NOT NULL DEFAULT '[]'::jsonb,
  price numeric,
  mrp numeric,
  currency text,
  availability text,
  seller text,
  rating numeric,
  review_count integer,
  supercoin_amount integer,
  supercoin_percentage numeric,
  supercoin_applicable boolean NOT NULL DEFAULT false,
  offer_signals jsonb NOT NULL DEFAULT '[]'::jsonb,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  last_scanned_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX flipkart_catalog_supercoin_idx
  ON flipkart_catalog_products(supercoin_applicable, supercoin_percentage DESC)
  WHERE supercoin_applicable;
CREATE INDEX flipkart_catalog_brand_idx ON flipkart_catalog_products(brand);
CREATE INDEX flipkart_catalog_price_idx ON flipkart_catalog_products(price);
CREATE INDEX flipkart_catalog_availability_idx ON flipkart_catalog_products(availability);
CREATE INDEX flipkart_catalog_last_scanned_idx ON flipkart_catalog_products(last_scanned_at DESC);
CREATE INDEX flipkart_catalog_offer_signals_gin_idx ON flipkart_catalog_products USING gin(offer_signals);
CREATE INDEX flipkart_catalog_attributes_gin_idx ON flipkart_catalog_products USING gin(attributes);

CREATE TRIGGER flipkart_catalog_products_updated_at BEFORE UPDATE ON flipkart_catalog_products
FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE flipkart_catalog_observations (
  id bigserial PRIMARY KEY,
  product_id text NOT NULL REFERENCES flipkart_catalog_products(product_id) ON DELETE CASCADE,
  observed_at timestamptz NOT NULL DEFAULT now(),
  price numeric,
  mrp numeric,
  availability text,
  seller text,
  rating numeric,
  review_count integer,
  supercoin_amount integer,
  supercoin_percentage numeric,
  supercoin_applicable boolean NOT NULL DEFAULT false,
  offer_signals jsonb NOT NULL DEFAULT '[]'::jsonb
);

CREATE INDEX flipkart_catalog_observations_product_time_idx
  ON flipkart_catalog_observations(product_id, observed_at DESC);
CREATE INDEX flipkart_catalog_observations_supercoin_idx
  ON flipkart_catalog_observations(supercoin_applicable, observed_at DESC)
  WHERE supercoin_applicable;

CREATE TABLE flipkart_catalog_scan_runs (
  id bigserial PRIMARY KEY,
  query text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  status text NOT NULL CHECK (status IN ('running', 'success', 'failed')),
  pages_scanned integer NOT NULL DEFAULT 0,
  products_discovered integer NOT NULL DEFAULT 0,
  products_checked integer NOT NULL DEFAULT 0,
  products_failed integer NOT NULL DEFAULT 0,
  eligible_products integer NOT NULL DEFAULT 0,
  error_message text
);

CREATE INDEX flipkart_catalog_scan_runs_recent_idx
  ON flipkart_catalog_scan_runs(started_at DESC);
