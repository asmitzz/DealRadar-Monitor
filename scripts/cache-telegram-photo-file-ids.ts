/**
 * Warm Telegram photo file_id cache for catalogue SKUs, then optionally bench latency.
 *
 *   npx tsx --env-file=.env scripts/cache-telegram-photo-file-ids.ts
 *   npx tsx --env-file=.env scripts/cache-telegram-photo-file-ids.ts --chat=-1005698966303
 *   npx tsx --env-file=.env scripts/cache-telegram-photo-file-ids.ts --limit=20 --force
 *   npx tsx --env-file=.env scripts/cache-telegram-photo-file-ids.ts --bench-only --bench-n=5
 *   npx tsx --env-file=.env scripts/cache-telegram-photo-file-ids.ts --cache --bench --bench-n=5
 *
 * Sends muted photos to the cache chat, stores largest file_id, deletes the cache message.
 */
import { db } from '../src/lib/db';
import {
  getTelegramConfig,
  sendTelegramPhoto,
  telegramResultMessageId,
  telegramResultPhotoFileIds,
  tryDeleteTelegramMessage,
} from '../src/lib/telegram';

function argValue(name: string): string | null {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}

function hasFlag(name: string) {
  return process.argv.includes(`--${name}`);
}

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function retryAfterSeconds(error: unknown): number | null {
  const message = error instanceof Error ? error.message : String(error);
  const match = /retry after (\d+)/i.exec(message);
  if (!match) return /too many requests/i.test(message) ? 30 : null;
  return Math.max(1, Number(match[1]) || 30);
}

function normalizeImageUrl(raw: string | null | undefined): string | null {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (s.startsWith('//')) return `https:${s}`;
  return s;
}

type Row = {
  product_id: string;
  title: string | null;
  image_url: string | null;
  telegram_photo_file_id: string | null;
  telegram_photo_source_url: string | null;
};

async function cacheOne(input: {
  row: Row;
  chatId: string;
  botToken: string;
  dryRun: boolean;
  keepMessages: boolean;
  delayMs: number;
}) {
  const imageUrl = normalizeImageUrl(input.row.image_url);
  if (!imageUrl) {
    return { status: 'skip_no_image' as const };
  }

  if (input.dryRun) {
    console.log(JSON.stringify({
      event: 'would_cache',
      pid: input.row.product_id,
      imageUrl: imageUrl.slice(0, 80),
    }));
    return { status: 'dry_run' as const };
  }

  const t0 = Date.now();
  const caption = `file_id cache · ${input.row.product_id}`;
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const sent = await sendTelegramPhoto({
        chatId: input.chatId,
        photoUrl: imageUrl,
        caption,
        parseMode: 'HTML',
        disableNotification: true,
        config: { botToken: input.botToken, chatId: input.chatId },
      });
      const ids = telegramResultPhotoFileIds(sent);
      const messageId = telegramResultMessageId(sent);
      if (!ids) {
        console.log(JSON.stringify({
          event: 'cache_fail',
          pid: input.row.product_id,
          ms: Date.now() - t0,
          error: 'no_file_id_in_response',
        }));
        return { status: 'fail' as const };
      }

      await db.query(
        `UPDATE flipkart_manual_supercoin_watches
         SET telegram_photo_file_id = $2,
             telegram_photo_file_unique_id = $3,
             telegram_photo_source_url = $4,
             telegram_photo_cached_at = now(),
             updated_at = now()
         WHERE product_id = $1`,
        [input.row.product_id, ids.fileId, ids.fileUniqueId, imageUrl],
      );

      if (!input.keepMessages && messageId != null) {
        await tryDeleteTelegramMessage({
          chatId: input.chatId,
          messageId,
          botToken: input.botToken,
        });
      }

      console.log(JSON.stringify({
        event: 'cache_ok',
        pid: input.row.product_id,
        ms: Date.now() - t0,
        attempt,
        messageId,
        fileIdPrefix: ids.fileId.slice(0, 24),
        deleted: !input.keepMessages,
      }));
      if (input.delayMs > 0) await sleep(input.delayMs);
      return { status: 'ok' as const, ms: Date.now() - t0 };
    } catch (error) {
      const wait = retryAfterSeconds(error);
      console.log(JSON.stringify({
        event: attempt < maxAttempts && wait != null ? 'cache_retry' : 'cache_fail',
        pid: input.row.product_id,
        ms: Date.now() - t0,
        attempt,
        error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
        retryAfterSec: wait,
      }));
      if (wait == null || attempt >= maxAttempts) {
        if (input.delayMs > 0) await sleep(input.delayMs);
        return { status: 'fail' as const };
      }
      await sleep((wait + 1) * 1000);
    }
  }
  return { status: 'fail' as const };
}

