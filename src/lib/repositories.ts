import type { PoolClient, QueryResultRow } from 'pg';
import { query } from './db';
import { extractLinks, type ExtractedLink } from './link-utils';
import type { DraftVerification, TapworthyContentMode } from './tapworthy';

export type Category = 'Fashion' | 'Beauty' | 'Skincare' | 'Footwear' | 'Accessories' | 'Other' | 'Mixed';
export type ReviewStatus = 'new' | 'shortlisted' | 'rejected';
export type SourceInput = { username: string; displayName?: string; category: Category; pollIntervalSeconds?: number; isActive?: boolean };
export type SourceRow = {
  id: string; platform: 'x' | 'manual'; platformUserId: string | null; username: string; displayName: string; category: Category; isActive: boolean;
  pollIntervalSeconds: number; lastSeenPostId: string | null; lastSuccessfulPollAt: string | null; nextPollAt: string; consecutiveFailures: number; lastError: string | null;
  createdAt: string; updatedAt: string; postsToday: number;
};
export type PostRow = {
  id: string; xPostId: string | null; sourceId: string | null; sourceHandle: string; sourceName: string; text: string; createdAt: string; collectedAt: string;
  likes: number; reposts: number; replies: number; quotes: number; category: Category; url: string; isReply: boolean; isDemo: boolean; status: ReviewStatus; notes: string | null; productLinks: string[];
};
export type AffiliateLink = { provider: string; originalUrl: string; affiliateUrl: string };
export type PostDraftRow = { id: string; postId: string; provider: string; originalUrl: string; affiliateUrl: string; links: AffiliateLink[]; productName: string; templateKey: 'clean' | 'urgent' | 'expert'; contentMode: TapworthyContentMode; verification: DraftVerification; tapworthyScore: number; draftText: string; createdAt: string; updatedAt: string };
const sourceColumns = `id, platform, platform_user_id AS "platformUserId", username, display_name AS "displayName", category, is_active AS "isActive", poll_interval_seconds AS "pollIntervalSeconds", last_seen_post_id AS "lastSeenPostId", last_successful_poll_at AS "lastSuccessfulPollAt", next_poll_at AS "nextPollAt", consecutive_failures AS "consecutiveFailures", last_error AS "lastError", created_at AS "createdAt", updated_at AS "updatedAt", (SELECT count(*)::int FROM monitored_posts mp WHERE mp.source_id=monitored_sources.id AND mp.collected_at >= date_trunc('day',now())) AS "postsToday"`;

export async function listSources(): Promise<SourceRow[]> {
  return (await query<SourceRow>(`SELECT ${sourceColumns} FROM monitored_sources ORDER BY is_active DESC, username`)).rows;
}
export async function createSource(input: SourceInput): Promise<SourceRow> {
  const username = input.username.replace(/^@/, '').trim();
  const result = await query<SourceRow>(`INSERT INTO monitored_sources (username, display_name, category, poll_interval_seconds, is_active)
    VALUES ($1,$2,$3,$4,$5) RETURNING ${sourceColumns}`,
    [username, input.displayName?.trim() || username, input.category, input.pollIntervalSeconds ?? 300, input.isActive ?? true]);
  return result.rows[0];
}
export async function updateSource(id: string, input: Partial<SourceInput>): Promise<SourceRow | null> {
  const result = await query<SourceRow>(`UPDATE monitored_sources SET
    display_name = COALESCE($2, display_name), category = COALESCE($3, category),
    poll_interval_seconds = COALESCE($4, poll_interval_seconds), is_active = COALESCE($5, is_active),
    next_poll_at = CASE WHEN $5 = true AND is_active = false THEN now() ELSE next_poll_at END
    WHERE id=$1 RETURNING ${sourceColumns}`,
    [id, input.displayName?.trim() || null, input.category ?? null, input.pollIntervalSeconds ?? null, input.isActive ?? null]);
  return result.rows[0] ?? null;
}

