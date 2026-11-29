-- Cache Telegram sendPhoto file_id so stock alerts can skip URL re-fetch.
ALTER TABLE flipkart_manual_supercoin_watches
  ADD COLUMN IF NOT EXISTS telegram_photo_file_id text,
  ADD COLUMN IF NOT EXISTS telegram_photo_file_unique_id text,
  ADD COLUMN IF NOT EXISTS telegram_photo_source_url text,
  ADD COLUMN IF NOT EXISTS telegram_photo_cached_at timestamptz;

COMMENT ON COLUMN flipkart_manual_supercoin_watches.telegram_photo_file_id IS
  'Bot-specific Telegram file_id from sendPhoto (largest size). Reuse instead of image URL.';
COMMENT ON COLUMN flipkart_manual_supercoin_watches.telegram_photo_file_unique_id IS
  'Telegram file_unique_id for the cached photo (not sendable; dedupe/debug).';
COMMENT ON COLUMN flipkart_manual_supercoin_watches.telegram_photo_source_url IS
  'image_url used when file_id was cached; invalidate cache when image_url changes.';
COMMENT ON COLUMN flipkart_manual_supercoin_watches.telegram_photo_cached_at IS
  'When telegram_photo_file_id was last refreshed.';
