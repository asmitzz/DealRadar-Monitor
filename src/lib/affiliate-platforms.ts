const extraPeUnsupportedSites = new Set(['amazon', 'amazon_in', 'zepto', 'blinkit', 'instamart']);
const extraPeUnsupportedHosts = ['amazon.in', 'zepto.com', 'blinkit.com', 'swiggy.com'];

export function skipsExtraPeForSite(site: string | null | undefined) {
  return extraPeUnsupportedSites.has((site ?? '').trim().toLowerCase().replaceAll(' ', '_'));
}

export function skipsExtraPeForUrl(value: string) {
  try {
    const hostname = new URL(value).hostname.toLowerCase().replace(/^www\./, '');
    return extraPeUnsupportedHosts.some(host => hostname === host || hostname.endsWith(`.${host}`));
  } catch {
    return false;
  }
}

export function shouldSkipExtraPe(site: string | null | undefined, url: string) {
  return skipsExtraPeForSite(site) || skipsExtraPeForUrl(url);
}
