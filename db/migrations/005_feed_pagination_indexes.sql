CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX monitored_posts_feed_cursor_idx ON monitored_posts (created_at DESC, id DESC);
CREATE INDEX monitored_posts_source_feed_idx ON monitored_posts (source_id, created_at DESC, id DESC);
CREATE INDEX monitored_posts_category_feed_idx ON monitored_posts (category, created_at DESC, id DESC);
CREATE INDEX post_reviews_status_post_idx ON post_reviews (status, post_id);

CREATE INDEX monitored_posts_text_trgm_idx ON monitored_posts USING gin (text gin_trgm_ops);
CREATE INDEX monitored_posts_author_trgm_idx ON monitored_posts USING gin (author_username gin_trgm_ops);
CREATE INDEX post_links_domain_trgm_idx ON post_links USING gin (domain gin_trgm_ops);
CREATE INDEX post_links_url_trgm_idx ON post_links USING gin (normalized_url gin_trgm_ops);
