import { randomUUID } from 'node:crypto';
import { query, transaction } from '@/lib/db';
import { upsertPost } from '@/lib/repositories';
import type { SocialPost } from '@/lib/social-provider';
import { resolveExtractedLinks } from '@/lib/link-utils';

export type ClaimedSource = { id: string; username: string; displayName: string; category: string; platformUserId: string | null; lastSeenPostId: string | null; pollIntervalSeconds: number; leaseId: string };
export async function claimDueSources(limit: number, leaseSeconds: number): Promise<ClaimedSource[]> {
  const leaseId = randomUUID();
  return transaction(async client => (await client.query<ClaimedSource>(`WITH due AS (
    SELECT id FROM monitored_sources WHERE is_active AND next_poll_at <= now() AND (poll_lease_expires_at IS NULL OR poll_lease_expires_at < now())
    ORDER BY next_poll_at FOR UPDATE SKIP LOCKED LIMIT $1
  ) UPDATE monitored_sources s SET poll_lease_id=$2::uuid, poll_lease_expires_at=now()+($3 * interval '1 second')
    FROM due WHERE s.id=due.id RETURNING s.id,s.username AS "username",s.display_name AS "displayName",s.category,s.platform_user_id AS "platformUserId",s.last_seen_post_id AS "lastSeenPostId",s.poll_interval_seconds AS "pollIntervalSeconds",$2::text AS "leaseId"`, [limit, leaseId, leaseSeconds])).rows);
}
export async function startPollRun(sourceId: string) { return (await query<{ id: string }>(`INSERT INTO poll_runs(source_id,status) VALUES($1,'running') RETURNING id`, [sourceId])).rows[0].id; }
function greatestId(posts: SocialPost[]): string | undefined { return posts.reduce<string | undefined>((max, post) => !max || BigInt(post.id) > BigInt(max) ? post.id : max, undefined); }
export async function persistPollSuccess(source: ClaimedSource, runId: string, posts: SocialPost[], usage: object, durationMs: number) {
  const postsWithLinks = await Promise.all(posts.map(async post => ({ post, links: await resolveExtractedLinks(post.urls) })));
  return transaction(async client => {
    let inserted = 0;
    for (const { post, links } of postsWithLinks) { const saved = await upsertPost({ xPostId: post.id, sourceId: source.id, text: post.text, authorUsername: source.username, createdAt: post.createdAt, category: source.category as never, postUrl: `https://x.com/${source.username}/status/${post.id}`, isReply: post.isReply, likes: post.likes, reposts: post.reposts, replies: post.replies, quotes: post.quotes, links }, client); if (saved.inserted) inserted++; }
    const newest = greatestId(posts);
    await client.query(`UPDATE monitored_sources SET last_seen_post_id=COALESCE($2,last_seen_post_id),last_successful_poll_at=now(),next_poll_at=now()+(poll_interval_seconds * interval '1 second'),consecutive_failures=0,last_error=NULL,poll_lease_id=NULL,poll_lease_expires_at=NULL WHERE id=$1 AND poll_lease_id=$3`, [source.id, newest ?? null, source.leaseId]);
    await client.query(`UPDATE poll_runs SET status='success',completed_at=now(),posts_fetched=$2,posts_inserted=$3,duration_ms=$4,api_usage_metadata=$5::jsonb WHERE id=$1`, [runId, posts.length, inserted, durationMs, JSON.stringify(usage)]);
    return inserted;
  });
}
export async function persistPollFailure(source: ClaimedSource, runId: string, error: { message: string; status?: number; retryAfterSeconds?: number }, durationMs: number) {
  const retrySeconds = error.retryAfterSeconds ?? Math.min(3600, source.pollIntervalSeconds * Math.max(2, 2 ** 1));
  await transaction(async client => {
    await client.query(`UPDATE monitored_sources SET consecutive_failures=consecutive_failures+1,last_error=$2,next_poll_at=now()+($3 * interval '1 second'),poll_lease_id=NULL,poll_lease_expires_at=NULL WHERE id=$1 AND poll_lease_id=$4`, [source.id, error.message.slice(0, 2000), retrySeconds, source.leaseId]);
    await client.query(`UPDATE poll_runs SET status=$2,completed_at=now(),http_status=$3,duration_ms=$4,error_message=$5 WHERE id=$1`, [runId, error.status === 429 ? 'rate_limited' : 'failed', error.status ?? null, durationMs, error.message.slice(0, 2000)]);
  });
}
