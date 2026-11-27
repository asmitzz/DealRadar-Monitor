'use client';
import { useEffect, useLayoutEffect, useState } from 'react';
import { BadgeIndianRupee, MapPin, Menu, Radar, ScanLine, Sparkles } from 'lucide-react';
import { AvailabilityProbePage } from '@/components/availability-probe-panel';
import GoldCataloguePanel from '@/components/gold-catalogue-panel';
import FlipkartPincodeStockPanel from '@/components/flipkart-pincode-stock-panel';
import SupercoinDealFinderPanel from '@/components/supercoin-deal-finder-panel';

type View = 'pincode-stock' | 'gold-catalogue' | 'availability' | 'deal-finder';
const VIEWS: View[] = ['pincode-stock', 'gold-catalogue', 'availability', 'deal-finder'];
const VIEW_KEY = 'dealradar-view';
const GOLD_RATE_CACHE_KEY = 'dealradar-gold-market-rate';
const GOLD_RATE_POLL_MS = 5 * 60 * 1000;

const goldMoney = (value: number) => new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
}).format(value);

const readCachedGoldRate = () => {
  if (typeof window === 'undefined') return null;
  const value = Number(window.localStorage.getItem(GOLD_RATE_CACHE_KEY));
  return Number.isFinite(value) && value > 0 ? value : null;
};

const viewTitle: Record<View, string> = {
  'pincode-stock': 'Pincode stock',
  'gold-catalogue': 'Gold catalogue',
  availability: 'Availability',
  'deal-finder': 'Deal finder',
};

const viewBlurb: Record<View, string> = {
  'pincode-stock': 'Paste a Flipkart product link and see the city pincodes where that listing can be delivered.',
  'gold-catalogue': 'Scan your saved 24K catalogue for live price, stock, and ₹/g deals under your threshold.',
  availability: 'One logged-in page per Manual SuperCoins watch. Banner on and Notify off means it is buyable somewhere.',
  'deal-finder': 'Hunt Flipkart search pages for SuperCoin cashback — filter warm (≥20%) or hot (>50%). Discovery only; probe alerts stay >50%.',
};

export default function MonitorDashboard() {
  const [view, setView] = useState<View>('availability');
  const [mobileNav, setMobileNav] = useState(false);
  const [goldRate, setGoldRate] = useState<number | null>(null);

  const openView = (next: View) => {
    setView(next);
    setMobileNav(false);
    window.localStorage.setItem(VIEW_KEY, next);
  };

  useLayoutEffect(() => {
    const saved = window.localStorage.getItem(VIEW_KEY);
    if (saved && (VIEWS as string[]).includes(saved)) setView(saved as View);
    const cached = readCachedGoldRate();
    if (cached != null) setGoldRate(cached);
  }, []);

  useEffect(() => {
    if (view !== 'gold-catalogue') return;
    const controller = new AbortController();
    const loadGoldRate = async () => {
      try {
        const response = await fetch('/api/gold-deals?limit=1&sort=rate&order=asc', {
          cache: 'no-store',
          signal: controller.signal,
        });
        const body = await response.json() as {
          reference?: { goldPerPureGram?: number | null } | null;
        };
        const rate = body.reference?.goldPerPureGram;
        if (!response.ok || typeof rate !== 'number' || !(rate > 0)) return;
        const rounded = Math.round(rate);
        window.localStorage.setItem(GOLD_RATE_CACHE_KEY, String(rounded));
        setGoldRate(rounded);
      } catch {
        // Keep the last cached market rate if the GoldDeal feed is temporarily down.
      }
    };
    void loadGoldRate();
    const poll = window.setInterval(() => {
      void loadGoldRate();
    }, GOLD_RATE_POLL_MS);
    return () => {
      window.clearInterval(poll);
      controller.abort();
    };
  }, [view]);

  const title = viewTitle[view];
  const eyebrow = view === 'gold-catalogue'
    ? 'LIVE GOLD PRICE INTELLIGENCE'
    : 'FLIPKART DEAL INTELLIGENCE';

  return (
    <div className="app-shell">
      <aside className={'sidebar ' + (mobileNav ? 'sidebar-open' : '')}>
        <div className="brand">
          <div className="brand-mark"><Radar size={20} /></div>
          <div><b>DealRadar</b><small>MONITOR</small></div>
        </div>
        <div className="nav-label">WORKSPACE</div>
        <nav>
          <button
            className={view === 'pincode-stock' ? 'nav-link active' : 'nav-link'}
            onClick={() => openView('pincode-stock')}
          >
            <MapPin size={17} />Pincode stock
          </button>
          <button
            className={view === 'gold-catalogue' ? 'nav-link active' : 'nav-link'}
            onClick={() => openView('gold-catalogue')}
          >
            <BadgeIndianRupee size={17} />Gold catalogue
          </button>
          <button
            className={view === 'availability' ? 'nav-link active' : 'nav-link'}
            onClick={() => openView('availability')}
          >
            <ScanLine size={17} />Availability
          </button>
          <button
            className={view === 'deal-finder' ? 'nav-link active' : 'nav-link'}
            onClick={() => openView('deal-finder')}
          >
            <Sparkles size={17} />Deal finder
          </button>
        </nav>
      </aside>
      <main className="main-area">
        <header className="topbar">
          <button className="mobile-menu icon-btn" onClick={() => setMobileNav(!mobileNav)}>
            <Menu size={19} />
          </button>
          <div className="crumb"><span>Workspace</span><i>/</i><b>{title}</b></div>
          <div className="top-actions">
            {goldRate != null && (
              <button
                className="gold-rate-chip"
                type="button"
                title="Current 24K gold rate"
                onClick={() => openView('gold-catalogue')}
              >
                <BadgeIndianRupee size={14} />
                <span>24K</span>
                <b>{goldMoney(goldRate)}/g</b>
              </button>
            )}
            <div className="profile-avatar">A</div>
          </div>
        </header>
        <div className="content">
          <section className="intro">
            <div>
              <div className="eyebrow"><i /> {eyebrow}</div>
              <h1>{title}</h1>
              <p>{viewBlurb[view]}</p>
            </div>
          </section>
          {view === 'pincode-stock' && <FlipkartPincodeStockPanel />}
          {view === 'gold-catalogue' && <GoldCataloguePanel />}
          {view === 'availability' && <AvailabilityProbePage />}
          {view === 'deal-finder' && <SupercoinDealFinderPanel />}
        </div>
      </main>
    </div>
  );
}
