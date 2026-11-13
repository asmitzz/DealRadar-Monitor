-- Persist last channel message id so reminders can deleteMessage before re-posting.
ALTER TABLE flipkart_manual_supercoin_watches
  ADD COLUMN IF NOT EXISTS last_telegram_message_id integer;

COMMENT ON COLUMN flipkart_manual_supercoin_watches.last_telegram_message_id IS
  'Telegram message_id of the last stock alert in TELEGRAM_CHAT_ID; used to delete before reminder/restock.';
