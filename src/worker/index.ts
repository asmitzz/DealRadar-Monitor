import { getEnv } from '@/lib/env';
import { AgentReachError, AgentReachProvider } from '@/lib/agent-reach-provider';
import { claimDueSources, persistPollFailure, persistPollSuccess, startPollRun } from './repository';

const log = (event: string, fields: Record<string, unknown> = {}) => console.log(JSON.stringify({ level: 'info', event, at: new Date().toISOString(), ...fields }));
async function pollOne(source: Awaited<ReturnType<typeof claimDueSources>>[number], client: AgentReachProvider) {
  const started = Date.now(); const runId = await startPollRun(source.id);
  try {
    const page = await client.fetchPosts({ username: source.username, sinceId: source.lastSeenPostId ?? undefined });
    const all = page.posts; const requests = page.apiUsage.requests; const returnedPosts = page.apiUsage.returnedPosts;
    const inserted = await persistPollSuccess(source, runId, all, { requests, returned_posts: returnedPosts }, Date.now() - started); log('poll_succeeded', { sourceId: source.id, fetched: all.length, inserted });
  } catch (error) { const info: { message: string; status?: number; retryAfterSeconds?: number } = error instanceof AgentReachError ? error : { message: error instanceof Error ? error.message : 'Unknown polling error' }; await persistPollFailure(source, runId, info, Date.now() - started); log('poll_failed', { sourceId: source.id, status: info.status, error: info.message }); }
}
async function tick() { const env = getEnv(); const client = new AgentReachProvider(); const sources = await claimDueSources(env.POLL_BATCH_SIZE, env.POLL_LEASE_SECONDS); for (let index = 0; index < sources.length; index += env.WORKER_CONCURRENCY) await Promise.all(sources.slice(index, index + env.WORKER_CONCURRENCY).map(source => pollOne(source, client))); log('worker_tick', { claimed: sources.length }); }
async function main() { const env = getEnv(); log('worker_started', { concurrency: env.WORKER_CONCURRENCY }); while (true) { try { await tick(); } catch (error) { console.error(JSON.stringify({ level: 'error', event: 'worker_tick_failed', error: error instanceof Error ? error.message : String(error) })); } await new Promise(resolve => setTimeout(resolve, 10_000)); } }
void main();
