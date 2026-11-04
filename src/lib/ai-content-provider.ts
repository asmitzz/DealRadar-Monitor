import { z } from 'zod';
import { getEnv } from './env';
import type { Category } from './types';
import { tapworthyModes, type TapworthyContentMode } from './tapworthy';

export type DealAudience = 'broad' | 'women' | 'men' | 'partner-gift';
export type RewriteInput = { originalText: string; productName: string; category: Category | 'Mixed'; affiliateUrls: string[]; audience: DealAudience; contentMode: TapworthyContentMode; verifiedFacts: string; dealPotential: { total: number; confidence: 'High'|'Medium'|'Low'; recommendation: 'Excellent'|'Good'|'Average'|'Reject'; reasons: string[]; missing: string[] }; postPotential: number };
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

export function isAffiliateCompliant(text: string, input: Pick<RewriteInput, 'originalText' | 'affiliateUrls'> & { verifiedFacts?: string }) {
  if (text.length > 280 || !text.endsWith('#Affiliate')) return false;
  if (!input.affiliateUrls.length || input.affiliateUrls.some(url => text.split(url).length - 1 !== 1)) return false;
  const copyWithoutUrl = input.affiliateUrls.reduce((copy, url) => copy.replace(url, ''), text);
  if (prohibitedPromotionPatterns.some(pattern => pattern.test(copyWithoutUrl))) return false;

  const sourceClaims = new Set(numericClaims(`${input.originalText}\n${input.verifiedFacts ?? ''}`).map(claim => claim.toLowerCase().replace(/\s|,/g, '')));
  return numericClaims(text).every(claim => sourceClaims.has(claim.toLowerCase().replace(/\s|,/g, '')));
}

export function parseRewriteOutput(content: string) {
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('Local AI did not return JSON.');
  try { return outputSchema.parse(JSON.parse(content.slice(start, end + 1))); }
  catch { throw new Error('Local AI returned incomplete JSON. Try again.'); }
}

function affiliateSuffix(urls: string[]) {
  const links = urls.map((url, index) => urls.length === 1 ? url : `${index + 1}. ${url}`).join('\n');
  return `\n\n${links}\n\n#Affiliate`;
}

export function composeAffiliatePost(body: string, urls: string[]) {
  const cleaned = urls.reduce((text, url) => text.replaceAll(url, ''), body)
    .replace(/#Affiliate/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return `${cleaned}${affiliateSuffix(urls)}`;
}

async function requestRewrite(system: string, prompt: string, attempt: number) {
  const env = getEnv();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.AI_TIMEOUT_MS);
  try {
    const response = await fetch(new URL('/api/chat', env.OLLAMA_BASE_URL), {
      method: 'POST', cache: 'no-store', signal: controller.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: env.OLLAMA_MODEL, stream: false, think: false, keep_alive: '30m', options: { temperature: attempt ? 0.2 : 0.6, top_p: 0.9, num_predict: 360 }, messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }] }),
    });
    if (!response.ok) throw new Error(`Local AI returned ${response.status}.`);
    const body = await response.json() as { message?: { content?: string } };
    if (!body.message?.content) throw new Error('Local AI returned an empty response.');
    return parseRewriteOutput(body.message.content);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error(`Local AI exceeded the ${env.AI_TIMEOUT_MS / 1000}-second timeout.`);
    if (error instanceof TypeError) throw new Error('Ollama is not running. Start Ollama and try again.');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function rewriteDealWithOllama(input: RewriteInput) {
  const env = getEnv();
  if (input.dealPotential.total < 55) throw new Error('Deal Potential is below 55. Verify more facts or reject this deal; promotional copy was not generated.');
  const suffix = affiliateSuffix(input.affiliateUrls);
  const maxBodyLength = 280 - suffix.length;
  if (maxBodyLength < 40) throw new Error('Local AI cannot fit these affiliate links into one X post. Shorten the links or use fewer products.');
  const audience = { broad: 'all shoppers without gender stereotypes', women: 'women shopping for themselves', men: 'men shopping for themselves', 'partner-gift': 'people choosing a thoughtful gift for their partner' }[input.audience];
  const system = `You are TapworthyIN's editorial copywriter for Indian shoppers. The brand promise is "We don't post every discount. We post deals worth buying." Write natural Indian English for a trusted Fashion, Beauty, Lifestyle and Gifting discovery brand. Appeal naturally to women shopping for themselves and to thoughtful gift buyers without stereotypes. Be friendly, trend-aware, slightly playful when appropriate, informative and non-pressuring. Produce exactly three genuinely distinct variants with different hooks; avoid robotic repetition.

Affiliate compliance is mandatory:
- Use only facts explicitly present in the supplied source. Never invent or alter a price, discount, cost saving, material, stock level, urgency, rating, review, trend, benefit, brand, or product fact.
- Never use the terms "loot" or "bug". Never offer cashback, rewards, incentives, guaranteed savings, or encourage bulk/self-purchases.
- Do not use Amazon's name, logo, branding, screenshots, reviews, or price-comparison/price-tracking claims. Do not imply an official relationship with any retailer.
- Never encourage self-purchases, bulk buying, resale, paid advertising, or sharing through undeclared traffic sources.
- Do not include URLs, link labels or an affiliate disclosure in your text. The server adds those deterministically after generation.
- Add 2-4 relevant hashtags. Do not use generic keyword stuffing. Treat trend/viral/seasonal claims as forbidden unless explicitly present in verified facts.
- Explain a source-supported reason to consider the product. Use an informative, non-pressuring call to action such as "View product details" without naming the retailer.
- Avoid gender stereotypes, manipulative language, fake scarcity, and unsupported urgency.

Each text value must contain only the post body and be at most ${maxBodyLength} characters. Keep it concise. Return only valid JSON with this exact shape and no markdown: {"variants":[{"angle":"Style","text":"..."},{"angle":"Gifting","text":"..."},{"angle":"Value","text":"..."}]}`;
  const prompt = `Content format: ${tapworthyModes[input.contentMode].label}\nFormat instruction: ${tapworthyModes[input.contentMode].instruction}\nAudience: ${audience}\nCategory: ${input.category}\nProduct name: ${input.productName}\nDeal Potential: ${input.dealPotential.total}/100 (${input.dealPotential.recommendation}, ${input.dealPotential.confidence} confidence)\nPost Potential: ${input.postPotential}/100\nVerified reasons: ${input.dealPotential.reasons.join('; ') || 'None'}\nMissing information (do not infer or mention as fact): ${input.dealPotential.missing.join('; ') || 'None'}\nVerified product facts:\n${input.verifiedFacts || 'No additional verified facts'}\nMaximum body length: ${maxBodyLength} characters\nNumber of product links the server will append: ${input.affiliateUrls.length}\nSource post:\n${input.originalText}`;
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const parsed = await requestRewrite(system, prompt, attempt);
      const variants = parsed.variants.map(item => ({ ...item, text: composeAffiliatePost(item.text, input.affiliateUrls) })).filter(item => isAffiliateCompliant(item.text, input));
      if (variants.length) return { variants, model: env.OLLAMA_MODEL };
      lastError = new Error('Local AI generated unsupported claims or prohibited wording.');
    } catch (error) {
      lastError = error;
      if (error instanceof Error && /Ollama is not running|exceeded|returned \d+/.test(error.message)) throw error;
    }
  }
  if (lastError instanceof Error && /fit these affiliate links/.test(lastError.message)) throw lastError;
  throw new Error('Local AI could not produce safe, complete copy after two attempts. Please use a template or edit manually.');
}