type PostInsert = { xPostId?: string | null; sourceId?: string | null; text: string; authorUsername: string; createdAt: string; category?: Category; postUrl: string; isReply?: boolean; isDemo?: boolean; likes?: number; reposts?: number; replies?: number; quotes?: number; links?: ExtractedLink[] };
export async function upsertPost(post: PostInsert, client?: PoolClient): Promise<{ id: string; inserted: boolean }> {
  const execute = <T extends QueryResultRow>(text: string, values: unknown[] = []) => client ? client.query<T>(text, values) : query<T>(text, values);
  const result = await execute<{ id: string; inserted: boolean }>(`INSERT INTO monitored_posts
    (x_post_id,source_id,text,author_username,created_at,likes_count,reposts_count,replies_count,quotes_count,category,post_url,is_reply,is_demo)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
    ON CONFLICT (x_post_id) DO UPDATE SET text=EXCLUDED.text, likes_count=EXCLUDED.likes_count, reposts_count=EXCLUDED.reposts_count, replies_count=EXCLUDED.replies_count, quotes_count=EXCLUDED.quotes_count, collected_at=now(), updated_at=now()
    RETURNING id, (xmax = 0) AS inserted`, [post.xPostId ?? null, post.sourceId ?? null, post.text, post.authorUsername, post.createdAt, post.likes ?? 0, post.reposts ?? 0, post.replies ?? 0, post.quotes ?? 0, post.category ?? 'Other', post.postUrl, post.isReply ?? false, post.isDemo ?? false]);
  const saved = result.rows[0];
  for (const link of post.links ?? extractLinks(post.text)) await execute(`INSERT INTO post_links(post_id,original_url,normalized_url,domain,link_type) VALUES($1,$2,$3,$4,$5) ON CONFLICT (post_id,normalized_url) DO NOTHING`, [saved.id, link.originalUrl, link.normalizedUrl, link.domain, link.linkType]);
  return saved;
}
export async function importPost(input: { url: string; notes?: string; category?: Category }): Promise<{ id: string; inserted: boolean }> {
  const parsed = new URL(input.url);
  if (!/(^|\.)x\.com$|(^|\.)twitter\.com$/i.test(parsed.hostname)) throw new Error('A valid X post URL is required.');
  const parts = parsed.pathname.split('/').filter(Boolean); const authorUsername = parts[0] || 'manual'; const xPostId = parts.find((part, index) => parts[index - 1] === 'status') ?? null;
  return upsertPost({ xPostId, text: input.notes?.trim() || 'Manually imported X post. Review the original source for details.', authorUsername, createdAt: new Date().toISOString(), category: input.category ?? 'Other', postUrl: parsed.toString() });
}
export async function listPosts(filters: { category?: string; status?: string; sourceId?: string; query?: string; limit?: number; cursorCreatedAt?: string; cursorId?: string }): Promise<{ posts: PostRow[]; total: number | null; allTotal: number; approvedTotal: number; hasMore: boolean; nextCursor: { createdAt: string; id: string } | null }> {
  const values: unknown[] = []; const where: string[] = [];
  const add = (sql: string, value: unknown) => { values.push(value); where.push(sql.replace('?', `$${values.length}`)); };
  if (filters.category && filters.category !== 'All') add('p.category = ?', filters.category);
  if (filters.status && filters.status !== 'All') add('COALESCE(r.status, \'new\') = ?', filters.status);
  if (filters.sourceId && filters.sourceId !== 'All') add('p.source_id = ?', filters.sourceId);
  if (filters.query?.trim()) { values.push(`%${filters.query.trim()}%`); where.push(`(p.text ILIKE $${values.length} OR p.author_username ILIKE $${values.length} OR EXISTS (SELECT 1 FROM post_links pl WHERE pl.post_id=p.id AND (pl.domain ILIKE $${values.length} OR pl.normalized_url ILIKE $${values.length})))`); }
  const countConditions = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = filters.cursorCreatedAt && filters.cursorId ? null : Number((await query<{ count: string }>(`SELECT count(*) FROM monitored_posts p LEFT JOIN post_reviews r ON r.post_id=p.id ${countConditions}`, values)).rows[0].count);
  const globalCounts = (await query<{ allTotal: string; approvedTotal: string }>(`SELECT count(*) AS "allTotal", count(*) FILTER (WHERE r.status='shortlisted') AS "approvedTotal" FROM monitored_posts p LEFT JOIN post_reviews r ON r.post_id=p.id`)).rows[0];
  if (filters.cursorCreatedAt && filters.cursorId) {
    values.push(filters.cursorCreatedAt, filters.cursorId);
    where.push(`(p.created_at,p.id) < ($${values.length - 1}::timestamptz,$${values.length}::uuid)`);
  }
  const conditions = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const select = `SELECT p.id, p.x_post_id AS "xPostId", p.source_id AS "sourceId", COALESCE(s.username,p.author_username) AS "sourceHandle", COALESCE(s.display_name,p.author_username) AS "sourceName", p.text, p.created_at AS "createdAt", p.collected_at AS "collectedAt", p.likes_count AS likes, p.reposts_count AS reposts, p.replies_count AS replies, p.quotes_count AS quotes, p.category, p.post_url AS url, p.is_reply AS "isReply", p.is_demo AS "isDemo", COALESCE(r.status,'new') AS status, r.notes, COALESCE(array_agg(pl.normalized_url) FILTER (WHERE pl.id IS NOT NULL), '{}') AS "productLinks" FROM monitored_posts p LEFT JOIN monitored_sources s ON s.id=p.source_id LEFT JOIN post_reviews r ON r.post_id=p.id LEFT JOIN post_links pl ON pl.post_id=p.id ${conditions} GROUP BY p.id,s.username,s.display_name,r.status,r.notes`;
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 50); values.push(limit + 1);
  const result = await query<PostRow>(`${select} ORDER BY p.created_at DESC,p.id DESC LIMIT $${values.length}`, values);
  const hasMore = result.rows.length > limit;
  const posts = result.rows.slice(0, limit);
  const last = posts.at(-1);
  return { posts, total, allTotal: Number(globalCounts.allTotal), approvedTotal: Number(globalCounts.approvedTotal), hasMore, nextCursor: hasMore && last ? { createdAt: last.createdAt, id: last.id } : null };
}
export async function setReview(postId: string, status: ReviewStatus, notes?: string): Promise<PostRow | null> {
  await query(`INSERT INTO post_reviews(post_id,status,notes) VALUES($1,$2,$3) ON CONFLICT(post_id) DO UPDATE SET status=EXCLUDED.status, notes=COALESCE(EXCLUDED.notes,post_reviews.notes), updated_at=now()`, [postId, status, notes ?? null]);
  const result = await query<PostRow>(`SELECT p.id, p.x_post_id AS "xPostId", p.source_id AS "sourceId", COALESCE(s.username,p.author_username) AS "sourceHandle", COALESCE(s.display_name,p.author_username) AS "sourceName", p.text, p.created_at AS "createdAt", p.collected_at AS "collectedAt", p.likes_count AS likes, p.reposts_count AS reposts, p.replies_count AS replies, p.quotes_count AS quotes, p.category, p.post_url AS url, p.is_reply AS "isReply", p.is_demo AS "isDemo", COALESCE(r.status,'new') AS status, r.notes, COALESCE(array_agg(pl.normalized_url) FILTER (WHERE pl.id IS NOT NULL), '{}') AS "productLinks" FROM monitored_posts p LEFT JOIN monitored_sources s ON s.id=p.source_id LEFT JOIN post_reviews r ON r.post_id=p.id LEFT JOIN post_links pl ON pl.post_id=p.id WHERE p.id=$1 GROUP BY p.id,s.username,s.display_name,r.status,r.notes`, [postId]);
  return result.rows[0] ?? null;
}
export async function savePostDraft(postId: string, input: Omit<PostDraftRow, 'id' | 'postId' | 'createdAt' | 'updatedAt'>): Promise<PostDraftRow | null> {
  const primary = input.links[0];
  const result = await query<PostDraftRow>(`INSERT INTO post_drafts(post_id,provider,original_url,affiliate_url,affiliate_links,product_name,template_key,content_mode,verification,tapworthy_score,draft_text)
    SELECT id,$2,$3,$4,$5::jsonb,$6,$7,$8,$9::jsonb,$10,$11 FROM monitored_posts WHERE id=$1
    ON CONFLICT(post_id) DO UPDATE SET provider=EXCLUDED.provider, original_url=EXCLUDED.original_url, affiliate_url=EXCLUDED.affiliate_url, affiliate_links=EXCLUDED.affiliate_links, product_name=EXCLUDED.product_name, template_key=EXCLUDED.template_key, content_mode=EXCLUDED.content_mode, verification=EXCLUDED.verification, tapworthy_score=EXCLUDED.tapworthy_score, draft_text=EXCLUDED.draft_text
    RETURNING id, post_id AS "postId", provider, original_url AS "originalUrl", affiliate_url AS "affiliateUrl", affiliate_links AS links, product_name AS "productName", template_key AS "templateKey", content_mode AS "contentMode", verification, tapworthy_score AS "tapworthyScore", draft_text AS "draftText", created_at AS "createdAt", updated_at AS "updatedAt"`,
    [postId, primary.provider, primary.originalUrl, primary.affiliateUrl, JSON.stringify(input.links), input.productName, input.templateKey, input.contentMode, JSON.stringify(input.verification), input.tapworthyScore, input.draftText]);
  return result.rows[0] ?? null;
}
export async function monitoringStats() {
  const result = await query<{ total: string; active: string; successful: string; errors: string; postsToday: string; fetchedToday: string; insertedToday: string; failedToday: string; averageLatency: string | null; reads: string }>(`SELECT
  (SELECT count(*) FROM monitored_sources) AS total, (SELECT count(*) FROM monitored_sources WHERE is_active) AS active,
  (SELECT count(*) FROM monitored_sources WHERE last_successful_poll_at > now() - interval '24 hours') AS successful,
  (SELECT count(*) FROM monitored_sources WHERE consecutive_failures > 0) AS errors,
  (SELECT count(*) FROM monitored_posts WHERE collected_at >= date_trunc('day',now())) AS "postsToday",
  (SELECT COALESCE(sum(posts_fetched),0) FROM poll_runs WHERE started_at >= date_trunc('day',now())) AS "fetchedToday",
  (SELECT COALESCE(sum(posts_inserted),0) FROM poll_runs WHERE started_at >= date_trunc('day',now())) AS "insertedToday",
  (SELECT count(*) FROM poll_runs WHERE status IN ('failed','rate_limited') AND started_at >= date_trunc('day',now())) AS "failedToday",
  (SELECT avg(duration_ms) FROM poll_runs WHERE status='success' AND started_at >= date_trunc('day',now())) AS "averageLatency",
  (SELECT COALESCE(sum((api_usage_metadata->>'returned_posts')::int),0) FROM poll_runs WHERE started_at >= date_trunc('day',now())) AS reads`);
  return result.rows[0];
}
