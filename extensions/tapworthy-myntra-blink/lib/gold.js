export const BLINK_CODES = ['BLINKDEAL60', 'BLINKDEAL6', 'BLINKDEAL8'];
const BLINK = new Set(BLINK_CODES);
const MIX_GAP_RUPEES_PER_GRAM = 200;

function unitsOfHalfGram(grams) {
  return Math.round(Number(grams) * 2);
}

function weightFrom(text) {
  const values = [...String(text).matchAll(/(?:^|[^\d.])(\d+(?:\.\d+)?)\s*(?:g|gm|gms|gram|grams)\b/gi)]
    .map((match) => Number(match[1]))
    .filter((value) => value > 0 && value <= 100);
  return values.length ? values[values.length - 1] : null;
}

function purityFrom(text) {
  const source = String(text);
  const explicit = source.match(/\b(999(?:\.9)?|995|916)\b/);
  if (explicit) return { fineness: Number(explicit[1]) / 1000, label: explicit[1] };
  const karat = source.match(/\b(24|22|18)\s*(?:k|kt|karat)\b/i);
  if (karat) return { fineness: Number(karat[1]) / 24, label: `${karat[1]}K` };
  return { fineness: null, label: null };
}

function is24k(purity) {
  return purity.fineness != null && purity.fineness >= 0.99;
}

function productList(payload) {
  if (Array.isArray(payload?.products)) return payload.products;
  if (Array.isArray(payload?.searchData?.results?.products)) return payload.searchData.results.products;
  return [];
}

function parseBlinkProduct(item, { requireBlink = true } = {}) {
  const code = item?.couponData?.couponDescription?.couponCode?.trim().toUpperCase() || '';
  if (requireBlink && !BLINK.has(code)) return null;
  const name = item.productName || item.product || item.additionalInfo || `Myntra ${item.productId}`;
  const evidence = `${name} ${item.additionalInfo || ''} ${item.product || ''}`;
  const weightGrams = weightFrom(evidence);
  const purity = purityFrom(evidence);
  if (!weightGrams || !is24k(purity)) return null;
  const inventories = Array.isArray(item.inventoryInfo) ? item.inventoryInfo : [];
  const available = inventories.length
    ? inventories.some((row) => row?.available === true && (row.inventory ?? 1) > 0)
    : true;
  if (!available) return null;
  const inventory = inventories.some((row) => typeof row?.inventory === 'number')
    ? inventories.reduce((sum, row) => sum + (row.inventory || 0), 0)
    : null;
  const couponPrice = Number(item?.couponData?.couponDescription?.bestPrice);
  const sellingPrice = Number(item?.price);
  const price = couponPrice > 0 ? couponPrice : sellingPrice;
  const productId = Number(item.productId);
  if (!(price > 0) || !Number.isFinite(productId)) return null;
  const landing = typeof item.landingPageUrl === 'string' ? item.landingPageUrl : '';
  const url = landing
    ? new URL(landing, 'https://www.myntra.com/').toString()
    : `https://www.myntra.com/${productId}`;
  return {
    productId,
    name,
    brand: item.brand || '',
    weightGrams,
    price,
    // Keep the listing coupon as-is (Blinkdeal or any other). Empty = no coupon to apply.
    code,
    skuId: Number(item.buyButtonWinnerSkuId) || Number(inventories.find((row) => row?.skuId)?.skuId) || null,
    inventory,
    url,
  };
}

export function deliveryDecision(entries, blockedSkuIds = []) {
  const deliverable = new Set();
  const refused = new Set();
  const unknown = new Set();
  for (const entry of entries || []) {
    const id = String(entry?.skuId || '');
    if (!id) continue;
    const promises = entry.serviceabilityEntries || [];
    if (entry.serviceable) deliverable.add(id);
    else if (promises.length) refused.add(id);
    else unknown.add(id);
  }
  const blocked = new Set([...blockedSkuIds].map(String));
  const allowed = new Set();
  let inconclusive = false;
  if (deliverable.size) {
    for (const id of deliverable) if (!blocked.has(id)) allowed.add(id);
  } else if (unknown.size) {
    inconclusive = true;
    for (const id of unknown) if (!blocked.has(id)) allowed.add(id);
  }
  return { allowed, inconclusive, refused: [...refused] };
}

export function piecesForCap(product, capGrams) {
  const weight = unitsOfHalfGram(product?.weightGrams);
  const cap = unitsOfHalfGram(capGrams);
  if (!(weight > 0) || weight > cap) return 0;
  return Math.floor(cap / weight);
}

