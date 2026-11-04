import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentReachError, AgentReachProvider } from '../src/lib/agent-reach-provider';

test('requests only the latest account post and maps structured JSON', async () => {
  let received: string[] = [];
  const provider = new AgentReachProvider(async (_command, args) => {
    received = args;
    return { stdout: JSON.stringify({ tweets: [{ id: '200', text: 'Deal https://shop.example/item', created_at: '2026-11-03T10:00:00Z', likes: 4, retweets: 2 }] }), stderr: '' };
  }, { command: 'agent-reach', timeoutMs: 500, maxPosts: 1 });
  const result = await provider.fetchPosts({ username: '@DealsIn', sinceId: '199' });
  assert.deepEqual(received, ['twitter', 'tweets', 'DealsIn', '--limit', '1']);
  assert.equal(result.posts.length, 1);
  assert.equal(result.posts[0].id, '200');
  assert.deepEqual(result.posts[0].urls, ['https://shop.example/item']);
});

test('maps Agent Reach items and derives the post ID from its URL', async () => {
  const provider = new AgentReachProvider(async () => ({ stdout: JSON.stringify({ ok: true, items: [{ url: 'https://x.com/DealsIn/status/201', author: 'DealsIn', published_at: '2026-11-03T11:00:00Z', text: 'Latest deal' }] }), stderr: '' }), { maxPosts: 1 });
  const result = await provider.fetchPosts({ username: 'DealsIn' });
  assert.equal(result.posts[0].id, '201');
  assert.equal(result.posts[0].createdAt, '2026-11-03T11:00:00Z');
});

test('returns the latest post again and lets the database deduplicate it', async () => {
  const provider = new AgentReachProvider(async () => ({ stdout: JSON.stringify([{ id: '200', text: 'Already collected' }]), stderr: '' }), { maxPosts: 1 });
  const result = await provider.fetchPosts({ username: 'DealsIn', sinceId: '200' });
  assert.equal(result.posts.length, 1);
  assert.equal(result.posts[0].id, '200');
});

test('rejects non-JSON command output', async () => {
  const provider = new AgentReachProvider(async () => ({ stdout: 'login required', stderr: '' }), { maxPosts: 1 });
  await assert.rejects(() => provider.fetchPosts({ username: 'DealsIn' }), AgentReachError);
});

test('preserves X rate-limit cooldown metadata for worker backoff', async () => {
  const provider = new AgentReachProvider(async () => ({ stdout: JSON.stringify({ ok: false, error: { code: 'RATE_LIMITED', message: 'Platform reported a rate limit', hint: 'Wait 3588 seconds before retrying this channel.' } }), stderr: '' }), { maxPosts: 1 });
  await assert.rejects(() => provider.fetchPosts({ username: 'DealsIn' }), (error: unknown) => error instanceof AgentReachError && error.status === 429 && error.retryAfterSeconds === 3588);
});
