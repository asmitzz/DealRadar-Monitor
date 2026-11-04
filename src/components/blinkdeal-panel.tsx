'use client';
import { useEffect, useState } from 'react';
import { Activity, AlertTriangle, CheckCircle2, ExternalLink, RefreshCw, TimerReset } from 'lucide-react';

type Dashboard = {
  generatedAt:string;
  state?: { status:'inactive'|'active'|'error';couponCodes:string[];lastCheckedAt:string|null;lastSuccessfulCheckAt:string|null;lastActivationAt:string|null;workerHeartbeatAt:string|null;consecutiveFailures:number;lastError:string|null };
  products: Array<{productId:number;productName:string;brand:string|null;productUrl:string;weightGrams:number|null;purityLabel:string|null;sellingPrice:number;couponPrice:number;couponCode:string;couponPercent:number|null;available:boolean|null;inventoryCount:number|null;effectivePricePerFineGram:number|null}>;
  events:Array<{id:number;eventType:string;detectedAt:string;couponCodes:string[];detectionLatencyMs:number|null;message:string}>;
  checks:Array<{checkedAt:string;status:string;httpStatus:number|null;durationMs:number;eligibleProductCount:number;errorMessage:string|null}>;
};
const time=(value:string|null|undefined)=>value?new Date(value).toLocaleString('en-IN',{timeZone:'Asia/Kolkata'}):'Never';
const money=(value:number|null)=>value==null?'Unknown':`₹${Math.round(value).toLocaleString('en-IN')}`;
export default function BlinkDealPanel(){
 const [data,setData]=useState<Dashboard|null>(null);const [error,setError]=useState('');const [open,setOpen]=useState(false);
 const load=async()=>{try{const response=await fetch('/api/blinkdeal',{cache:'no-store'});if(!response.ok)throw new Error('BLINKDEAL database migration is pending.');setData(await response.json());setError('');}catch(caught){setError(caught instanceof Error?caught.message:'Could not load BLINKDEAL status');}};
 useEffect(()=>{const initial=window.setTimeout(()=>void load(),0);const timer=window.setInterval(()=>void load(),15_000);return()=>{window.clearTimeout(initial);window.clearInterval(timer);};},[]);
 const state=data?.state;const active=state?.status==='active';const needsAttention=(state?.consecutiveFailures??0)>0;
 const healthy=Boolean(state?.workerHeartbeatAt&&data?.generatedAt&&Date.parse(data.generatedAt)-Date.parse(state.workerHeartbeatAt)<180_000);
 return <section className={'blink-panel '+(active?'live':needsAttention?'error':'')}>
  <div className="blink-summary"><div className="blink-icon">{active||needsAttention?<AlertTriangle size={19}/>:<TimerReset size={19}/>}</div><div><small>MYNTRA GOLD MONITOR</small><h2>{active?'BLINKDEAL is live':needsAttention?'Monitor needs attention':'BLINKDEAL inactive'}</h2><p>{active?`Detected ${state?.couponCodes.join(', ')} on ${data?.products.length??0} public listings.`:'Monitoring Myntra’s public gold catalogue and anonymous-cart coupon metadata.'}</p></div><div className="blink-actions"><span className={'worker-health '+(healthy?'healthy':'stale')}><i/>{healthy?'Worker healthy':'Worker offline/stale'}</span><button className="btn secondary" onClick={()=>setOpen(!open)}>{open?'Hide details':'View monitor'}</button><button className="icon-btn" onClick={()=>void load()} aria-label="Refresh BLINKDEAL"><RefreshCw size={16}/></button></div></div>
  {error&&<div className="blink-error">{error} Run <code>npm run db:migrate</code>.</div>}
  {open&&data&&<div className="blink-details"><div className="blink-metrics"><div><small>LAST SUCCESS</small><b>{time(state?.lastSuccessfulCheckAt)}</b></div><div><small>LAST ACTIVATION</small><b>{time(state?.lastActivationAt)}</b></div><div><small>FAILURES</small><b>{state?.consecutiveFailures??0}</b></div><div><small>LATEST LATENCY</small><b>{data.events[0]?.detectionLatencyMs==null?'Unknown upper bound':`${Math.ceil(data.events[0].detectionLatencyMs!/1000)}s max`}</b></div></div>
   {state?.lastError&&<div className="blink-error"><AlertTriangle size={14}/>{state.lastError}</div>}
   <div className="blink-grid"><div><h3>Best eligible gold value</h3>{data.products.length?data.products.slice(0,8).map((product,index)=><a className="blink-product" href={product.productUrl} target="_blank" rel="noreferrer" key={product.productId}><span>{index+1}</span><div><b>{product.productName}</b><small>{product.weightGrams??'?'}g · {product.purityLabel??'Purity unknown'} · {product.available===false?'Unavailable':product.available===true?`${product.inventoryCount??'In'} stock`:'Stock unknown'}</small></div><div><b>{money(product.effectivePricePerFineGram)}/fine g</b><small>{money(product.couponPrice)} with {product.couponCode}{product.couponPercent!=null?` · ${product.couponPercent}%`:''}</small></div><ExternalLink size={13}/></a>):<p className="blink-empty">No BLINKDEAL-eligible products in the current public listing payload.</p>}</div><div><h3>Coupon history & checks</h3>{data.events.slice(0,6).map(event=><div className="blink-event" key={event.id}><CheckCircle2 size={13}/><div><b>{event.message}</b><small>{time(event.detectedAt)}</small></div></div>)}{!data.events.length&&<p className="blink-empty">No activation or change event recorded yet.</p>}<h3>Recent health</h3>{data.checks.slice(0,5).map((check,index)=><div className="blink-check" key={check.checkedAt+index}><Activity size={12}/><span>{check.status} · {check.durationMs}ms · {check.eligibleProductCount} eligible</span><small>{time(check.checkedAt)}</small></div>)}</div></div>
   <p className="blink-caveat">Signals: Myntra’s public catalogue plus its anonymous-cart coupon response. No account login is required, but the cart endpoint may still depend on an anonymous browser session. Always verify coupon eligibility and the final payable price before purchase.</p>
  </div>}
 </section>;
}
