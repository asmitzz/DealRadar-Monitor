export const X_LIMIT = 280;

export type AvailabilityRow = {
  pincode: string;
  place: string;
  delivery: string | null;
};

export type XThreadInput = {
  title: string | null;
  price: number | null;
  seller: string | null;
  productUrl: string;
  checked: number;
  deliverable: AvailabilityRow[];
};

const soonPattern = /tomorrow|today|\bin 1 day\b|\bin 2 days\b/i;

export function xWeightedLength(text: string) {
  return text.replace(/https?:\/\/\S+/gi, () => 'x'.repeat(23)).length;
}

export function isSoonDelivery(delivery: string | null) {
  return soonPattern.test(delivery ?? '');
}

function money(value: number) {
  return `₹${value.toLocaleString('en-IN')}`;
}

function clean(value: string) {
  return value.replace(/\s+/g, ' ').trim();
}

function numericTokens(text: string) {
  return (text.match(/(?:₹\s*)?[\d,]+(?:\.\d+)?/g) ?? []).map(token => token.replace(/[₹,\s]/g, ''));
}

export function hookUsesOnlyKnownNumbers(hook: string, facts: string) {
  const known = new Set(numericTokens(facts));
  return numericTokens(hook).every(token => known.has(token));
}

export function verifiedFacts(input: XThreadInput) {
  const places = [...new Set(input.deliverable.map(row => clean(row.place)).filter(Boolean))];
  const soon = input.deliverable.filter(row => isSoonDelivery(row.delivery) && row.place);
  return [
    input.title ? `Product: ${clean(input.title).slice(0, 120)}` : 'Product name unavailable',
    input.price != null ? `Price: ${money(input.price)}` : 'Price unavailable',
    `Major-city pincodes checked: ${input.checked}`,
    `Cities that can receive it: ${places.length}`,
    `Deliverable city pincodes: ${input.deliverable.length}`,
    places.length ? `City names: ${places.join(', ')}` : 'City names: none',
    soon.length ? `Fastest delivery: ${clean(soon[0].place)} — ${clean(soon[0].delivery ?? '')}` : 'Fastest delivery: none within 2 days',
  ].join('\n');
}

export function fallbackHookBody(input: XThreadInput) {
  const price = input.price != null ? money(input.price) : null;
  const places = [...new Set(input.deliverable.map(row => clean(row.place)).filter(Boolean))];
  const cityCount = places.length || input.deliverable.length;
  const soon = input.deliverable.find(row => isSoonDelivery(row.delivery) && row.place && row.delivery);
  const cityWord = cityCount === 1 ? 'city' : 'cities';
  if (!input.deliverable.length) {
    const checked = `Checked ${input.checked} major-city pincodes. None can take delivery right now.`;
    return price ? `${price}. ${checked}` : checked;
  }
  if (soon && price) return `${price}. It reaches ${cityCount} major ${cityWord}. Fastest is ${clean(soon.place)}: ${clean(soon.delivery ?? '')}. Pincodes are next.`;
  const reach = `It delivers to ${cityCount} major ${cityWord} right now. Every pincode is in the next post.`;
  return price ? `${price}. ${reach}` : reach;
}

export function composeHookPost(body: string, url: string) {
  let text = body.replace(/https?:\/\/\S+/gi, '').replace(/#Affiliate/gi, '').replace(/\s+/g, ' ').trim();
  const suffix = `\n\n${url}\n\n#Affiliate`;
  while (text && xWeightedLength(`${text}${suffix}`) > X_LIMIT) text = text.replace(/\s+\S*$/, '').trim();
  if (!text) text = 'Pincodes for this product are in the next post.';
  return `${text}${suffix}`;
}

export function buildAvailabilityPost(rows: AvailabilityRow[], checked: number) {
  if (!rows.length) return `Checked ${checked} major-city pincodes.\nNone of them can receive this listing right now.`;
  const ranked = [...rows].sort((left, right) => Number(isSoonDelivery(right.delivery)) - Number(isSoonDelivery(left.delivery)) || left.place.localeCompare(right.place) || left.pincode.localeCompare(right.pincode));
  const lineFor = (row: AvailabilityRow) => `${clean(row.place) || 'Pincode'} ${row.pincode} — ${clean(row.delivery ?? '') || 'Deliverable'}`;
  const format = (lines: string[]) => {
    const hidden = ranked.length - lines.length;
    const extra = hidden > 0 ? `\n+ ${hidden} more city pincodes` : '';
    return `Where it delivers\n\n${lines.join('\n')}${extra}`;
  };
  const chosen: string[] = [];
  for (const row of ranked) {
    const next = [...chosen, lineFor(row)];
    if (xWeightedLength(format(next)) > X_LIMIT) break;
    chosen.push(lineFor(row));
  }
  if (chosen.length) return format(chosen);
  const places = [...new Set(ranked.map(row => clean(row.place)).filter(Boolean))];
  return `Where it delivers\n\n${places.slice(0, 12).join(', ')}${places.length > 12 ? ` + ${places.length - 12} more cities` : ''}`;
}
