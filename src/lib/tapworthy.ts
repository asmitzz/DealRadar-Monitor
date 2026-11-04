export type TapworthyContentMode = 'quick-find' | 'worth-your-tap' | 'gift-idea' | 'worth-it-skip-it' | 'story' | 'roundup';

export const tapworthyModes: Record<TapworthyContentMode, { label: string; instruction: string }> = {
  'quick-find': { label: 'Quick Find', instruction: 'Lead with the useful discovery and explain who may find it relevant.' },
  'worth-your-tap': { label: 'Worth Your Tap?', instruction: 'Give a balanced reason to consider it and one detail the reader should verify.' },
  'gift-idea': { label: 'Gift Idea', instruction: 'Frame it as a thoughtful gift without stereotypes, pressure, or invented occasions.' },
  'worth-it-skip-it': { label: 'Worth It / Skip It', instruction: 'State who may consider it and who may reasonably skip it, using only supplied facts.' },
  story: { label: 'Story Format', instruction: 'Open with a short relatable situation, then connect it naturally to the supplied product facts.' },
  roundup: { label: 'Roundup', instruction: 'Present the supplied links as concise numbered options without claiming one is best.' },
};

export type TapworthyScoreInput = {
  createdAt: string;
  likes: number;
  reposts: number;
  replies: number;
  text: string;
  productLinks: string[];
  category: string;
  isDemo: boolean;
};

export type TapworthyScore = { total: number; freshness: number; engagement: number; completeness: number; confidence: number };

export type PostEvidence = { visuallyAttractive: boolean; curiosity: boolean; relatablePrice: boolean; usefulOrGiftable: boolean; strongAudienceAngle: boolean; shareable: boolean };
export function calculatePostPotential(evidence: PostEvidence) {
  const factors = { visualAppeal: evidence.visuallyAttractive ? 20 : 0, curiosity: evidence.curiosity ? 15 : 0, relatablePrice: evidence.relatablePrice ? 20 : 0, usefulnessOrGifting: evidence.usefulOrGiftable ? 20 : 0, audienceAngle: evidence.strongAudienceAngle ? 15 : 0, shareability: evidence.shareable ? 10 : 0 };
  return { total: Object.values(factors).reduce((sum, value) => sum + value, 0), ...factors };
}

export function calculateTapworthyScore(post: TapworthyScoreInput, now = Date.now()): TapworthyScore {
  const ageHours = Math.max(0, (now - Date.parse(post.createdAt)) / 3_600_000);
  const freshness = ageHours <= 6 ? 25 : ageHours <= 24 ? 18 : ageHours <= 72 ? 10 : ageHours <= 168 ? 5 : 0;
  const engagementTotal = Math.max(0, post.likes) + Math.max(0, post.reposts) * 2 + Math.max(0, post.replies) * 2;
  const engagement = engagementTotal >= 500 ? 25 : engagementTotal >= 200 ? 20 : engagementTotal >= 75 ? 15 : engagementTotal >= 20 ? 10 : engagementTotal > 0 ? 5 : 0;
  const completeness = Math.min(25, (post.productLinks.length ? 15 : 0) + (post.text.trim().length >= 80 ? 5 : 0) + (post.category !== 'Other' ? 5 : 0));
  const confidence = (post.isDemo ? 0 : 15) + (post.text.trim().length >= 30 ? 5 : 0) + (post.productLinks.length <= 4 ? 5 : 0);
  return { total: freshness + engagement + completeness + confidence, freshness, engagement, completeness, confidence };
}

export const verificationLabels = {
  destinationChecked: 'Every destination opens the intended product or offer',
  priceAndAvailabilityChecked: 'Current price and availability were checked',
  termsChecked: 'Seller, eligibility, expiry and important terms were reviewed',
  claimsChecked: 'Every claim is supported by the source or destination page',
  disclosureChecked: 'The post visibly includes #Affiliate',
  trafficSourceApproved: 'Tapworthy is declared as an approved traffic source',
} as const;

export type VerificationKey = keyof typeof verificationLabels;
export type DraftVerification = Record<VerificationKey, boolean>;
export const emptyVerification = (): DraftVerification => Object.fromEntries(Object.keys(verificationLabels).map(key => [key, false])) as DraftVerification;
