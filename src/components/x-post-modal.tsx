'use client';

import { useEffect, useState } from 'react';
import { Check, Copy, Loader2, Sparkles, X } from 'lucide-react';
import { buildAvailabilityPost, xWeightedLength, X_LIMIT } from '@/lib/x-thread-copy';

type Deliverable = { pincode: string; place: string; delivery: string | null };

type Report = {
  title: string | null;
  seller: string | null;
  price: number | null;
  checked: number;
  deliverableCount: number;
  deliverable: Deliverable[];
};

const money = (value: number) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(value);

export default function XPostModal({ report, productUrl, onClose }: { report: Report; productUrl: string; onClose: () => void }) {
  const [hook, setHook] = useState('');
  const [availability, setAvailability] = useState(() => buildAvailabilityPost(report.deliverable, report.checked));
  const [writing, setWriting] = useState(true);
  const [note, setNote] = useState('Writing a hook from this delivery check.');
  const [copied, setCopied] = useState<'hook' | 'availability' | null>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    const controller = new AbortController();
    const write = async () => {
      setWriting(true);
      setHook('');
      setNote('Preparing the product link.');
      let link = productUrl;
      try {
        const converted = await fetch('/api/affiliate/convert', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: productUrl }),
          signal: controller.signal,
        });
        const convertedBody = await converted.json() as { affiliateUrl?: string };
        if (converted.ok && convertedBody.affiliateUrl) link = convertedBody.affiliateUrl;
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return;
      }
      if (controller.signal.aborted) return;
      setNote('Writing the hook.');
      try {
        const response = await fetch('/api/ai/x-thread', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            title: report.title,
            price: report.price,
            seller: report.seller,
            productUrl: link,
            checked: report.checked,
            deliverable: report.deliverable.map(row => ({ pincode: row.pincode, place: row.place, delivery: row.delivery })),
          }),
        });
        const body = await response.json() as { hook?: string; note?: string | null; error?: string };
        if (!response.ok || !body.hook) throw new Error(body.error ?? 'Could not write the hook');
        setHook(body.hook);
        setNote(body.note || 'Post the hook first, then reply with the availability.');
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return;
        setNote(error instanceof Error ? error.message : 'Could not write the hook');
      } finally {
        if (!controller.signal.aborted) setWriting(false);
      }
    };
    void write();
    return () => controller.abort();
  }, [productUrl, report]);

  const copy = async (kind: 'hook' | 'availability') => {
    const text = kind === 'hook' ? hook : availability;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(kind);
      window.setTimeout(() => setCopied(current => current === kind ? null : current), 1500);
    } catch {
      setNote('Copy was blocked by the browser. Select the text and copy it manually.');
    }
  };

  const hookLength = xWeightedLength(hook);
  const availabilityLength = xWeightedLength(availability);

  return <div className="backdrop" onMouseDown={onClose}>
    <div className="modal x-post-modal" role="dialog" aria-modal="true" aria-labelledby="x-post-title" onMouseDown={event => event.stopPropagation()}>
      <div className="modal-head">
        <div>
          <b id="x-post-title">X thread</b>
          <p>The hook is the post people stop for. The reply is where it actually delivers.</p>
        </div>
        <button className="icon-btn" type="button" onClick={onClose} aria-label="Close"><X size={16}/></button>
      </div>
      <div className="x-post-details">
        <div><small>Product</small><strong>{report.title || 'Flipkart product'}</strong></div>
        <div><small>Price</small><strong>{report.price != null ? money(report.price) : '—'}</strong></div>
        <div><small>Delivers to</small><strong>{report.deliverableCount} city pincodes</strong></div>
      </div>
      <section className="x-post-thread">
        <header>
          <span>1 · Hook</span>
          <button className="btn secondary" type="button" disabled={writing || !hook} onClick={() => void copy('hook')}>{copied === 'hook' ? <Check size={14}/> : <Copy size={14}/>}{copied === 'hook' ? 'Copied' : 'Copy hook'}</button>
        </header>
        {writing ? <div className="x-post-writing" role="status"><Loader2 size={16} className="spin"/><span>{note}</span></div> : <textarea value={hook} onChange={event => setHook(event.target.value)} aria-label="Hook post"/>}
        <small className={hook && hookLength > X_LIMIT ? 'over' : ''}>{hook ? `${hookLength}/${X_LIMIT}` : 'X counts the link as 23 characters'}</small>
      </section>
      <section className="x-post-thread">
        <header>
          <span>2 · Availability</span>
          <button className="btn secondary" type="button" onClick={() => void copy('availability')}>{copied === 'availability' ? <Check size={14}/> : <Copy size={14}/>}{copied === 'availability' ? 'Copied' : 'Copy reply'}</button>
        </header>
        <textarea value={availability} onChange={event => setAvailability(event.target.value)} aria-label="Availability reply"/>
        <small className={availabilityLength > X_LIMIT ? 'over' : ''}>{availabilityLength}/{X_LIMIT}</small>
      </section>
      <p className="x-post-note"><Sparkles size={13}/>{writing ? 'The hook uses the price and the cities from this check. Nothing else is added.' : note}</p>
    </div>
  </div>;
}
