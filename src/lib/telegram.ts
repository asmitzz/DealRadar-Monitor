import { getEnv } from './env';

export type TelegramConfig = {
  botToken: string;
  chatId: string;
};

export type TelegramInlineKeyboardButton = {
  text: string;
  url?: string;
  callback_data?: string;
};

type TelegramApiResult = { ok?: boolean; description?: string; result?: unknown };

export function getTelegramConfig(): TelegramConfig | null {
  const env = getEnv();
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return null;
  return { botToken: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID };
}

async function telegramApi(method: string, payload: Record<string, unknown>, botToken?: string) {
  const token = botToken ?? getEnv().TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN is not configured');
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await response.json() as TelegramApiResult;
  if (!response.ok || !body.ok) {
    throw new Error(body.description ?? `Telegram ${method} failed (${response.status})`);
  }
  return body;
}

export async function sendTelegramMessage(input: {
  text: string;
  chatId?: string | number;
  parseMode?: 'HTML' | 'Markdown' | 'MarkdownV2';
  disableWebPagePreview?: boolean;
  inlineKeyboard?: TelegramInlineKeyboardButton[][];
  config?: TelegramConfig | null;
}) {
  const config = input.config ?? getTelegramConfig();
  if (!config && input.chatId == null) {
    throw new Error('Telegram is not configured. Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env');
  }
  const chatId = input.chatId ?? config!.chatId;
  return telegramApi('sendMessage', {
    chat_id: chatId,
    text: input.text.slice(0, 3900),
    parse_mode: input.parseMode ?? 'HTML',
    disable_web_page_preview: input.disableWebPagePreview ?? true,
    ...(input.inlineKeyboard?.length
      ? { reply_markup: { inline_keyboard: input.inlineKeyboard } }
      : {}),
  }, config?.botToken);
}

export async function sendTelegramPhoto(input: {
  /** HTTP URL or bot-specific file_id (Bot API recommended reuse path). */
  photoUrl: string;
  caption: string;
  chatId?: string | number;
  parseMode?: 'HTML' | 'Markdown' | 'MarkdownV2';
  inlineKeyboard?: TelegramInlineKeyboardButton[][];
  disableNotification?: boolean;
  config?: TelegramConfig | null;
}) {
  const config = input.config ?? getTelegramConfig();
  if (!config && input.chatId == null) {
    throw new Error('Telegram is not configured. Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env');
  }
  const chatId = input.chatId ?? config!.chatId;
  return telegramApi('sendPhoto', {
    chat_id: chatId,
    photo: input.photoUrl,
    caption: input.caption.slice(0, 1024),
    parse_mode: input.parseMode ?? 'HTML',
    disable_notification: Boolean(input.disableNotification),
    ...(input.inlineKeyboard?.length
      ? { reply_markup: { inline_keyboard: input.inlineKeyboard } }
      : {}),
  }, config?.botToken);
}

export async function answerTelegramCallbackQuery(input: {
  callbackQueryId: string;
  text?: string;
  showAlert?: boolean;
  /** Opens in the client — use t.me/bot?start=… so users can Start the bot in one tap. */
  url?: string;
  botToken?: string;
}) {
  return telegramApi('answerCallbackQuery', {
    callback_query_id: input.callbackQueryId,
    ...(input.text ? { text: input.text.slice(0, 200) } : {}),
    show_alert: Boolean(input.showAlert),
    ...(input.url ? { url: input.url } : {}),
  }, input.botToken);
}

export async function editTelegramMessageText(input: {
  chatId: string | number;
  messageId: number;
  text: string;
  parseMode?: 'HTML' | 'Markdown' | 'MarkdownV2';
  inlineKeyboard?: TelegramInlineKeyboardButton[][];
  botToken?: string;
}) {
  return telegramApi('editMessageText', {
    chat_id: input.chatId,
    message_id: input.messageId,
    text: input.text.slice(0, 3900),
    parse_mode: input.parseMode ?? 'HTML',
    disable_web_page_preview: true,
    ...(input.inlineKeyboard
      ? { reply_markup: { inline_keyboard: input.inlineKeyboard } }
      : {}),
  }, input.botToken);
}

