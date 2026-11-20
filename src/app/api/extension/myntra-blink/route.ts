import { NextResponse } from 'next/server';
import { z } from 'zod';
import { errorResponse } from '@/lib/api';
import { convertWithExtraPe } from '@/lib/extrape-provider';
import {
  EXTENSION_CORS_HEADERS,
  requireExtensionAccess,
} from '@/lib/extension-api-auth';
import { directMyntraProductUrl } from '@/lib/blinkdeal-notification';

const bodySchema = z.object({
  productId: z.coerce.number().int().positive(),
});

function looksLikeExtraPeAffiliate(url: string, productUrl: string): boolean {
  if (url === productUrl) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.includes('extrape')
      || host.includes('bit.ly')
      || host.includes('fkrt.co')
      || host === 'myntr.in'
      || host.endsWith('.myntr.in');
  } catch {
    return false;
  }
}

/** ExtraPe convert only — no Telegram. Used by the Blinkdeal extension Buy now hop. */
export async function POST(request: Request) {
  try {
    requireExtensionAccess(request);
    const parsed = bodySchema.parse(await request.json());
    const productUrl = directMyntraProductUrl(parsed.productId);
    let buyUrl = productUrl;
    let affiliateProvider: 'extrape' | null = null;
    let affiliateError: string | null = null;
    try {
      const converted = await convertWithExtraPe(productUrl);
      buyUrl = converted;
      affiliateProvider = looksLikeExtraPeAffiliate(converted, productUrl) ? 'extrape' : null;
      if (!affiliateProvider) {
        affiliateError = 'converted_url_not_recognized_as_extrape';
      }
    } catch (error) {
      buyUrl = productUrl;
      affiliateError = error instanceof Error ? error.message : 'extrape_convert_failed';
    }
    return NextResponse.json({
      ok: true,
      buyUrl,
      productUrl,
      affiliateProvider,
      affiliateError,
    }, {
      headers: { 'Cache-Control': 'no-store', ...EXTENSION_CORS_HEADERS },
    });
  } catch (error) {
    if (error instanceof Response) return error;
    return errorResponse(error);
  }
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      ...EXTENSION_CORS_HEADERS,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Max-Age': '86400',
    },
  });
}
