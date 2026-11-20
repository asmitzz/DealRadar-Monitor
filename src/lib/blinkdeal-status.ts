export const BLINKDEAL_STATUS_SETTING_KEY = 'blinkdeal_status';

export type BlinkDealAppStatus = {
  status: 'active' | 'inactive';
  /** When the current/last live window started (kept after it ends). */
  last_active: string | null;
  /** When the last live window ended; null while active. */
  last_ended_at: string | null;
  coupon_codes: string[];
  /** Last observed deal signature — used to avoid restart false alerts. */
  signature: string | null;
};

export function emptyBlinkDealAppStatus(): BlinkDealAppStatus {
  return {
    status: 'inactive',
    last_active: null,
    last_ended_at: null,
    coupon_codes: [],
    signature: null,
  };
}

export function parseBlinkDealAppStatus(raw: string | null | undefined): BlinkDealAppStatus {
  if (!raw) return emptyBlinkDealAppStatus();
  try {
    const parsed = JSON.parse(raw) as Partial<BlinkDealAppStatus> & { status?: unknown };
    const status = parsed.status === 'active' ? 'active' : 'inactive';
    return {
      status,
      last_active: typeof parsed.last_active === 'string' ? parsed.last_active : null,
      last_ended_at: typeof parsed.last_ended_at === 'string' ? parsed.last_ended_at : null,
      coupon_codes: Array.isArray(parsed.coupon_codes)
        ? parsed.coupon_codes.filter((code): code is string => typeof code === 'string')
        : [],
      signature: typeof parsed.signature === 'string' ? parsed.signature : null,
    };
  } catch {
    if (raw === 'active' || raw === 'inactive') {
      return { ...emptyBlinkDealAppStatus(), status: raw };
    }
    return emptyBlinkDealAppStatus();
  }
}

export function nextBlinkDealAppStatus(
  previous: BlinkDealAppStatus | null | undefined,
  input: {
    active: boolean;
    couponCodes: string[];
    signature: string | null;
    at?: Date;
  },
): BlinkDealAppStatus {
  const prior = previous ?? emptyBlinkDealAppStatus();
  const at = (input.at ?? new Date()).toISOString();
  const wasActive = prior.status === 'active';
  const isActive = input.active;

  if (!wasActive && isActive) {
    return {
      status: 'active',
      last_active: at,
      last_ended_at: null,
      coupon_codes: input.couponCodes,
      signature: input.signature,
    };
  }

  if (wasActive && isActive) {
    return {
      status: 'active',
      last_active: prior.last_active ?? at,
      last_ended_at: null,
      coupon_codes: input.couponCodes,
      signature: input.signature,
    };
  }

  if (wasActive && !isActive) {
    return {
      status: 'inactive',
      last_active: prior.last_active,
      last_ended_at: at,
      coupon_codes: input.couponCodes,
      signature: input.signature,
    };
  }

  return {
    status: 'inactive',
    last_active: prior.last_active,
    last_ended_at: prior.last_ended_at,
    coupon_codes: input.couponCodes,
    signature: input.signature,
  };
}

export async function getBlinkDealAppStatus(): Promise<BlinkDealAppStatus> {
  const { db } = await import('./db');
  const result = await db.query<{ value: string }>(
    `SELECT value FROM app_settings WHERE key = $1 LIMIT 1`,
    [BLINKDEAL_STATUS_SETTING_KEY],
  );
  return parseBlinkDealAppStatus(result.rows[0]?.value);
}

export async function setBlinkDealAppStatus(state: BlinkDealAppStatus): Promise<BlinkDealAppStatus> {
  const { db } = await import('./db');
  await db.query(
    `INSERT INTO app_settings(key, value, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [BLINKDEAL_STATUS_SETTING_KEY, JSON.stringify(state)],
  );
  return state;
}
