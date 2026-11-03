CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE monitored_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  platform text NOT NULL DEFAULT 'x' CHECK (platform IN ('x', 'manual')),
  platform_user_id text,
  username text NOT NULL,
  display_name text NOT NULL,
  category text NOT NULL DEFAULT 'Other',
  is_active boolean NOT NULL DEFAULT true,
  poll_interval_seconds integer NOT NULL DEFAULT 300 CHECK (poll_interval_seconds >= 30),
  last_seen_post_id text,
  last_successful_poll_at timestamptz,
  next_poll_at timestamptz NOT NULL DEFAULT now(),
  consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  last_error text,
  poll_lease_id uuid,
  poll_lease_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (platform, username)
);
CREATE INDEX monitored_sources_due_idx ON monitored_sources (next_poll_at) WHERE is_active;
CREATE INDEX monitored_sources_lease_idx ON monitored_sources (poll_lease_expires_at) WHERE poll_lease_expires_at IS NOT NULL;

CREATE TABLE monitored_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  x_post_id text UNIQUE,
  source_id uuid REFERENCES monitored_sources(id) ON DELETE SET NULL,
  text text NOT NULL,
  author_username text NOT NULL,
  created_at timestamptz NOT NULL,
  collected_at timestamptz NOT NULL DEFAULT now(),
  likes_count integer NOT NULL DEFAULT 0,
  reposts_count integer NOT NULL DEFAULT 0,
  replies_count integer NOT NULL DEFAULT 0,
  quotes_count integer NOT NULL DEFAULT 0,
  category text NOT NULL DEFAULT 'Other',
  post_url text NOT NULL,
  is_reply boolean NOT NULL DEFAULT false,
  is_demo boolean NOT NULL DEFAULT false,
  created_at_db timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (post_url)
);
CREATE INDEX monitored_posts_source_idx ON monitored_posts (source_id);
CREATE INDEX monitored_posts_created_idx ON monitored_posts (created_at DESC);
CREATE INDEX monitored_posts_collected_idx ON monitored_posts (collected_at DESC);
CREATE INDEX monitored_posts_category_idx ON monitored_posts (category);

CREATE TABLE post_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id uuid NOT NULL REFERENCES monitored_posts(id) ON DELETE CASCADE,
  original_url text NOT NULL,
  normalized_url text NOT NULL,
  domain text NOT NULL,
  link_type text NOT NULL DEFAULT 'outbound',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (post_id, normalized_url)
);
CREATE INDEX post_links_domain_idx ON post_links (domain);

CREATE TABLE post_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id uuid NOT NULL UNIQUE REFERENCES monitored_posts(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'shortlisted', 'rejected')),
  notes text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX post_reviews_status_idx ON post_reviews (status);

CREATE TABLE poll_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid REFERENCES monitored_sources(id) ON DELETE SET NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  status text NOT NULL CHECK (status IN ('running', 'success', 'failed', 'rate_limited')),
  http_status integer,
  posts_fetched integer NOT NULL DEFAULT 0,
  posts_inserted integer NOT NULL DEFAULT 0,
  duration_ms integer,
  api_usage_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_message text
);
CREATE INDEX poll_runs_source_started_idx ON poll_runs (source_id, started_at DESC);
CREATE INDEX poll_runs_status_started_idx ON poll_runs (status, started_at DESC);

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END;
$$;
CREATE TRIGGER monitored_sources_updated_at BEFORE UPDATE ON monitored_sources FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER monitored_posts_updated_at BEFORE UPDATE ON monitored_posts FOR EACH ROW EXECUTE FUNCTION set_updated_at();
