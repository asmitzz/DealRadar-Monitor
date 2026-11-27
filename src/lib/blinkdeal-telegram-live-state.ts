/**
 * Persists BlinkDeal Live Telegram message ids so mid-session catalogue refreshes
 * can editMessageText instead of posting a new Live alert.
 */
export const BLINKDEAL_TELEGRAM_LIVE_SETTING_KEY = 'blinkdeal_telegram_live';

export type BlinkDealTelegramLiveState = {
  signature: string | null;
  chatId: string;
  messageIds: number[];
  contentFingerprint: string;
  updatedAt: string;
};

export function emptyBlinkDealTelegramLiveState(): BlinkDealTelegramLiveState {
  return {
    signature: null,
    chatId: '',
    messageIds: [],
    contentFingerprint: '',
    updatedAt: '',
  };
}

export function parseBlinkDealTelegramLiveState(
  raw: string | null | undefined,
): BlinkDealTelegramLiveState {
  if (!raw) return emptyBlinkDealTelegramLiveState();
  try {
    const parsed = JSON.parse(raw) as Partial<BlinkDealTelegramLiveState>;
    const messageIds = Array.isArray(parsed.messageIds)
      ? parsed.messageIds.filter((id): id is number => typeof id === 'number' && Number.isFinite(id))
      : [];
    return {
      signature: typeof parsed.signature === 'string' ? parsed.signature : null,
      chatId: typeof parsed.chatId === 'string' ? parsed.chatId : '',
      messageIds,
      contentFingerprint: typeof parsed.contentFingerprint === 'string'
        ? parsed.contentFingerprint
        : '',
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    };
  } catch {
    return emptyBlinkDealTelegramLiveState();
  }
}

export async function getBlinkDealTelegramLiveState(): Promise<BlinkDealTelegramLiveState> {
  const { db } = await import('./db');
  const result = await db.query<{ value: string }>(
    `SELECT value FROM app_settings WHERE key = $1 LIMIT 1`,
    [BLINKDEAL_TELEGRAM_LIVE_SETTING_KEY],
  );
  return parseBlinkDealTelegramLiveState(result.rows[0]?.value);
}

export async function setBlinkDealTelegramLiveState(
  state: BlinkDealTelegramLiveState,
): Promise<BlinkDealTelegramLiveState> {
  const { db } = await import('./db');
  await db.query(
    `INSERT INTO app_settings(key, value, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [BLINKDEAL_TELEGRAM_LIVE_SETTING_KEY, JSON.stringify(state)],
  );
  return state;
}

export async function clearBlinkDealTelegramLiveState(): Promise<void> {
  await setBlinkDealTelegramLiveState(emptyBlinkDealTelegramLiveState());
}
