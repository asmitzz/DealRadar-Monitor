import { randomBytes } from 'node:crypto';
import type { StockPin } from './manual-supercoin-notify';
import { cleanManualSupercoinTitle } from './manual-supercoin-notify';

/** Compact inline Tapworthy mark (lock + tap) — volt green on navy. */
const TAPWORTHY_MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="36" height="36" aria-hidden="true"><circle cx="64" cy="64" r="62" fill="#0B0D17"/><circle cx="64" cy="64" r="58" fill="none" stroke="#C6FF00" stroke-width="3.5"/><rect x="50" y="58" width="32" height="28" rx="6" fill="#C6FF00"/><rect x="47" y="55" width="32" height="28" rx="6" fill="#fff"/><path d="M55 55v-8a9 9 0 0 1 18 0v8" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round"/><path d="M58 64l10 8 4-14-7 3z" fill="#0B0D17"/><path d="M68 62l2-5M71 64l4-3M72 68l5 0M70 71l3 4M66 72l0 5" stroke="#0B0D17" stroke-width="1.6" stroke-linecap="round"/></svg>`;

/** Short nanoid-style name — no Flipkart PID in the Telegram filename. */
export function manualSupercoinPinsHtmlFilename() {
  return `locations-${randomBytes(9).toString('base64url')}.html`;
}

/**
 * Self-contained locations page: compact pin rows + client filter.
 * Theme: Tapworthy navy + volt green. Kept small for Telegram docs.
 */
