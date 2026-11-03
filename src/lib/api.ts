import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getEnv } from './env';

export const categorySchema = z.enum(['Fashion', 'Beauty', 'Skincare', 'Footwear', 'Accessories', 'Other', 'Mixed']);
export const sourceSchema = z.object({
  username: z.string().trim().regex(/^@?[A-Za-z0-9_]{1,15}$/),
  displayName: z.string().trim().min(1).max(160).optional(),
  category: categorySchema,
  pollIntervalSeconds: z.number().int().min(30).max(86_400).optional(),
  isActive: z.boolean().optional(),
});
export const reviewSchema = z.object({ status: z.enum(['new', 'shortlisted', 'rejected']), notes: z.string().max(5000).optional() });
export const draftSchema = z.object({
  provider: z.string().trim().min(1).max(50).default('manual'),
  originalUrl: z.string().url().max(2048),
  affiliateUrl: z.string().url().max(2048),
  productName: z.string().trim().min(1).max(180),
  templateKey: z.enum(['clean', 'urgent', 'expert']),
  draftText: z.string().trim().min(1).max(280),
});
export const importSchema = z.object({ url: z.string().url().max(2048), notes: z.string().max(5000).optional(), category: categorySchema.optional() });
export const aiRewriteSchema = z.object({
  originalText: z.string().trim().min(1).max(5000),
  productName: z.string().trim().min(1).max(180),
  category: categorySchema,
  affiliateUrl: z.string().url().max(2048),
  audience: z.enum(['broad', 'women', 'men', 'partner-gift']),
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
