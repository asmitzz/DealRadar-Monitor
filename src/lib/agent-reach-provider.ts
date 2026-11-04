import { spawn } from 'node:child_process';
import { z } from 'zod';
import { getEnv } from './env';
import type { FetchPostsResult, ResolvedUser, SocialPost, SocialSourceProvider } from './social-provider';

type CommandResult = { stdout: string; stderr: string };
type CommandRunner = (command: string, args: string[], timeoutMs: number) => Promise<CommandResult>;

const runCommand: CommandRunner = (command, args, timeoutMs) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { env: process.env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let settled = false;
  const finish = (error?: Error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (error) reject(error); else resolve({ stdout, stderr });
  };
  const timer = setTimeout(() => {
    child.kill('SIGTERM');
    finish(new AgentReachError('Agent Reach Twitter command timed out.'));
  }, timeoutMs);
  child.stdout.on('data', chunk => { stdout += String(chunk); if (stdout.length > 5_000_000) child.kill('SIGTERM'); });
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  child.on('error', error => finish(new AgentReachError(`Could not start Agent Reach Twitter command: ${error.message}`)));
  child.on('close', code => finish(code === 0 || stdout.trim().startsWith('{') ? undefined : new AgentReachError(stderr.trim() || `Agent Reach Twitter command exited with code ${code}.`)));
});

const rawPostSchema = z.object({
  id: z.union([z.string(), z.number()]).transform(String).optional(),
  text: z.string().default(''),
  created_at: z.string().optional(),
  createdAt: z.string().optional(),
  published_at: z.string().optional(),
  url: z.string().optional(),
  username: z.string().optional(),
  author: z.union([z.string(), z.object({ username: z.string().optional(), screen_name: z.string().optional() })]).optional(),
  like_count: z.number().optional(),
  likes: z.number().optional(),
  retweet_count: z.number().optional(),
  retweets: z.number().optional(),
  reply_count: z.number().optional(),
  replies: z.number().optional(),
  quote_count: z.number().optional(),
  quotes: z.number().optional(),
  is_reply: z.boolean().optional(),
  urls: z.array(z.union([z.string(), z.object({ expanded_url: z.string().optional(), url: z.string().optional() })])).optional(),
}).passthrough();

function postCandidates(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return [];
  const record = value as Record<string, unknown>;
  for (const key of ['posts', 'tweets', 'items', 'data', 'results']) {
    const candidate = record[key];
    if (Array.isArray(candidate)) return candidate;
    if (candidate && typeof candidate === 'object') {
      const nested = postCandidates(candidate);
      if (nested.length) return nested;
    }
  }
  return 'id' in record && 'text' in record ? [record] : [];
}

function linksFrom(post: z.infer<typeof rawPostSchema>): string[] {
  const explicit = (post.urls ?? []).flatMap(value => typeof value === 'string' ? [value] : [value.expanded_url ?? value.url].filter((url): url is string => Boolean(url)));
  const inline = post.text.match(/https?:\/\/[^\s)\]}>,]+/g) ?? [];
  return [...new Set([...explicit, ...inline])];
}

function postId(post: z.infer<typeof rawPostSchema>): string {
  const fromUrl = post.url?.match(/\/status\/(\d+)/)?.[1];
  const id = post.id ?? fromUrl;
  if (!id || !/^\d+$/.test(id)) throw new AgentReachError('Agent Reach returned a post without a numeric X post ID.');
  return id;
}

export class AgentReachError extends Error {
  constructor(message: string, readonly status?: number, readonly retryAfterSeconds?: number) { super(message); }
}

export class AgentReachProvider implements SocialSourceProvider {
  private readonly command: string;
  private readonly timeoutMs: number;
  private readonly maxPosts: number;
  constructor(private readonly runner: CommandRunner = runCommand, options: { command?: string; timeoutMs?: number; maxPosts?: number } = {}) {
    const env = getEnv();
    this.command = options.command ?? env.AGENT_REACH_COMMAND;
    this.timeoutMs = options.timeoutMs ?? env.SOCIAL_FETCH_TIMEOUT_MS;
    this.maxPosts = options.maxPosts ?? env.SOCIAL_MAX_POSTS_PER_POLL;
  }
  async resolveUser(username: string): Promise<ResolvedUser> {
    const clean = username.replace(/^@/, '');
    return { id: clean, username: clean, displayName: clean };
  }
  async fetchPosts(params: { username: string; sinceId?: string }): Promise<FetchPostsResult> {
    const username = params.username.replace(/^@/, '');
    const result = await this.runner(this.command, ['twitter', 'tweets', username, '--limit', String(this.maxPosts)], this.timeoutMs);
    let decoded: unknown;
    try { decoded = JSON.parse(result.stdout); }
    catch { throw new AgentReachError('Agent Reach Twitter command returned invalid JSON.'); }
    if (decoded && typeof decoded === 'object' && 'ok' in decoded && (decoded as { ok?: boolean }).ok === false) {
      const error = (decoded as { error?: { code?: string; message?: string; hint?: string; retry_after_seconds?: number } }).error;
      const hintedRetry = error?.hint?.match(/(?:wait|retry)[^\d]*(\d+)\s*seconds?/i)?.[1];
      const retryAfter = error?.retry_after_seconds ?? (hintedRetry ? Number(hintedRetry) : undefined);
      throw new AgentReachError([error?.code, error?.message, error?.hint].filter(Boolean).join(': ') || 'Agent Reach Twitter request failed.', error?.code === 'RATE_LIMITED' ? 429 : undefined, retryAfter);
    }
    const parsed = postCandidates(decoded).map(value => rawPostSchema.parse(value));
    const posts: SocialPost[] = parsed
      .slice(0, this.maxPosts)
      .map(post => ({
        id: postId(post),
        text: post.text,
        createdAt: post.created_at ?? post.createdAt ?? post.published_at ?? new Date().toISOString(),
        authorUsername: post.username ?? (typeof post.author === 'string' ? post.author.replace(/^@/, '') : post.author?.username ?? post.author?.screen_name) ?? username,
        likes: post.like_count ?? post.likes ?? 0,
        reposts: post.retweet_count ?? post.retweets ?? 0,
        replies: post.reply_count ?? post.replies ?? 0,
        quotes: post.quote_count ?? post.quotes ?? 0,
        isReply: post.is_reply ?? false,
        urls: linksFrom(post),
        media: [],
      }));
    return { posts, apiUsage: { requests: 1, returnedPosts: parsed.length } };
  }
}
