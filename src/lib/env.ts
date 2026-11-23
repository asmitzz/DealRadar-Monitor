import { z } from 'zod';

const optionalSecret = (minimum: number) => z.preprocess(value => value === '' ? undefined : value, z.string().min(minimum).optional());
const schema = z.object({
  DATABASE_URL: z.string().url().optional(),
  APP_DATA_MODE: z.enum(['database', 'demo']).default('database'),
  DEFAULT_POLL_INTERVAL_SECONDS: z.coerce.number().int().min(30).default(300),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(1),
  POLL_LEASE_SECONDS: z.coerce.number().int().min(30).default(180),
  POLL_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(10),
  AGENT_REACH_COMMAND: z.string().min(1).default('agent-reach'),
  SOCIAL_FETCH_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30000),
  SOCIAL_MAX_POSTS_PER_POLL: z.coerce.number().int().min(1).max(20).default(1),
  APP_ADMIN_TOKEN: optionalSecret(16),
  EXTRAPE_ACCESS_TOKEN: optionalSecret(32),
  EXTRAPE_REMEMBER_ME_TOKEN: optionalSecret(8),
  EXTRAPE_COOKIE: optionalSecret(16),
  EXTRAPE_CONVERT_URL: z.string().url().default('https://www.extrape.com/handler/convertText'),
  // Earnly / GoPaisa income-link converter (undocumented browser Authorization header).
  EARNLY_AUTH_TOKEN: optionalSecret(32),
  EARNLY_CONVERT_URL: z.string().url().default('https://red.gopaisa.com/g2s-new/get-income-links'),
  OLLAMA_BASE_URL: z.string().url().default('http://127.0.0.1:11434'),
  OLLAMA_MODEL: z.string().min(1).default('qwen3.5:4b'),
  AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(15_000),
  BLINKDEAL_SOURCE_URL: z.string().url().default('https://www.myntra.com/gold-coin'),
  BLINKDEAL_CART_API_ENABLED: z.string().default('false').transform(value => value.toLowerCase() === 'true'),
  BLINKDEAL_CART_API_URL: z.string().url().default('https://www.myntra.com/gateway/v1/cart/default/coupon/edit?sendApplicableCoupons=true&unselected=true'),
  BLINKDEAL_CART_COOKIE: optionalSecret(8),
  BLINKDEAL_POLL_INTERVAL_MS: z.coerce.number().int().min(15_000).default(60_000),
  BLINKDEAL_ACTIVE_POLL_INTERVAL_MS: z.coerce.number().int().min(15_000).default(20_000),
  BLINKDEAL_ERROR_POLL_INTERVAL_MS: z.coerce.number().int().min(15_000).default(60_000),
  BLINKDEAL_MAX_BACKOFF_MS: z.coerce.number().int().min(15_000).default(900_000),
  BLINKDEAL_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(20_000),
  WEALTHYDIMES_BEARER_TOKEN: optionalSecret(16),
  WEALTHYDIMES_API_URL: z.string().url().default('https://api.wealthydimes.com'),
  WEALTHYDIMES_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(10_000),
  WEALTHYDIMES_CACHE_TTL_SECONDS: z.coerce.number().int().min(30).max(86_400).default(300),
  GOLD_DEALS_API_URL: z.string().url().default('https://g8fmvx0z1l.execute-api.ap-south-1.amazonaws.com'),
  GOLD_DEALS_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(10_000),
  // Telegram channel alerts for Manual SuperCoins watches that newly come in stock.
  TELEGRAM_BOT_TOKEN: optionalSecret(20),
  TELEGRAM_CHAT_ID: z.preprocess(value => value === '' ? undefined : value, z.string().min(1).optional()),
  // Public base URL for Telegram "View locations" links (e.g. https://dealradar.example or http://127.0.0.1:3000).
  APP_PUBLIC_BASE_URL: z.preprocess(
    value => value === '' ? undefined : value,
    z.string().url().optional(),
  ),
});

export type AppEnv = z.infer<typeof schema>;
export function getEnv(): AppEnv { return schema.parse(process.env); }
export function requireDatabaseUrl(): string {
  const value = getEnv().DATABASE_URL;
  if (!value) throw new Error('DATABASE_URL is required when APP_DATA_MODE=database.');
  return value;
}