/** Edit caption on a photo/media message (stock alerts often post as photos). */
export async function editTelegramMessageCaption(input: {
  chatId: string | number;
  messageId: number;
  caption: string;
  parseMode?: 'HTML' | 'Markdown' | 'MarkdownV2';
  inlineKeyboard?: TelegramInlineKeyboardButton[][];
  botToken?: string;
}) {
  return telegramApi('editMessageCaption', {
    chat_id: input.chatId,
    message_id: input.messageId,
    caption: input.caption.slice(0, 1024),
    parse_mode: input.parseMode ?? 'HTML',
    ...(input.inlineKeyboard
      ? { reply_markup: { inline_keyboard: input.inlineKeyboard } }
      : {}),
  }, input.botToken);
}

export function telegramResultMessageId(body: TelegramApiResult | null | undefined): number | null {
  const result = body?.result as { message_id?: unknown } | undefined;
  return typeof result?.message_id === 'number' ? result.message_id : null;
}

export type TelegramPhotoFileIds = {
  fileId: string;
  fileUniqueId: string | null;
};

/** Largest PhotoSize from a sendPhoto Message result (Bot API recommended reuse path). */
export function telegramResultPhotoFileIds(
  body: TelegramApiResult | null | undefined,
): TelegramPhotoFileIds | null {
  const result = body?.result as {
    photo?: Array<{ file_id?: unknown; file_unique_id?: unknown; file_size?: unknown }>;
  } | undefined;
  const photos = Array.isArray(result?.photo) ? result.photo : [];
  if (!photos.length) return null;
  let best = photos[0]!;
  let bestSize = typeof best.file_size === 'number' ? best.file_size : -1;
  for (const p of photos) {
    const size = typeof p.file_size === 'number' ? p.file_size : -1;
    if (size >= bestSize) {
      best = p;
      bestSize = size;
    }
  }
  const fileId = typeof best.file_id === 'string' ? best.file_id.trim() : '';
  if (!fileId) return null;
  const fileUniqueId = typeof best.file_unique_id === 'string' ? best.file_unique_id : null;
  return { fileId, fileUniqueId };
}

export async function deleteTelegramMessage(input: {
  chatId?: string | number;
  messageId: number;
  config?: TelegramConfig | null;
  botToken?: string;
}) {
  const config = input.config ?? getTelegramConfig();
  if (!config && input.chatId == null) {
    throw new Error('Telegram is not configured. Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env');
  }
  return telegramApi('deleteMessage', {
    chat_id: input.chatId ?? config!.chatId,
    message_id: input.messageId,
  }, input.botToken ?? config?.botToken);
}

/** Best-effort delete — never throws (missing/old messages, permissions, etc.). */
export async function tryDeleteTelegramMessage(input: {
  chatId?: string | number;
  messageId: number | null | undefined;
  config?: TelegramConfig | null;
  botToken?: string;
}) {
  if (input.messageId == null || !Number.isFinite(input.messageId)) {
    return { deleted: false as const, reason: 'no_message_id' as const };
  }
  try {
    await deleteTelegramMessage({
      chatId: input.chatId,
      messageId: input.messageId,
      config: input.config,
      botToken: input.botToken,
    });
    return { deleted: true as const };
  } catch (error) {
    return {
      deleted: false as const,
      reason: 'delete_failed' as const,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function sendTelegramDocument(input: {
  chatId: string | number;
  filename: string;
  bytes: string | Uint8Array;
  contentType?: string;
  caption?: string;
  config?: TelegramConfig | null;
  botToken?: string;
}) {
  const config = input.config ?? getTelegramConfig();
  const token = input.botToken ?? config?.botToken ?? getEnv().TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN is not configured');
  if (input.chatId == null && !config) {
    throw new Error('Telegram is not configured. Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env');
  }

  const buffer = Buffer.from(
    typeof input.bytes === 'string' ? input.bytes : input.bytes,
  );
  const form = new FormData();
  form.append('chat_id', String(input.chatId ?? config!.chatId));
  form.append(
    'document',
    new Blob([buffer as unknown as BlobPart], {
      type: input.contentType ?? 'text/html; charset=utf-8',
    }),
    input.filename,
  );
  if (input.caption) form.append('caption', input.caption.slice(0, 1024));

  const response = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, {
    method: 'POST',
    body: form,
  });
  const body = await response.json() as TelegramApiResult;
  if (!response.ok || !body.ok) {
    throw new Error(body.description ?? `Telegram sendDocument failed (${response.status})`);
  }
  return body;
}

export async function getTelegramBotUsername(botToken?: string) {
  const body = await telegramApi('getMe', {}, botToken);
  const result = body.result as { username?: string } | undefined;
  return result?.username ?? null;
}

export function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}
