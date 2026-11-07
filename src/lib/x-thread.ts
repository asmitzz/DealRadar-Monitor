import { z } from 'zod';
import { getEnv } from './env';
import { composeHookPost, fallbackHookBody, hookUsesOnlyKnownNumbers, verifiedFacts, xWeightedLength, X_LIMIT, type XThreadInput } from './x-thread-copy';

const bannedHookPattern = /\b(?:loot|bug|cash\s?back|hurry|last chance|selling out|limited stock|only \d+ left|rest of india|all of india|guaranteed|flipkart)\b/i;
const hookSchema = z.object({ hook: z.string().trim().min(1).max(500) });

function misstatesCoverage(body: string, input: XThreadInput) {
  const reachable = new Set(input.deliverable.map(row => row.place.trim()).filter(Boolean)).size || input.deliverable.length;
  if (input.checked === reachable) return false;
  const checked = String(input.checked);
  if (!new RegExp(`\\b${checked}\\b`).test(body)) return false;
  return !new RegExp(`checked[^.]{0,40}\\b${checked}\\b|\\b${checked}\\b[^.]{0,40}checked`, 'i').test(body);
}

function acceptableHook(body: string, input: XThreadInput, facts: string) {
  if (!body || /https?:\/\//i.test(body) || bannedHookPattern.test(body) || misstatesCoverage(body, input)) return false;
  return hookUsesOnlyKnownNumbers(body, facts);
}

function parseHook(content: string) {
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('Local AI did not return JSON.');
  return hookSchema.parse(JSON.parse(content.slice(start, end + 1))).hook;
}

async function requestHook(facts: string, budget: number, attempt: number) {
  const env = getEnv();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.AI_TIMEOUT_MS);
  const system = `You write the first post of a 2-post X thread for Indian shoppers. The next post lists the pincodes, so this post must make someone open that reply. Return only JSON: {"hook":"..."}

The hook should stop a scroll and stay true:
- First sentence: the price, then how many cities can receive it. That city count is "Cities that can receive it", never "Major-city pincodes checked".
- If you mention how many pincodes were checked, the word "checked" must sit next to that number.
- Second sentence: name the fastest city and its delivery window, then point to the pincodes in the next post.
- Two short sentences. No hashtags, no URL, no emoji, no retailer name.
- Use only numbers and places from the facts. Never invent stock, a discount, or a claim that other cities are sold out.
- Never use loot, bug, cashback, hurry, last chance, selling out, limited stock, or guaranteed.`;
  try {
    const response = await fetch(new URL('/api/chat', env.OLLAMA_BASE_URL), {
      method: 'POST',
      cache: 'no-store',
      signal: controller.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: env.OLLAMA_MODEL,
        stream: false,
        think: false,
        keep_alive: '30m',
        options: { temperature: attempt ? 0.2 : 0.4, top_p: 0.9, num_predict: 180 },
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: `Maximum hook length before the link is added: ${budget} characters.\nFacts:\n${facts}` },
        ],
      }),
    });
    if (!response.ok) throw new Error(`Local AI returned ${response.status}.`);
    const body = await response.json() as { message?: { content?: string } };
    if (!body.message?.content) throw new Error('Local AI returned an empty response.');
    return parseHook(body.message.content);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error('Local AI timed out.');
    if (error instanceof TypeError) throw new Error('Ollama is not running.');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function generateXHook(input: XThreadInput) {
  const facts = verifiedFacts(input);
  const fallback = composeHookPost(fallbackHookBody(input), input.productUrl);
  const budget = Math.max(40, X_LIMIT - xWeightedLength(`\n\n${input.productUrl}\n\n#Affiliate`));
  let rejected = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const hook = await requestHook(facts, budget, attempt);
      if (acceptableHook(hook, input, facts)) return { hook: composeHookPost(hook, input.productUrl), source: 'ai' as const, note: null };
      rejected = true;
    } catch (error) {
      if (error instanceof Error && /Ollama is not running|timed out|Local AI returned/.test(error.message)) {
        return { hook: fallback, source: 'template' as const, note: `${error.message} Showing a hook built from the delivery check.` };
      }
      rejected = true;
    }
  }
  return { hook: fallback, source: 'template' as const, note: rejected ? 'The model added a claim that is not in the delivery check, so this hook uses the verified line.' : 'Showing a hook built from the delivery check.' };
}
