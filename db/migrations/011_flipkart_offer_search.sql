CREATE INDEX flipkart_catalog_offer_text_search_idx
  ON flipkart_catalog_products
  USING gin(to_tsvector('simple', offer_signals::text));
