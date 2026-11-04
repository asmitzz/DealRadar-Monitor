import { db } from '../src/lib/db';
import { normalizeUrl, resolveShortLink } from '../src/lib/link-utils';

async function main() {
  const links = (await db.query<{ id: string; originalUrl: string }>(`SELECT id, original_url AS "originalUrl" FROM post_links WHERE domain IN ('t.co','www.t.co')`)).rows;
  let resolvedCount = 0;
  for (const link of links) {
    const destination = await resolveShortLink(link.originalUrl);
    const normalized = normalizeUrl(destination);
    if (!normalized || new URL(normalized).hostname.toLowerCase() === 't.co') continue;
    await db.query(`DELETE FROM post_links WHERE post_id=(SELECT post_id FROM post_links WHERE id=$1) AND normalized_url=$2 AND id<>$1`, [link.id, normalized]);
    await db.query(`UPDATE post_links SET normalized_url=$2, domain=$3 WHERE id=$1`, [link.id, normalized, new URL(normalized).hostname.toLowerCase()]);
    resolvedCount++;
  }
  console.log(`Resolved ${resolvedCount} of ${links.length} stored t.co links.`);
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => db.end());
