/**
 * Every N minutes: read Flipkart ExtraPe commission from getStores.
 * If offer.value is greater than threshold → app_settings provider = extrape
 * else → earnly. Default threshold is 5.
 *
 * Table: app_settings
 * Key:   manual_supercoin_affiliate_provider
 */
import {
  chooseAffiliateProviderFromExtrapeRate,
  EXTRAPE_FLIPKART_RATE_THRESHOLD_DEFAULT,
} from '../src/lib/extrape-flipkart-rate-switch';
import { getEnv } from '../src/lib/env';
import {
  getManualSupercoinAffiliateProvider,
  setManualSupercoinAffiliateProvider,
} from '../src/lib/manual-supercoin-watches';

const STORES_URL = 'https://www.extrape.com/handler/getStores?start=0&nPartner=EXTRAPE';
const DEFAULT_SLUG = 'flipkartearn';
const DEFAULT_INTERVAL_MS = 60 * 1000;

type ExtrapeStore = {
  slug?: string | null;
  cashbackTitle?: string | null;
  offer?: { value?: number | null } | null;
};

function intervalMs() {
  const raw = Number(process.env.EXTRAPE_RATE_SWITCH_INTERVAL_MS ?? DEFAULT_INTERVAL_MS);
  return Number.isFinite(raw) && raw >= 60_000 ? raw : DEFAULT_INTERVAL_MS;
}

function threshold() {
  const raw = Number(process.env.EXTRAPE_FLIPKART_RATE_THRESHOLD ?? EXTRAPE_FLIPKART_RATE_THRESHOLD_DEFAULT);
  return Number.isFinite(raw) && raw > 0 ? raw : EXTRAPE_FLIPKART_RATE_THRESHOLD_DEFAULT;
}

function flipkartSlug() {
  return (process.env.EXTRAPE_FLIPKART_STORE_SLUG || DEFAULT_SLUG).trim() || DEFAULT_SLUG;
}

async function fetchFlipkartExtrapeOffer(): Promise<{
  offerValue: number | null;
  cashbackTitle: string | null;
  slug: string;
}> {
  const env = getEnv();
  if (!env.EXTRAPE_ACCESS_TOKEN) {
    throw new Error('EXTRAPE_ACCESS_TOKEN missing');
  }
  const cookie = env.EXTRAPE_COOKIE || [
    `accessToken=${env.EXTRAPE_ACCESS_TOKEN}`,
    env.EXTRAPE_REMEMBER_ME_TOKEN ? `rm=${env.EXTRAPE_REMEMBER_ME_TOKEN}` : '',
  ].filter(Boolean).join('; ');

  const response = await fetch(STORES_URL, {
    headers: {
      accept: 'application/json, text/plain, */*',
      accesstoken: env.EXTRAPE_ACCESS_TOKEN,
      ...(env.EXTRAPE_REMEMBER_ME_TOKEN ? { remembermetoken: env.EXTRAPE_REMEMBER_ME_TOKEN } : {}),
      ...(cookie ? { cookie } : {}),
      origin: 'https://www.extrape.com',
      referer: `https://www.extrape.com/store-details/${flipkartSlug()}`,
    },
    cache: 'no-store',
    signal: AbortSignal.timeout(25_000),
  });
  if (response.status === 401 || response.status === 403) {
    throw new Error('ExtraPe authentication expired — refresh EXTRAPE_* in .env');
  }
  if (!response.ok) {
    throw new Error(`ExtraPe getStores failed (${response.status})`);
  }
  const payload = await response.json() as { stores?: ExtrapeStore[] };
  const slug = flipkartSlug();
  const store = (payload.stores ?? []).find(
    row => String(row.slug || '').toLowerCase() === slug.toLowerCase(),
  );
  if (!store) {
    throw new Error(`ExtraPe store slug not found: ${slug}`);
  }
  const raw = store.offer?.value;
  const offerValue = typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
  return {
    offerValue,
    cashbackTitle: typeof store.cashbackTitle === 'string' ? store.cashbackTitle : null,
    slug,
  };
}

async function tick() {
  const minRate = threshold();
  const current = await getManualSupercoinAffiliateProvider();
  try {
    const { offerValue, cashbackTitle, slug } = await fetchFlipkartExtrapeOffer();
    const desired = chooseAffiliateProviderFromExtrapeRate({ offerValue, threshold: minRate });
    let switched = false;
    if (desired !== current) {
      await setManualSupercoinAffiliateProvider(desired);
      switched = true;
    }
    console.log(JSON.stringify({
      event: switched ? 'affiliate_provider_switched' : 'affiliate_provider_unchanged',
      slug,
      offerValue,
      cashbackTitle,
      threshold: minRate,
      previous: current,
      provider: desired,
      table: 'app_settings',
      key: 'manual_supercoin_affiliate_provider',
    }));
  } catch (error) {
    console.log(JSON.stringify({
      event: 'affiliate_provider_switch_failed',
      previous: current,
      error: error instanceof Error ? error.message : String(error),
    }));
  }
}

async function main() {
  const ms = intervalMs();
  console.log(JSON.stringify({
    event: 'extrape_rate_switcher_started',
    pid: process.pid,
    intervalMs: ms,
    threshold: threshold(),
    slug: flipkartSlug(),
  }));
  await tick();
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, ms));
    await tick();
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
