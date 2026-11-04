export type Marketplace = { name: string; key: string };

const marketplaces: Array<{ name: string; key: string; domains: string[] }> = [
  { name: 'Amazon', key: 'amazon', domains: ['amazon.in', 'amzn.in', 'amzn.to', 'link.amazon'] },
  { name: 'Flipkart', key: 'flipkart', domains: ['flipkart.com', 'fkrt.it', 'fkrt.co', 'fktr.in'] },
  { name: 'Myntra', key: 'myntra', domains: ['myntra.com'] },
  { name: 'AJIO', key: 'ajio', domains: ['ajio.com', 'ajiio.co', 'ajio.page.link'] },
  { name: 'Nykaa', key: 'nykaa', domains: ['nykaa.com'] },
  { name: 'Meesho', key: 'meesho', domains: ['meesho.com'] },
  { name: 'Tata CLiQ', key: 'tatacliq', domains: ['tatacliq.com'] },
  { name: 'Shoppers Stop', key: 'shoppersstop', domains: ['shoppersstop.com'] },
];

export function detectMarketplace(value: string): Marketplace {
  try {
    const hostname = new URL(value).hostname.toLowerCase().replace(/^www\./, '');
    if (hostname === 't.co') return { name: 'Redirect', key: 'redirect' };
    const match = marketplaces.find(item => item.domains.some(domain => hostname === domain || hostname.endsWith(`.${domain}`)));
    return match ? { name: match.name, key: match.key } : { name: hostname, key: 'other' };
  } catch {
    return { name: 'Unknown', key: 'other' };
  }
}

export function marketplacesForLinks(links: string[]) {
  const unique = new Map<string, Marketplace>();
  for (const link of links) {
    const marketplace = detectMarketplace(link);
    unique.set(`${marketplace.key}:${marketplace.name}`, marketplace);
  }
  return [...unique.values()];
}
