CREATE TABLE blinkdeal_monitor_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  status text NOT NULL DEFAULT 'inactive' CHECK (status IN ('inactive','active','error')),
  coupon_codes text[] NOT NULL DEFAULT '{}',
  state_signature text,
  last_checked_at timestamptz,
  last_successful_check_at timestamptz,
  last_activation_at timestamptz,
  last_change_at timestamptz,
  worker_heartbeat_at timestamptz,
  consecutive_failures integer NOT NULL DEFAULT 0,
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO blinkdeal_monitor_state(singleton) VALUES(true) ON CONFLICT DO NOTHING;

CREATE TABLE blinkdeal_checks (
  id bigserial PRIMARY KEY,
  checked_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL CHECK (status IN ('inactive','active','error')),
  http_status integer,
  duration_ms integer NOT NULL,
  coupon_codes text[] NOT NULL DEFAULT '{}',
  eligible_product_count integer NOT NULL DEFAULT 0,
  error_message text
);
CREATE INDEX blinkdeal_checks_recent_idx ON blinkdeal_checks(checked_at DESC);

CREATE TABLE blinkdeal_events (
  id bigserial PRIMARY KEY,
  event_type text NOT NULL CHECK (event_type IN ('activated','changed','expired')),
  detected_at timestamptz NOT NULL DEFAULT now(),
  coupon_codes text[] NOT NULL DEFAULT '{}',
  previous_coupon_codes text[] NOT NULL DEFAULT '{}',
  state_signature text,
  detection_latency_ms integer,
  message text NOT NULL,
  acknowledged_at timestamptz
);
CREATE INDEX blinkdeal_events_recent_idx ON blinkdeal_events(detected_at DESC);

CREATE TABLE blinkdeal_products (
  product_id bigint PRIMARY KEY,
  product_name text NOT NULL,
  brand text,
  product_url text NOT NULL,
  image_url text,
  weight_grams numeric,
  purity_fineness numeric,
  purity_label text,
  selling_price numeric NOT NULL,
  coupon_price numeric NOT NULL,
  coupon_code text NOT NULL,
  coupon_discount numeric,
  coupon_percent numeric,
  available boolean,
  inventory_count integer,
  effective_price_per_fine_gram numeric,
  observed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX blinkdeal_products_value_idx ON blinkdeal_products(effective_price_per_fine_gram) WHERE available;
