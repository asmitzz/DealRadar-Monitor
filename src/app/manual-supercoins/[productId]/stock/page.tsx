import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import {
  cleanManualSupercoinTitle,
  type StockPin,
} from '@/lib/manual-supercoin-notify';
import { ManualSupercoinStockTable } from '@/components/manual-supercoin-stock-table';
import {
  buyUrlForManualSupercoinWatch,
  getManualSupercoinAffiliateProvider,
  getManualSupercoinWatch,
} from '@/lib/manual-supercoin-watches';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type PageProps = {
  params: Promise<{ productId: string }>;
};

function parsePins(value: unknown): StockPin[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(row => {
      if (!row || typeof row !== 'object') return null;
      const pin = row as Record<string, unknown>;
      const pincode = typeof pin.pincode === 'string' ? pin.pincode : null;
      if (!pincode) return null;
      return {
        pincode,
        place: typeof pin.place === 'string' ? pin.place : '',
        seller: typeof pin.seller === 'string' ? pin.seller : null,
        price: typeof pin.price === 'number' ? pin.price : null,
        delivery: typeof pin.delivery === 'string' ? pin.delivery : null,
      } satisfies StockPin;
    })
    .filter((row): row is StockPin => Boolean(row));
}

function money(value: number) {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(value);
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { productId } = await params;
  const watch = await getManualSupercoinWatch(productId);
  if (!watch) return { title: 'Locations · Tapworthy' };
  const title = cleanManualSupercoinTitle(watch.title, watch.label);
  return { title: `${title} · Locations · Tapworthy` };
}

export default async function ManualSupercoinStockPage({ params }: PageProps) {
  const { productId } = await params;
  if (!/^[A-Z0-9]{16}$/i.test(productId)) notFound();

  const watch = await getManualSupercoinWatch(productId);
  if (!watch || !watch.active) notFound();

  const pins = parsePins(watch.stockPins);
  const title = cleanManualSupercoinTitle(watch.title, watch.label);
  const preferred = await getManualSupercoinAffiliateProvider();
  const buyUrl = buyUrlForManualSupercoinWatch(watch, preferred);
  const checkedAt = watch.stockCheckedAt
    ? new Date(watch.stockCheckedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
    : null;

  return (
    <main className="msc-stock-page">
      <header className="msc-stock-brand" aria-label="Tapworthy">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className="msc-stock-brand-mark" src="/tapworthy-mark.svg" alt="" width={38} height={38} />
        <div>
          <b>Tapworthy</b>
          <small>Worth you tap</small>
        </div>
      </header>

      <header className="msc-stock-hero">
        <p className="msc-stock-kicker">Delivery locations</p>
        <h1>{title}</h1>
        <p className="msc-stock-meta">
          {watch.brand && !/^#[0-9A-Fa-f]{3,8}$/.test(watch.brand) ? <span>{watch.brand}</span> : null}
          {watch.seller ? <span>Seller · {watch.seller}</span> : null}
          <span>{pins.length} location{pins.length === 1 ? '' : 's'}</span>
        </p>
        <div className="msc-stock-facts">
          {watch.price != null ? <div><small>Price</small><strong>{money(watch.price)}</strong></div> : null}
          {watch.coinAmount != null ? (
            <div>
              <small>SuperCoins back</small>
              <strong>
                {money(watch.coinAmount)}
                {watch.supercoinPercentage != null ? ` (${watch.supercoinPercentage}%)` : ''}
              </strong>
            </div>
          ) : null}
          <div><small>Locations</small><strong>{pins.length}</strong></div>
        </div>
        <div className="msc-stock-actions">
          {buyUrl ? <a className="btn primary" href={buyUrl} target="_blank" rel="noreferrer">Buy on Flipkart</a> : null}
          {checkedAt ? <span className="msc-stock-checked">Checked {checkedAt}</span> : null}
        </div>
      </header>

      {pins.length === 0 ? (
        <section className="msc-stock-empty">
          <b>No matching locations saved yet</b>
          <p>Run a Manual SuperCoins scan after stock is found for this watch.</p>
        </section>
      ) : (
        <ManualSupercoinStockTable pins={pins} />
      )}

      <p className="msc-stock-foot">Tapworthy · SuperCoin deal locations</p>
    </main>
  );
}
