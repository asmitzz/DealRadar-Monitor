/**
 * Same Top 10 path as the BlinkDeal APK:
 * catalogue → 24K filter → rankBlinkDealGoldProducts (₹/fine g, Kalyan/Malabar near-ties).
 */
const HTML_URLS = [
  'https://www.myntra.com/gold-coin',
  'https://www.myntra.com/gold-coin?rawQuery=0.5%20g%20gold',
  'https://www.myntra.com/gold-coin?rawQuery=1g%20gold%20coin',
  'https://www.myntra.com/gold-coin?rawQuery=2g%20gold%20coin',
  'https://www.myntra.com/gold-coin?rawQuery=4g%20gold',
  'https://www.myntra.com/gold-coin?rawQuery=5%20gram%2024k',
];
const BLINK = new Set(['BLINKDEAL60', 'BLINKDEAL6', 'BLINKDEAL8']);
const NEAR_TIE = 40;
const SAME_WEIGHT_SKIP = 150;

export function primaryCode(codes) {
  const rank = { BLINKDEAL60: 60, BLINKDEAL8: 8, BLINKDEAL6: 6 };
  return [...codes].sort((a, b) => (rank[b] || 0) - (rank[a] || 0))[0] || 'BLINKDEAL60';
}

function weightFrom(text) {
  const values = [...String(text).matchAll(/(?:^|[^\d.])(\d+(?:\.\d+)?)\s*(?:g|gm|gms|gram|grams)\b/gi)]
    .map((match) => Number(match[1]))
    .filter((value) => value > 0 && value <= 100);
  return values.length ? values[values.length - 1] : null;
}

function purityFrom(text) {
  const explicit = String(text).match(/\b(999(?:\.9)?|995|916)\b/);
  if (explicit) return Number(explicit[1]) / 1000;
  const karat = String(text).match(/\b(24|22|18)\s*(?:k|kt|karat)\b/i);
  if (karat) return Number(karat[1]) / 24;
  return null;
}

function productList(payload) {
  if (Array.isArray(payload?.products)) return payload.products;
  const nested = payload?.searchData?.results?.products;
  return Array.isArray(nested) ? nested : [];
}

function parseProduct(item, requireBlink) {
  const code = String(item?.couponData?.couponDescription?.couponCode || '').trim().toUpperCase();
  if (requireBlink && !BLINK.has(code)) return null;
  const name = item.productName || item.product || item.additionalInfo || `Myntra ${item.productId}`;
  const evidence = `${name} ${item.additionalInfo || ''} ${item.product || ''}`;
  const weightGrams = weightFrom(evidence);
  const purityFineness = purityFrom(evidence);
  if (!weightGrams || purityFineness == null || purityFineness < 0.99) return null;
  const inventories = Array.isArray(item.inventoryInfo) ? item.inventoryInfo : [];
  const available = inventories.length
    ? inventories.some((row) => row && row.available === true && (row.inventory ?? 1) > 0)
    : true;
  if (!available) return null;
  const inventory = inventories.some((row) => typeof row?.inventory === 'number')
    ? inventories.reduce((sum, row) => sum + (row.inventory || 0), 0)
    : null;
  const couponPrice = Number(item?.couponData?.couponDescription?.bestPrice);
  const sellingPrice = Number(item?.price);
  // PDP shows item.price. bestPrice is only the payable price when this SKU
  // actually carries a BlinkDeal code. A stray bestPrice (for example ₹500 off)
  // must not be labeled as the BlinkDeal price.
  const dealPrice = BLINK.has(code) && couponPrice > 0 && couponPrice < sellingPrice
    ? couponPrice
    : sellingPrice;
  const productId = Number(item.productId);
  if (!(dealPrice > 0) || !Number.isFinite(productId)) return null;
  const landing = typeof item.landingPageUrl === 'string' ? item.landingPageUrl : '';
  const url = landing
    ? new URL(landing, 'https://www.myntra.com/').toString()
    : `https://www.myntra.com/${productId}`;
  const skuId = Number(item.buyButtonWinnerSkuId)
    || Number(inventories.find((row) => row?.skuId)?.skuId)
    || null;
  const image = typeof item.searchImage === 'string'
    ? item.searchImage
    : item.searchImage?.src;
  const fine = purityFineness * weightGrams;
  return {
    productId,
    productName: name,
    brand: item.brand || null,
    productUrl: url,
    imageUrl: typeof image === 'string' ? image.replace(/^http:/, 'https:') : null,
    weightGrams,
    purityFineness,
    purityLabel: null,
    sellingPrice,
    couponPrice: dealPrice,
    couponCode: code,
    couponDiscount: null,
    couponPercent: null,
    available: true,
    inventoryCount: inventory,
    effectivePricePerFineGram: fine > 0 ? dealPrice / fine : null,
    skuId,
  };
}

