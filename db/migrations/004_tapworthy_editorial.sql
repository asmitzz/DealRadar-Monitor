ALTER TABLE post_drafts
ADD COLUMN content_mode text NOT NULL DEFAULT 'quick-find',
ADD COLUMN verification jsonb NOT NULL DEFAULT '{}'::jsonb,
ADD COLUMN tapworthy_score integer;

ALTER TABLE post_drafts
ADD CONSTRAINT post_drafts_content_mode
CHECK (content_mode IN ('quick-find','worth-your-tap','gift-idea','worth-it-skip-it','story','roundup')),
ADD CONSTRAINT post_drafts_tapworthy_score
CHECK (tapworthy_score IS NULL OR tapworthy_score BETWEEN 0 AND 100);
