import { NextResponse } from 'next/server';
import { z } from 'zod';
import { errorResponse } from '@/lib/api';
import {
  blinkDealCodesOnlySnapshot,
  isBlinkDealCode,
} from '@/lib/blinkdeal';
import {
  EXTENSION_CORS_HEADERS,
  requireExtensionAccess,
} from '@/lib/extension-api-auth';
import {
  getBlinkDealAppStatus,
  nextBlinkDealAppStatus,
  parseBlinkDealStoredProduct,
  setBlinkDealAppStatus,
} from '@/lib/blinkdeal-status';
import { blinkDealStatusEqual } from '@/lib/blinkdeal-status-events';

const reportSchema = z.object({
  active: z.boolean(),
  coupon_codes: z.array(z.string()).default([]),
  signature: z.string().nullable().optional(),
  source: z.string().max(64).optional(),
  /** Optional event label from clients — "Blinkdeal Live" | "Blinkdeal End". */
  event: z.string().max(64).optional(),
  /** Latest top deals for Live Telegram (ignored for equality / duplicate notifies). */
  products: z.array(z.unknown()).max(50).optional(),
});

export async function GET(request: Request) {
  try {
    requireExtensionAccess(request);
    const state = await getBlinkDealAppStatus();
    const active = state.status === 'active';
    return NextResponse.json(
      {
        status: state.status,
        coupon_codes: active ? state.coupon_codes : [],
        last_active: state.last_active,
        last_ended_at: state.last_ended_at,
        signature: state.signature,
      },
      {
        headers: { 'Cache-Control': 'no-store', ...EXTENSION_CORS_HEADERS },
      },
    );
  } catch (error) {
    if (error instanceof Response) return error;
    return errorResponse(error);
  }
}

/**
 * Android (and other clients) report Myntra cart coupon applicability.
 * Writes app_settings.blinkdeal_status only when status/signature changes.
 * Live payloads may include top-10 `products` for Telegram; product-only
 * refreshes do not re-fire alerts. status-notify fans out to ntfy + Telegram.
 */
export async function POST(request: Request) {
  try {
    requireExtensionAccess(request);
    const body = reportSchema.parse(await request.json());
    const codes = [...new Set(
      body.coupon_codes
        .map((code) => code.trim().toUpperCase())
        .filter((code) => isBlinkDealCode(code)),
    )].sort((a, b) => a.localeCompare(b));

    const active = body.active && codes.length > 0;
    const snapshot = blinkDealCodesOnlySnapshot({
      active,
      couponCodes: active ? codes : [],
      products: [],
      signature: body.signature || '',
    });

    const reportedProducts = Array.isArray(body.products)
      ? body.products
        .map((item) => parseBlinkDealStoredProduct(item))
        .filter((item): item is NonNullable<typeof item> => Boolean(item))
        .slice(0, 10)
      : undefined;

    const previous = await getBlinkDealAppStatus();
    const next = nextBlinkDealAppStatus(previous, {
      active: snapshot.active,
      couponCodes: snapshot.couponCodes,
      signature: snapshot.signature,
      at: new Date(),
      ...(reportedProducts !== undefined
        ? {
            products: reportedProducts,
            productsFetchedAt: reportedProducts.length
              ? new Date().toISOString()
              : previous.products_fetched_at,
          }
        : {}),
    });

    const changed = !blinkDealStatusEqual(previous, next);
    const productsUpdated = reportedProducts !== undefined
      && JSON.stringify(previous.products) !== JSON.stringify(next.products);
    if (changed || productsUpdated) {
      await setBlinkDealAppStatus(next);
    }

    return NextResponse.json(
      {
        ok: true,
        changed,
        event: body.event
          ?? (changed
            ? (next.status === 'active' ? 'Blinkdeal Live' : 'Blinkdeal End')
            : null),
        status: next.status,
        coupon_codes: next.status === 'active' ? next.coupon_codes : [],
        last_active: next.last_active,
        last_ended_at: next.last_ended_at,
        signature: next.signature,
        product_count: next.products.length,
        source: body.source ?? null,
      },
      {
        headers: { 'Cache-Control': 'no-store', ...EXTENSION_CORS_HEADERS },
      },
    );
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
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Max-Age': '86400',
    },
  });
}
