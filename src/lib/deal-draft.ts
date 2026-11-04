import type { TapworthyContentMode } from './tapworthy';

export type DealTemplate = 'clean' | 'urgent' | 'expert';

export function createDealDraft(template: DealTemplate, productName: string, affiliateUrls: string[], contentMode: TapworthyContentMode = 'quick-find'): string {
  const product = productName.trim() || 'This deal';
  const links = affiliateUrls.map((url, index) => affiliateUrls.length === 1 ? url : `${index + 1}. ${url}`).join('\n');
  const introductions: Record<TapworthyContentMode, string> = {
    'quick-find': `A useful find worth checking: ${product}`,
    'worth-your-tap': `Worth your tap? Consider whether ${product} fits what you need.`,
    'gift-idea': `A thoughtful gift idea to consider: ${product}`,
    'worth-it-skip-it': `Worth considering if it fits your needs; otherwise, skip it: ${product}`,
    story: `One of those finds that may solve a real shopping need: ${product}`,
    roundup: `A few options worth reviewing: ${product}`,
  };
  const callsToAction: Record<DealTemplate, string> = {
    clean: 'View product details:',
    urgent: 'Check the current details before deciding:',
    expert: 'Review the product and terms:',
  };
  return `${introductions[contentMode]}\n\n${callsToAction[template]}\n${links}\n\n#Affiliate`;
}
