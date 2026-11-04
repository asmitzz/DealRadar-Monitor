UPDATE supercoin_deals
SET
  supercoin_discount = NULLIF(supercoin_discount, 0),
  coins_used = NULLIF(coins_used, 0),
  coins_needed = NULLIF(coins_needed, 0),
  updated_at = now()
WHERE supercoin_discount = 0 OR coins_used = 0 OR coins_needed = 0;