export function buildManualSupercoinPinsFilterHtml(input: {
  productId: string;
  label: string;
  title: string | null;
  seller: string | null;
  pins: StockPin[];
}) {
  const name = cleanManualSupercoinTitle(input.title, input.label);
  // Short tuple rows: [pincode, place, seller, price, delivery]
  const rows = input.pins.map(pin => [
    pin.pincode,
    pin.place || '',
    pin.seller || '',
    pin.price,
    pin.delivery || '',
  ]);
  const dataJson = JSON.stringify({
    t: name,
    s: input.seller,
    p: rows,
  }).replace(/</g, '\\u003c');

  const sellerChip = input.seller
    ? `<span>Seller · ${escapeHtmlText(input.seller)}</span>`
    : '';

  // Intentionally minified chrome — pin JSON dominates size.
  return `<!DOCTYPE html>
<html lang="en-IN"><head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"/>
<meta name="theme-color" content="#0B0D17"/>
<title>${escapeHtmlText(name)} · Tapworthy</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100dvh;font:15px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#e8eadf;background:#0B0D17}
.shell{max-width:860px;margin:0 auto;padding:16px 12px calc(24px + env(safe-area-inset-bottom,0px))}
.brand{display:flex;align-items:center;gap:10px;margin:0 0 14px}
.brand b{display:block;font:800 16px/1.1 system-ui;letter-spacing:-.3px;color:#fff}
.brand small{display:block;margin-top:2px;font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:#8b9278}
.hero{background:linear-gradient(160deg,#141722,#0f121c 70%);border:1px solid #243018;border-radius:16px;padding:16px 14px;margin:0 0 12px}
.k{margin:0 0 8px;font:800 10px/1 system-ui;letter-spacing:.16em;text-transform:uppercase;color:#C6FF00}
h1{margin:0 0 10px;font:800 clamp(1.1rem,4vw,1.4rem)/1.25 system-ui;letter-spacing:-.4px;color:#fff}
.meta{display:flex;flex-wrap:wrap;gap:7px;margin:0}
.meta span{font-size:12px;color:#c9d0b4;background:#151a10;border:1px solid #2a3418;border-radius:999px;padding:5px 9px}
.sw{position:sticky;top:0;z-index:5;padding:8px 0;background:linear-gradient(#0B0D17 60%,transparent)}
.s{display:flex;align-items:center;gap:8px;background:#12151f;border:1px solid #2f3a1c;border-radius:12px;padding:11px 12px}
.s input{flex:1;min-width:0;border:0;outline:0;background:0;color:#fff;font:inherit;font-size:16px}
.s input::placeholder{color:#7d846c}
#c{margin:0 0 8px;color:#8b9278;font-size:12px}
.panel{background:#12151f;border:1px solid #243018;border-radius:16px;overflow:hidden}
table{width:100%;border-collapse:collapse}
th,td{padding:11px 12px;text-align:left;vertical-align:top}
th{position:sticky;top:0;font:800 10px/1 system-ui;letter-spacing:.08em;text-transform:uppercase;color:#8b9278;background:#151a10;border-bottom:1px solid #243018}
td{border-bottom:1px solid #1a1f14;font-size:13px;color:#d7dcc8}
tr:last-child td{border-bottom:0}
.pin{font-variant-numeric:tabular-nums;font-weight:700;color:#C6FF00}
.pr{font-weight:700;white-space:nowrap;color:#fff}
.cards{display:none}
.card{padding:13px 12px;border-bottom:1px solid #1a1f14}
.card:last-child{border-bottom:0}
.ct{display:flex;justify-content:space-between;gap:8px;align-items:baseline;margin:0 0 5px}
.ct b{font:800 16px/1.1 system-ui;color:#C6FF00}
.ct span{font-weight:700;color:#fff}
.cc{font-weight:600;color:#eef2e0;margin:0 0 4px}
.cs{display:flex;flex-wrap:wrap;gap:6px 10px;color:#8b9278;font-size:12px}
#e{padding:32px 14px;text-align:center;color:#8b9278}
.foot{margin:14px 0 0;text-align:center;color:#5f6650;font-size:11px}
@media(max-width:720px){table{display:none}.cards{display:block}}
</style>
</head>
<body>
<div class="shell">
<header class="brand">${TAPWORTHY_MARK_SVG}<div><b>Tapworthy</b><small>Worth you tap</small></div></header>
<section class="hero"><p class="k">Delivery locations</p><h1>${escapeHtmlText(name)}</h1><p class="meta"><span>${input.pins.length} location${input.pins.length === 1 ? '' : 's'}</span>${sellerChip}</p></section>
<div class="sw"><label class="s"><span aria-hidden="true">⌕</span><input id="q" type="search" placeholder="Search pincode, city, seller…" autocomplete="off" spellcheck="false" enterkeyhint="search" aria-label="Filter locations"/></label></div>
<p id="c"></p>
<div class="panel"><table><thead><tr><th>Pincode</th><th>City</th><th>Seller</th><th>Price</th><th>Delivery</th></tr></thead><tbody id="r"></tbody></table><div class="cards" id="m"></div><div id="e" hidden>No locations match. Try another pincode or city.</div></div>
<p class="foot">Tapworthy</p>
</div>
<script>
const D=${dataJson};
const R=document.getElementById('r'),M=document.getElementById('m'),E=document.getElementById('e'),C=document.getElementById('c'),Q=document.getElementById('q');
const inr=n=>typeof n==='number'&&isFinite(n)?new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR',maximumFractionDigits:0}).format(n):'—';
function draw(v){
  const q=(v||'').trim().toLowerCase();
  const rows=!q?D.p:D.p.filter(x=>[x[0],x[1],x[2],x[4],x[3]==null?'':''+x[3]].join(' ').toLowerCase().includes(q));
  C.textContent=q?rows.length+' of '+D.p.length+' match “'+v.trim()+'”':rows.length+' location'+(rows.length===1?'':'s');
  R.replaceChildren();M.replaceChildren();E.hidden=rows.length>0;
  for(const x of rows){
    const tr=document.createElement('tr');
    for(const [t,cl] of [[x[0],'pin'],[x[1]||'—',''],[x[2]||'—',''],[inr(x[3]),'pr'],[x[4]||'—','']]){
      const td=document.createElement('td');if(cl)td.className=cl;td.textContent=t;tr.appendChild(td);
    }
    R.appendChild(tr);
    const a=document.createElement('article');a.className='card';
    a.innerHTML='<div class="ct"><b></b><span></span></div><div class="cc"></div><div class="cs"></div>';
    a.querySelector('b').textContent=x[0];
    a.querySelector('span').textContent=inr(x[3]);
    a.querySelector('.cc').textContent=x[1]||'Unknown city';
    const cs=a.querySelector('.cs');
    if(x[2]){const s=document.createElement('span');s.textContent=x[2];cs.appendChild(s)}
    if(x[4]){const d=document.createElement('span');d.textContent=x[4];cs.appendChild(d)}
    M.appendChild(a);
  }
}
Q.addEventListener('input',()=>draw(Q.value));draw('');Q.focus();
</script>
</body></html>`;
}

function escapeHtmlText(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}
