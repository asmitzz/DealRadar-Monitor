import { db } from './db';

export type ExtensionWishlistWatch = {
  productId: string;
  listingId: string | null;
  productUrl: string;
  label: string;
  title: string | null;
  imageUrl: string | null;
};

/** Slim catalogue for the Flipkart assist extension — active watches with scan alerts on. */
export async function listExtensionWishlistWatches(): Promise<ExtensionWishlistWatch[]> {
  const result = await db.query<ExtensionWishlistWatch>(
    `SELECT product_id AS "productId",
            listing_id AS "listingId",
            product_url AS "productUrl",
            label,
            title,
            image_url AS "imageUrl"
     FROM flipkart_manual_supercoin_watches
     WHERE active = true
       AND COALESCE(scan_notify, true) = true
     ORDER BY eligible DESC,
              has_banner DESC,
              supercoin_percentage DESC NULLS LAST,
              updated_at DESC,
              product_id ASC`,
  );
  return result.rows;
}
