import { initialPosts, initialSources } from '../src/lib/demo-data';
import { createSource, upsertPost } from '../src/lib/repositories';
import { db } from '../src/lib/db';

async function main() {
  const sourceIds = new Map<string, string>();
  for (const source of initialSources) {
    const existing = await db.query<{ id: string }>('SELECT id FROM monitored_sources WHERE username=$1', [source.handle]);
    // Illustrative accounts must never trigger paid X API requests.
    const row = existing.rows[0] ?? await createSource({ username: source.handle, displayName: source.name, category: source.category, isActive: false });
    sourceIds.set(source.id, row.id);
  }
  for (const post of initialPosts) await upsertPost({ xPostId: post.id, sourceId: sourceIds.get(post.sourceId), text: post.text, authorUsername: post.sourceHandle, createdAt: post.createdAt, category: post.category, postUrl: post.url, isDemo: true, likes: post.likes, reposts: post.reposts, replies: post.replies, links: post.productLinks.map(originalUrl => ({ originalUrl, normalizedUrl: originalUrl, domain: new URL(originalUrl).hostname, linkType: 'outbound' as const })) });
  console.log(`Seeded ${initialSources.length} demo sources and ${initialPosts.length} demo posts.`);
  await db.end();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
