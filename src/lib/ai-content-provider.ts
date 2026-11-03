import { z } from 'zod';
import { getEnv } from './env';
import type { Category } from './types';

export type DealAudience = 'broad' | 'women' | 'men' | 'partner-gift';
export type RewriteInput = { originalText: string; productName: string; category: Category | 'Mixed'; affiliateUrl: string; audience: DealAudience };
const outputSchema = z.object({ variants: z.array(z.object({ angle: z.string().trim().min(1).max(40), text: z.string().trim().min(1).max(280) })).min(1).max(3) });

const prohibitedPromotionPatterns = [
  /\b(?:cash\s?back|cashback)\b/i,
  /\b(?:loot|bug)\b/i,
  /\bamazon(?:\.in)?\b/i,
  /\b(?:guaranteed|assured)\s+savings?\b/i,
  /\b(?:buy\s+now|purchase)\s+(?:and|to)\s+(?:earn|get|receive)\b/i,
  /\b(?:price\s+compar(?:e|ison)|compare\s+prices?|price\s+track(?:er|ing))\b/i,
  /\b(?:resell|resale|bulk\s+buy|self[ -]purchase|self[ -]transaction)\b/i,
  /\b(?:paid\s+ad|sponsored\s+ad|adwords|adsense)\b/i,
];

function numericClaims(text: string) {
  return text.match(/(?:₹|rs\.?\s*)\s*[\d,]+(?:\.\d+)?|\b\d+(?:\.\d+)?\s*%/gi) ?? [];
}

export function isAffiliateCompliant(text: string, input: Pick<RewriteInput, 'originalText' | 'affiliateUrl'>) {
  if (text.length > 280 || !text.endsWith('#Affiliate')) return false;
  if (text.split(input.affiliateUrl).length - 1 !== 1) return false;
  const copyWithoutUrl = text.replace(input.affiliateUrl, '');
  if (prohibitedPromotionPatterns.some(pattern => pattern.test(copyWithoutUrl))) return false;

  const sourceClaims = new Set(numericClaims(input.originalText).map(claim => claim.toLowerCase().replace(/\s|,/g, '')));
  return numericClaims(text).every(claim => sourceClaims.has(claim.toLowerCase().replace(/\s|,/g, '')));
}

export function parseRewriteOutput(content: string) {
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('Local AI did not return JSON.');
  try { return outputSchema.parse(JSON.parse(content.slice(start, end + 1))); }
  catch { throw new Error('Local AI returned incomplete JSON. Try again.'); }
}

export async function rewriteDealWithOllama(input: RewriteInput) {
  const env = getEnv();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.AI_TIMEOUT_MS);
  const audience = { broad: 'all shoppers without gender stereotypes', women: 'women shopping for themselves', men: 'men shopping for themselves', 'partner-gift': 'people choosing a thoughtful gift for their partner' }[input.audience];
  const system = `You are DealRadar's fashion and beauty copy editor for Indian shoppers. Write warm, modern, trustworthy X posts. Produce exactly three compact angles: style, gifting, and value.

Affiliate compliance is mandatory:
- Use only facts explicitly present in the supplied source. Never invent or alter a price, discount, cost saving, material, stock level, urgency, rating, review, trend, benefit, brand, or product fact.
- Never use the terms "loot" or "bug". Never offer cashback, rewards, incentives, guaranteed savings, or encourage bulk/self-purchases.
- Do not use Amazon's name, logo, branding, screenshots, reviews, or price-comparison/price-tracking claims. Do not imply an official relationship with any retailer.
- Never encourage self-purchases, bulk buying, resale, paid advertising, or sharing through undeclared traffic sources.
- Be transparent: show the exact affiliate URL as plain visible text once; never hide or disguise it behind generic link text.
- Explain a source-supported reason to consider the product. Use an informative, non-pressuring call to action such as "View product details" without naming the retailer.
- Avoid gender stereotypes, manipulative language, fake scarcity, and unsupported urgency.

Each post must be at most 180 characters, contain the exact affiliate URL once, and end with #Affiliate. Keep wording concise. Return only valid JSON with this exact shape and no markdown: {"variants":[{"angle":"Style","text":"..."},{"angle":"Gifting","text":"..."},{"angle":"Value","text":"..."}]}`;
  const prompt = `Audience: ${audience}\nCategory: ${input.category}\nProduct name: ${input.productName}\nAffiliate URL (copy exactly): ${input.affiliateUrl}\nSource post:\n${input.originalText}`;
  try {
    const response = await fetch(new URL('/api/chat', env.OLLAMA_BASE_URL), {
      method: 'POST', cache: 'no-store', signal: controller.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: env.OLLAMA_MODEL, stream: false, think: false, keep_alive: '30m', options: { temperature: 0.7, top_p: 0.9, num_predict: 320 }, messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }] }),
    });
    if (!response.ok) throw new Error(`Local AI returned ${response.status}.`);
    const body = await response.json() as { message?: { content?: string } };
    if (!body.message?.content) throw new Error('Local AI returned an empty response.');
    const parsed = parseRewriteOutput(body.message.content);
    const variants = parsed.variants.filter(item => isAffiliateCompliant(item.text, input));
    if (!variants.length) throw new Error('Local AI did not produce an affiliate-compliant post. Try again or edit the post manually.');
    return { variants, model: env.OLLAMA_MODEL };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error(`Local AI exceeded the ${env.AI_TIMEOUT_MS / 1000}-second timeout.`);
    if (error instanceof TypeError) throw new Error('Ollama is not running. Start Ollama and try again.');
    throw error;
  } finally { clearTimeout(timer); }
}
