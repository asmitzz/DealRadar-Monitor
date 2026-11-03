export type DealTemplate = 'clean' | 'urgent' | 'expert';

export function createDealDraft(template: DealTemplate, productName: string, affiliateUrl: string): string {
  const product = productName.trim() || 'This deal';
  const templates: Record<DealTemplate, string> = {
    clean: `Deal find: ${product}\n\nShop here: ${affiliateUrl}\n\n#Affiliate`,
    urgent: `Worth checking before it is gone: ${product}\n\nDeal link: ${affiliateUrl}\n\n#Affiliate`,
    expert: `Fashion & beauty pick: ${product}\n\nSee the current offer: ${affiliateUrl}\n\n#Affiliate`,
  };
  return templates[template];
}