export function rankBlinkDealGoldProducts(products, limit = 10) {
  const eligible = products.filter((product) =>
    product.weightGrams > 0
    && Math.round(product.weightGrams) !== 20
    && product.effectivePricePerFineGram > 0,
  );
  if (!eligible.length || limit <= 0) return [];
  const sorted = [...eligible].sort((left, right) => {
    const rateDelta = left.effectivePricePerFineGram - right.effectivePricePerFineGram;
    if (Math.abs(rateDelta) > NEAR_TIE) return rateDelta;
    const prefer = (brand) => /kalyan|malabar/i.test(String(brand || '')) ? 0 : 1;
    const brandDelta = prefer(left.brand) - prefer(right.brand);
    if (brandDelta !== 0) return brandDelta;
    return rateDelta;
  });
  const picked = [];
  for (const product of sorted) {
    const last = picked[picked.length - 1];
    if (last && Math.round(last.weightGrams) === Math.round(product.weightGrams)) {
      const gap = Math.abs(last.effectivePricePerFineGram - product.effectivePricePerFineGram);
      if (gap < SAME_WEIGHT_SKIP) continue;
    }
    picked.push(product);
    if (picked.length >= limit) break;
  }
  return picked;
}

function collect(payloads, requireBlink) {
  const products = [];
  for (const payload of payloads) {
    for (const item of productList(payload)) {
      const parsed = parseProduct(item, requireBlink);
      if (parsed) products.push(parsed);
    }
  }
  return products;
}

async function getJson(url, headers) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Myntra catalogue HTTP ${response.status}`);
  return response.json();
}

async function getMyx(url, headers, extractMyx) {
  const response = await fetch(url, {
    headers: { ...headers, accept: 'text/html' },
    signal: AbortSignal.timeout(20_000),
  });
  const html = await response.text();
  if (!response.ok) throw new Error(`Myntra gold page HTTP ${response.status}`);
  return extractMyx(html);
}

export async function loadTopGoldProducts(input) {
  const { headers, extractMyx, requireBlink, liveCodes, preferredCode, limit = 10 } = input;
  const payloads = [];
  try {
    for (let offset = 0; offset < 400; offset += 50) {
      const payload = await getJson(
        `https://www.myntra.com/gateway/v2/search/gold-coin?rows=50&o=${offset}`,
        { ...headers, accept: 'application/json', 'x-myntra-public-endpoint': 'true' },
      );
      payloads.push(payload);
      const list = productList(payload);
      if (list.length < 50) break;
    }
  } catch (error) {
    if (!payloads.length) {
      for (const url of HTML_URLS) {
        try {
          payloads.push(await getMyx(url, headers, extractMyx));
        } catch {
          // next page
        }
      }
    }
    if (!payloads.length) throw error;
  }

  let pool = collect(payloads, requireBlink);
  if (requireBlink && liveCodes?.length) {
    const live = new Set(liveCodes.map((code) => code.toUpperCase()));
    pool = pool.filter((product) => live.has(product.couponCode));
  }
  const preferred = String(preferredCode || '').toUpperCase();
  if (preferred && pool.length) {
    pool = pool.map((product) => ({ ...product, couponCode: preferred }));
  }
  return rankBlinkDealGoldProducts(pool, limit).map(({ skuId, ...product }) => product);
}