async function bench(input: {
  chatId: string;
  botToken: string;
  n: number;
}) {
  const { rows } = await db.query<{
    product_id: string;
    title: string | null;
    image_url: string | null;
    telegram_photo_file_id: string;
  }>(
    `SELECT product_id, title, image_url, telegram_photo_file_id
     FROM flipkart_manual_supercoin_watches
     WHERE active = true
       AND telegram_photo_file_id IS NOT NULL
       AND telegram_photo_file_id <> ''
       AND image_url IS NOT NULL AND image_url <> ''
     ORDER BY telegram_photo_cached_at DESC NULLS LAST, product_id
     LIMIT $1`,
    [input.n],
  );

  if (!rows.length) {
    console.log(JSON.stringify({ event: 'bench_skip', reason: 'no_cached_file_ids' }));
    return;
  }

  const tg = { botToken: input.botToken, chatId: input.chatId };
  const pairs: Array<{ pid: string; urlMs: number | null; fileIdMs: number | null }> = [];

  for (const row of rows) {
    const imageUrl = normalizeImageUrl(row.image_url)!;
    const name = (row.title || row.product_id).slice(0, 50);
    const stamp = new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' });

    const run = async (label: string, photo: string) => {
      const t0 = Date.now();
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          const sent = await sendTelegramPhoto({
            chatId: input.chatId,
            photoUrl: photo,
            caption: `<b>file_id bench · ${label}</b>\n${name}\n${row.product_id} · ${stamp}`,
            parseMode: 'HTML',
            disableNotification: true,
            config: tg,
          });
          const ms = Date.now() - t0;
          console.log(JSON.stringify({
            event: 'bench_ok',
            label,
            pid: row.product_id,
            ms,
            attempt,
            messageId: telegramResultMessageId(sent),
          }));
          return ms;
        } catch (error) {
          const wait = retryAfterSeconds(error);
          console.log(JSON.stringify({
            event: attempt < 3 && wait != null ? 'bench_retry' : 'bench_fail',
            label,
            pid: row.product_id,
            ms: Date.now() - t0,
            attempt,
            error: (error instanceof Error ? error.message : String(error)).slice(0, 200),
            retryAfterSec: wait,
          }));
          if (wait == null || attempt >= 3) return null;
          await sleep((wait + 1) * 1000);
        }
      }
      return null;
    };

    console.log(JSON.stringify({ event: 'bench_product', pid: row.product_id, title: name }));
    const urlMs = await run('url', imageUrl);
    await sleep(400);
    const fileIdMs = await run('file_id', row.telegram_photo_file_id);
    pairs.push({ pid: row.product_id, urlMs, fileIdMs });
    await sleep(500);
  }

  const nums = (xs: Array<number | null>) => xs.filter((n): n is number => n != null);
  const url = nums(pairs.map(p => p.urlMs));
  const fid = nums(pairs.map(p => p.fileIdMs));
  const avg = (a: number[]) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null);
  console.log(JSON.stringify({
    event: 'bench_summary',
    pairs,
    urlAvg: avg(url),
    fileIdAvg: avg(fid),
    urlMin: url.length ? Math.min(...url) : null,
    urlMax: url.length ? Math.max(...url) : null,
    fileIdMin: fid.length ? Math.min(...fid) : null,
    fileIdMax: fid.length ? Math.max(...fid) : null,
  }));
}

async function main() {
  const config = getTelegramConfig();
  if (!config?.botToken) throw new Error('TELEGRAM_BOT_TOKEN missing');

  const chatId = String(
    argValue('chat')
    || process.env.BLINKDEAL_TELEGRAM_CHAT_ID
    || config.chatId,
  ).trim();
  if (!chatId) throw new Error('No chat id');

  const benchOnly = hasFlag('bench-only');
  const force = hasFlag('force');
  const dryRun = hasFlag('dry-run');
  const keepMessages = hasFlag('keep-messages');
  const limit = Math.max(0, Math.trunc(Number(argValue('limit') || '0') || 0));
  const delayMs = Math.max(0, Math.trunc(Number(argValue('delay-ms') || '450') || 450));
  const benchN = Math.max(1, Math.trunc(Number(argValue('bench-n') || '5') || 5));
  // Default = cache. `--bench` alone ⇒ cache then bench. `--bench-only` ⇒ timing only.
  const runCache = !benchOnly;
  const runBench = hasFlag('bench') || benchOnly;

  console.log(JSON.stringify({
    event: 'start',
    chatId,
    runCache: Boolean(runCache),
    runBench: Boolean(runBench),
    force,
    dryRun,
    limit: limit || null,
    delayMs,
    benchN,
  }));

  if (runCache) {
    const params: unknown[] = [];
    let where = `active = true
      AND image_url IS NOT NULL
      AND image_url <> ''`;
    if (!force) {
      where += `
      AND (
        telegram_photo_file_id IS NULL
        OR telegram_photo_file_id = ''
        OR telegram_photo_source_url IS DISTINCT FROM (
          CASE WHEN image_url LIKE '//%' THEN 'https:' || image_url ELSE image_url END
        )
      )`;
    }
    let sql = `
      SELECT product_id, title, image_url, telegram_photo_file_id, telegram_photo_source_url
      FROM flipkart_manual_supercoin_watches
      WHERE ${where}
      ORDER BY product_id`;
    if (limit > 0) {
      params.push(limit);
      sql += ` LIMIT $${params.length}`;
    }
    const { rows } = await db.query<Row>(sql, params);
    console.log(JSON.stringify({ event: 'cache_queue', n: rows.length }));

    let ok = 0;
    let fail = 0;
    let skip = 0;
    for (const row of rows) {
      const result = await cacheOne({
        row,
        chatId,
        botToken: config.botToken,
        dryRun,
        keepMessages,
        delayMs,
      });
      if (result.status === 'ok') ok += 1;
      else if (result.status === 'fail') fail += 1;
      else skip += 1;
    }
    console.log(JSON.stringify({ event: 'cache_done', ok, fail, skip, queued: rows.length }));
  }

  if (runBench) {
    await bench({ chatId, botToken: config.botToken, n: benchN });
  }

  console.log(JSON.stringify({ event: 'done' }));
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}).finally(async () => {
  try {
    await (db as { end?: () => Promise<void> }).end?.();
  } catch {
    /* ignore */
  }
});
