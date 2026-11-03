CREATE TABLE post_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id uuid NOT NULL UNIQUE REFERENCES monitored_posts(id) ON DELETE CASCADE,
  provider text NOT NULL DEFAULT 'manual',
  original_url text NOT NULL,
  affiliate_url text NOT NULL,
  product_name text NOT NULL,
  template_key text NOT NULL,
  draft_text text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER post_drafts_updated_at BEFORE UPDATE ON post_drafts
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