export function rankCandidates(products, capGrams, limit = 5) {
  const cap = unitsOfHalfGram(capGrams);
  const fitting = products.filter((product) => {
    const weight = unitsOfHalfGram(product.weightGrams);
    return weight > 0 && weight <= cap && product.skuId && product.price > 0;
  });
  const byRate = [...fitting].sort((left, right) => {
    const rate = (product) => product.price / product.weightGrams;
    return rate(left) - rate(right) || left.price - right.price;
  });
  const chosen = [];
  const seenWeight = new Set();
  for (const product of byRate) {
    const weight = unitsOfHalfGram(product.weightGrams);
    if (seenWeight.has(weight)) continue;
    seenWeight.add(weight);
    chosen.push(product);
    if (chosen.length === limit) return chosen;
  }
  for (const product of byRate) {
    if (chosen.includes(product)) continue;
    chosen.push(product);
    if (chosen.length === limit) break;
  }
  return chosen;
}

export function chooseDeliverableCoin(products, capGrams, serviceableSkuIds, { requireBlink = true } = {}) {
  const allowed = new Set([...serviceableSkuIds].map(String));
  const skipped = [];
  const pool = [];
  for (const product of products) {
    const weight = unitsOfHalfGram(product.weightGrams);
    if (!(weight > 0) || weight > unitsOfHalfGram(capGrams) || !product.skuId) continue;
    if (requireBlink && !BLINK.has(String(product.code || '').toUpperCase())) continue;
    if (!allowed.has(String(product.skuId))) {
      skipped.push(product);
      continue;
    }
    pool.push(product);
  }
  const ranked = rankCandidates(pool, capGrams, 5);
  return { pack: pickPack(ranked, capGrams), ranked, skipped };
}

export function summarizeCatalogue(payloads, { requireBlink = true } = {}) {
  const codes = {};
  const blink = [];
  for (const payload of payloads) {
    for (const item of productList(payload)) {
      const code = item?.couponData?.couponDescription?.couponCode?.trim().toUpperCase() || '(none)';
      codes[code] = (codes[code] || 0) + 1;
      const parsed = parseBlinkProduct(item, { requireBlink });
      if (parsed) blink.push(parsed);
    }
  }
  return {
    codes,
    blink,
    blinkActive: blink.some((product) => BLINK.has(String(product.code || '').toUpperCase())),
  };
}

function covers(product, quantity) {
  return product.inventory == null || product.inventory >= quantity;
}

function packFrom(lines, capGrams, exact, mixed) {
  const total = lines.reduce((sum, line) => sum + line.price * line.quantity, 0);
  const grams = lines.reduce((sum, line) => sum + line.weightGrams * line.quantity, 0);
  return { lines, total, grams, capGrams, exact, mixed };
}

export function pickPack(products, capGrams) {
  const cap = unitsOfHalfGram(capGrams);
  if (!(cap > 0)) return null;
  const cheapest = new Map();
  for (const product of products) {
    const key = unitsOfHalfGram(product.weightGrams);
    if (!(key > 0)) continue;
    const current = cheapest.get(key);
    if (!current || product.price < current.price) cheapest.set(key, product);
  }

  const exact = [];
  for (const [key, product] of cheapest) {
    if (cap % key !== 0) continue;
    const quantity = cap / key;
    if (!covers(product, quantity)) continue;
    exact.push(packFrom([{ ...product, quantity }], capGrams, true, false));
  }
  if (exact.length) {
    exact.sort((left, right) => left.total - right.total);
    return exact[0];
  }

  let short = null;
  let shortUnits = 0;
  for (const [key, product] of cheapest) {
    const quantity = Math.floor(cap / key);
    if (quantity < 1) continue;
    const filled = key * quantity;
    if (filled >= cap || !covers(product, quantity)) continue;
    const candidate = packFrom([{ ...product, quantity }], capGrams, false, false);
    if (!short || filled > shortUnits || (filled === shortUnits && candidate.total < short.total)) {
      short = candidate;
      shortUnits = filled;
    }
  }
  if (!short) return null;

  const remain = cap - shortUnits;
  const base = short.lines[0];
  const baseRate = base.price / base.weightGrams;
  let mixed = null;
  for (const [key, product] of cheapest) {
    if (product.productId === base.productId) continue;
    if (remain % key !== 0) continue;
    const quantity = remain / key;
    if (!covers(product, quantity)) continue;
    const rate = product.price / product.weightGrams;
    if (Math.abs(rate - baseRate) >= MIX_GAP_RUPEES_PER_GRAM) continue;
    const candidate = packFrom(
      [base, { ...product, quantity }],
      capGrams,
      true,
      true,
    );
    if (!mixed || candidate.total < mixed.total) mixed = candidate;
  }
  return mixed || short;
}

export function couponApplied(payload, code) {
  const wanted = String(code || '').toUpperCase();
  const applicable = []
    .concat(payload?.applicableCoupons || [])
    .concat(payload?.coupons || []);
  return applicable.some((coupon) => {
    const found = String(coupon?.code || '').toUpperCase();
    if (found !== wanted) return false;
    return !coupon.status || !/ERROR|DISABLED|EXPIRED|INVALID/i.test(coupon.status);
  });
}
