import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getEnv } from './env';
import { verificationLabels } from './tapworthy';

export const categorySchema = z.enum(['Fashion', 'Beauty', 'Skincare', 'Footwear', 'Accessories', 'Other', 'Mixed']);
export const sourceSchema = z.object({
  username: z.string().trim().regex(/^@?[A-Za-z0-9_]{1,15}$/),
  displayName: z.string().trim().min(1).max(160).optional(),
  category: categorySchema,
  pollIntervalSeconds: z.number().int().min(30).max(86_400).optional(),
  isActive: z.boolean().optional(),
});
export const reviewSchema = z.object({ status: z.enum(['new', 'shortlisted', 'rejected']), notes: z.string().max(5000).optional() });
const affiliateLinkSchema = z.object({
  provider: z.string().trim().min(1).max(50).default('manual'),
  originalUrl: z.string().url().max(2048),
  affiliateUrl: z.string().url().max(2048),
});
export const draftSchema = z.object({
  links: z.array(affiliateLinkSchema).min(1).max(4),
  productName: z.string().trim().min(1).max(180),
  templateKey: z.enum(['clean', 'urgent', 'expert']),
  contentMode: z.enum(['quick-find', 'worth-your-tap', 'gift-idea', 'worth-it-skip-it', 'story', 'roundup']),
  verification: z.object(Object.fromEntries(Object.keys(verificationLabels).map(key => [key, z.literal(true)])) as Record<keyof typeof verificationLabels, z.ZodLiteral<true>>),
  tapworthyScore: z.number().int().min(0).max(100),
  draftText: z.string().trim().min(1).max(280),
});
export const importSchema = z.object({ url: z.string().url().max(2048), notes: z.string().max(5000).optional(), category: categorySchema.optional() });
export const aiRewriteSchema = z.object({
  originalText: z.string().trim().min(1).max(5000),
  productName: z.string().trim().min(1).max(180),
  category: categorySchema,
  affiliateUrls: z.array(z.string().url().max(2048)).min(1).max(4),
  audience: z.enum(['broad', 'women', 'men', 'partner-gift']),
  contentMode: z.enum(['quick-find', 'worth-your-tap', 'gift-idea', 'worth-it-skip-it', 'story', 'roundup']),
  verifiedFacts: z.string().trim().max(3000),
  dealPotential: z.object({ total: z.number().int().min(0).max(100), confidence: z.enum(['High', 'Medium', 'Low']), recommendation: z.enum(['Excellent', 'Good', 'Average', 'Reject']), reasons: z.array(z.string()), missing: z.array(z.string()) }),
  postPotential: z.number().int().min(0).max(100),
});
export function errorResponse(error: unknown) {
  if (error instanceof z.ZodError) return NextResponse.json({ error: 'Invalid request', details: error.flatten() }, { status: 400 });
  if (error instanceof Error && error.message.includes('DATABASE_URL')) return NextResponse.json({ error: error.message }, { status: 503 });
  console.error(error);
  return NextResponse.json({ error: 'Request failed' }, { status: 500 });
}
export function requireWriteAccess(request: Request) {
  if (process.env.NODE_ENV !== 'production') return;
  const token = getEnv().APP_ADMIN_TOKEN;
  if (!token || request.headers.get('x-dealradar-admin-token') !== token) throw new Response('Write access is not configured.', { status: 403 });
}
