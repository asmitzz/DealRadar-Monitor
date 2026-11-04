ALTER TABLE post_drafts
ADD COLUMN affiliate_links jsonb NOT NULL DEFAULT '[]'::jsonb;

UPDATE post_drafts
SET affiliate_links = jsonb_build_array(jsonb_build_object(
  'originalUrl', original_url,
  'affiliateUrl', affiliate_url,
  'provider', provider
))
WHERE affiliate_links = '[]'::jsonb;

ALTER TABLE post_drafts
ADD CONSTRAINT post_drafts_affiliate_links_array
CHECK (jsonb_typeof(affiliate_links) = 'array' AND jsonb_array_length(affiliate_links) BETWEEN 1 AND 4);
