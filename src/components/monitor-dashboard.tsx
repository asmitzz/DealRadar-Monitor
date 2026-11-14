'use client';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import Image from 'next/image';
import { Activity, ArrowDownUp, ArrowUpRight, BadgeIndianRupee, Check, CheckCircle2, ChevronDown, Clock3, Coins, Copy, ExternalLink, Heart, Link2, MapPin, Menu, MessageCircle, MoreHorizontal, Plus, Radio, Radar, RefreshCw, ScanLine, Search, Send, ShieldCheck, SlidersHorizontal, Sparkles, Tag, X, XCircle, Eye } from 'lucide-react';
import type { Category, MonitoredPost, MonitoredSource, ReviewStatus } from '@/lib/types';
import { createDealDraft, type DealTemplate } from '@/lib/deal-draft';
import { calculateTapworthyScore, calculatePostPotential, emptyVerification, tapworthyModes, verificationLabels, type DraftVerification, type PostEvidence, type TapworthyContentMode, type VerificationKey } from '@/lib/tapworthy';
import { detectMarketplace, marketplacesForLinks } from '@/lib/marketplace';
import { AvailabilityProbePage } from '@/components/availability-probe-panel';
import GoldCataloguePanel from '@/components/gold-catalogue-panel';
import FlipkartPincodeStockPanel from '@/components/flipkart-pincode-stock-panel';
import ManualSupercoinsPanel from '@/components/manual-supercoins-panel';
import TargetSupercoinsPanel from '@/components/target-supercoins-panel';

type View = 'feed' | 'sources' | 'shortlist' | 'assured-supercoins' | 'manual-supercoins' | 'pincode-stock' | 'gold-catalogue' | 'availability';
const VIEWS: View[] = ['feed', 'sources', 'shortlist', 'assured-supercoins', 'manual-supercoins', 'pincode-stock', 'gold-catalogue', 'availability'];
const VIEW_KEY = 'dealradar-view';
const GOLD_RATE_CACHE_KEY = 'dealradar-gold-market-rate';
const GOLD_RATE_POLL_MS = 5 * 60 * 1000;
type FilterCategory = 'All' | 'Fashion' | 'Beauty' | 'Skincare' | 'Footwear' | 'Accessories';
const cats: FilterCategory[] = ['All','Fashion','Beauty','Skincare','Footwear','Accessories'];
const statusText: Record<ReviewStatus,string> = {new:'New',shortlisted:'Approved',rejected:'Rejected'};
const tagClass: Record<string,string> = {Fashion:'tag-fashion',Beauty:'tag-beauty',Skincare:'tag-skin',Footwear:'tag-footwear',Accessories:'tag-accessory',Other:'tag-other'};
const RENDER_ANCHOR = Date.now();
const ago = (date:string) => { const mins=Math.max(0,Math.floor((Date.now()-new Date(date).getTime())/60000)); return mins<1?'Just now':mins<60?mins+'m ago':mins<1440?Math.floor(mins/60)+'h ago':Math.floor(mins/1440)+'d ago'; };
const goldMoney = (value: number) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(value);
const readCachedGoldRate = () => {
  if (typeof window === 'undefined') return null;
  const value = Number(window.localStorage.getItem(GOLD_RATE_CACHE_KEY));
  return Number.isFinite(value) && value > 0 ? value : null;
};

export default function MonitorDashboard() {
 const [sources,setSources]=useState<MonitoredSource[]>([]);
 const [posts,setPosts]=useState<MonitoredPost[]>([]);
 const [filteredPostTotal,setFilteredPostTotal]=useState(0);
 const [allPostTotal,setAllPostTotal]=useState(0);
 const [approvedTotal,setApprovedTotal]=useState(0);
 const [hasMore,setHasMore]=useState(false);
 const [nextCursor,setNextCursor]=useState<{createdAt:string;id:string}|null>(null);
 const [loadingMore,setLoadingMore]=useState(false);
 const loadRequest=useRef(0);
 const feedEnd=useRef<HTMLDivElement|null>(null);
 const [dataError,setDataError]=useState('');
 const [view,setView]=useState<View>('feed');
 const openView=(next:View)=>{setView(next);setMobileNav(false);window.localStorage.setItem(VIEW_KEY,next);};
 const [category,setCategory]=useState<FilterCategory>('All');
 const [status,setStatus]=useState<'All'|ReviewStatus>('All');
 const [sourceFilter,setSourceFilter]=useState('All');
 const [query,setQuery]=useState('');
 const [filters,setFilters]=useState(false);
 const [importOpen,setImportOpen]=useState(false);
 const [sourceOpen,setSourceOpen]=useState(false);
 const [url,setUrl]=useState('');
 const [notes,setNotes]=useState('');
 const [handle,setHandle]=useState('');
 const [sourceCategory,setSourceCategory]=useState<Category|'Mixed'>('Fashion');
 const [toast,setToast]=useState('');
 const [mobileNav,setMobileNav]=useState(false);
 const [draftPost,setDraftPost]=useState<MonitoredPost|null>(null);
 const [goldRate,setGoldRate]=useState<number|null>(null);
 useLayoutEffect(()=>{const saved=window.localStorage.getItem(VIEW_KEY);if(saved&&(VIEWS as string[]).includes(saved))setView(saved as View);const cached=readCachedGoldRate();if(cached!=null)setGoldRate(cached);},[]);
 useEffect(()=>{
  // Skip gold-deals traffic on Manual SuperCoins / pincode / assured tabs (chip uses cache).
  if(view!=='gold-catalogue'&&view!=='feed'&&view!=='shortlist')return;
  const controller=new AbortController();
  const loadGoldRate=async()=>{
   try{
    const response=await fetch('/api/gold-deals?limit=1&sort=rate&order=asc',{cache:'no-store',signal:controller.signal});
    const body=await response.json() as {reference?:{goldPerPureGram?:number|null}|null};
    const rate=body.reference?.goldPerPureGram;
    if(!response.ok||typeof rate!=='number'||!(rate>0))return;
    const rounded=Math.round(rate);
    window.localStorage.setItem(GOLD_RATE_CACHE_KEY,String(rounded));
    setGoldRate(rounded);
   }catch{
    // Keep the last cached market rate if the GoldDeal feed is temporarily down.
   }
  };
  void loadGoldRate();
  const poll=window.setInterval(()=>{void loadGoldRate();},GOLD_RATE_POLL_MS);
  return()=>{window.clearInterval(poll);controller.abort();};
 },[view]);
 const sourceFromApi=(source:Record<string,unknown>):MonitoredSource=>({id:String(source.id),handle:String(source.username),name:String(source.displayName),category:source.category as Category|'Mixed',platform:'X',active:Boolean(source.isActive),lastChecked:source.lastSuccessfulPollAt?String(source.lastSuccessfulPollAt):'Not connected',postsToday:Number(source.postsToday??0),avatarColor:'#e5e7eb'});
 const postFromApi=(post:Record<string,unknown>):MonitoredPost=>({id:String(post.id),sourceId:String(post.sourceId??`manual-${post.sourceHandle}`),sourceHandle:String(post.sourceHandle),sourceName:String(post.sourceName),text:String(post.text),url:String(post.url),createdAt:String(post.createdAt),category:post.category as Category,likes:Number(post.likes),reposts:Number(post.reposts),replies:Number(post.replies),productLinks:Array.isArray(post.productLinks)?post.productLinks.map(String):[],status:post.status as ReviewStatus,isDemo:Boolean(post.isDemo)});
 const postParams=useCallback((cursor?:{createdAt:string;id:string})=>{const params=new URLSearchParams({limit:'50'});if(category!=='All')params.set('category',category);if(status!=='All')params.set('status',status);if(sourceFilter!=='All')params.set('sourceId',sourceFilter);if(query.trim())params.set('query',query.trim());if(cursor){params.set('cursorCreatedAt',cursor.createdAt);params.set('cursorId',cursor.id);}return params;},[category,status,sourceFilter,query]);
 const loadData=useCallback(async()=>{const request=++loadRequest.current;try{const [sourceResponse,postResponse]=await Promise.all([fetch('/api/sources'),fetch('/api/posts?'+postParams())]);if(!sourceResponse.ok||!postResponse.ok)throw new Error('Database is not ready. Start PostgreSQL and run the migrations.');const sourceData=await sourceResponse.json() as {sources:Record<string,unknown>[]};const postData=await postResponse.json() as {posts:Record<string,unknown>[];total:number|null;allTotal:number;approvedTotal:number;hasMore:boolean;nextCursor:{createdAt:string;id:string}|null};if(request!==loadRequest.current)return;setSources(sourceData.sources.map(sourceFromApi));setPosts(postData.posts.map(postFromApi));setFilteredPostTotal(postData.total??postData.posts.length);setAllPostTotal(postData.allTotal);setApprovedTotal(postData.approvedTotal);setHasMore(postData.hasMore);setNextCursor(postData.nextCursor);setDataError('');}catch(error){if(request===loadRequest.current)setDataError(error instanceof Error?error.message:'Could not load data');}},[postParams]);
 const loadMore=useCallback(async()=>{if(!hasMore||!nextCursor||loadingMore)return;setLoadingMore(true);try{const response=await fetch('/api/posts?'+postParams(nextCursor));if(!response.ok)throw new Error('Could not load more posts');const data=await response.json() as {posts:Record<string,unknown>[];hasMore:boolean;nextCursor:{createdAt:string;id:string}|null};const incoming=data.posts.map(postFromApi);setPosts(current=>{const seen=new Set(current.map(post=>post.id));return [...current,...incoming.filter(post=>!seen.has(post.id))];});setHasMore(data.hasMore);setNextCursor(data.nextCursor);}catch(error){setDataError(error instanceof Error?error.message:'Could not load more posts');}finally{setLoadingMore(false);}},[hasMore,nextCursor,loadingMore,postParams]);
 useEffect(()=>{
  if(view!=='feed'&&view!=='shortlist'&&view!=='sources')return;
  const timer=window.setTimeout(()=>{void loadData();},query.trim()?300:0);
  return()=>window.clearTimeout(timer);
 },[loadData,query,view]);
 useEffect(()=>{const node=feedEnd.current;if(!node||!hasMore||view==='sources')return;const observer=new IntersectionObserver(entries=>{if(entries[0]?.isIntersecting)void loadMore();},{rootMargin:'500px'});observer.observe(node);return()=>observer.disconnect();},[hasMore,loadMore,view]);
 const active=sources.filter(s=>s.active).length;
 const visible=useMemo(()=>[...posts].sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt)),[posts]);
 const notify=(msg:string)=>{setToast(msg);window.setTimeout(()=>setToast(''),2600);};
 const changeStatus=async(id:string,next:ReviewStatus)=>{try{const previous=posts.find(post=>post.id===id)?.status;const response=await fetch(`/api/posts/${id}/review`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({status:next})});if(!response.ok)throw new Error('Could not save review');setPosts(curr=>curr.map(p=>p.id===id?{...p,status:next}:p));if(previous!=='shortlisted'&&next==='shortlisted')setApprovedTotal(current=>current+1);if(previous==='shortlisted'&&next!=='shortlisted')setApprovedTotal(current=>Math.max(0,current-1));notify(next==='shortlisted'?'Post approved':next==='rejected'?'Post rejected':'Moved back to new');}catch(error){notify(error instanceof Error?error.message:'Could not save review');}};
 const addPost=async(e:FormEvent<HTMLFormElement>)=>{e.preventDefault();try{const response=await fetch('/api/posts/import',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url,notes})});if(!response.ok){const body=await response.json() as {error?:string};throw new Error(body.error??'Could not import post');}setUrl('');setNotes('');setImportOpen(false);openView('feed');setStatus('All');setCategory('All');await loadData();notify('Post saved to the database.');}catch(error){notify(error instanceof Error?error.message:'Could not import URL');}};
 const addSource=async(e:FormEvent<HTMLFormElement>)=>{e.preventDefault();const h=handle.trim().replace(/^@/,'');if(!/^[A-Za-z0-9_]{1,15}$/.test(h)){notify('Enter a valid X username');return;}try{const response=await fetch('/api/sources',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:h,category:sourceCategory,isActive:false})});if(!response.ok){const body=await response.json() as {error?:string};throw new Error(body.error??'Could not save source');}setHandle('');setSourceOpen(false);await loadData();notify('Source saved paused. Enable it when Agent Reach is configured.');}catch(error){notify(error instanceof Error?error.message:'Could not save source');}};
 const toggleSource=async(id:string)=>{const source=sources.find(item=>item.id===id);if(!source)return;try{const response=await fetch(`/api/sources/${id}`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({isActive:!source.active})});if(!response.ok)throw new Error('Could not update source');setSources(current=>current.map(item=>item.id===id?{...item,active:!item.active}:item));notify(!source.active?'Source resumed':'Source paused');}catch(error){notify(error instanceof Error?error.message:'Could not update source');}};
 const copy=(text:string)=>{void navigator.clipboard?.writeText(text).then(()=>notify('Original URL copied')).catch(()=>notify('Clipboard unavailable'));};
 const title=view==='feed'?'Post feed':view==='sources'?'Monitored sources':view==='assured-supercoins'?'Assured SuperCoins':view==='manual-supercoins'?'Manual SuperCoins':view==='pincode-stock'?'Pincode stock':view==='gold-catalogue'?'Gold catalogue':view==='availability'?'Availability':'Approved posts';
 return <div className="app-shell">
  <aside className={'sidebar '+(mobileNav?'sidebar-open':'')}>
   <div className="brand"><div className="brand-mark"><Radar size={20}/></div><div><b>DealRadar</b><small>MONITOR</small></div></div>
   <div className="nav-label">WORKSPACE</div><nav>
    <button className={view==='feed'?'nav-link active':'nav-link'} onClick={()=>{openView('feed');setStatus('All');}}><Activity size={17}/>Post feed<span>{allPostTotal}</span></button>
    <button className={view==='shortlist'?'nav-link active':'nav-link'} onClick={()=>{openView('shortlist');setStatus('shortlisted');}}><CheckCircle2 size={17}/>Approved<span>{approvedTotal}</span></button>
    <button className={view==='sources'?'nav-link active':'nav-link'} onClick={()=>openView('sources')}><Radio size={17}/>Sources<span>{sources.length}</span></button>
    <button className={view==='assured-supercoins'?'nav-link active':'nav-link'} onClick={()=>openView('assured-supercoins')}><Coins size={17}/>Assured SuperCoins</button>
    <button className={view==='manual-supercoins'?'nav-link active':'nav-link'} onClick={()=>openView('manual-supercoins')}><Sparkles size={17}/>Manual SuperCoins</button>
    <button className={view==='pincode-stock'?'nav-link active':'nav-link'} onClick={()=>openView('pincode-stock')}><MapPin size={17}/>Pincode stock</button>
    <button className={view==='gold-catalogue'?'nav-link active':'nav-link'} onClick={()=>openView('gold-catalogue')}><BadgeIndianRupee size={17}/>Gold catalogue</button>
    <button className={view==='availability'?'nav-link active':'nav-link'} onClick={()=>openView('availability')}><ScanLine size={17}/>Availability</button>
   </nav>
  </aside>
  <main className="main-area">
   <header className="topbar"><button className="mobile-menu icon-btn" onClick={()=>setMobileNav(!mobileNav)}><Menu size={19}/></button><div className="crumb"><span>Workspace</span><i>/</i><b>{title}</b></div><div className="top-actions">{goldRate!=null&&<button className="gold-rate-chip" type="button" title="Current 24K gold rate" onClick={()=>openView('gold-catalogue')}><BadgeIndianRupee size={14}/><span>24K</span><b>{goldMoney(goldRate)}/g</b></button>}<div className="profile-avatar">A</div></div></header>
   <div className="content">
    <section className="intro"><div><div className="eyebrow"> <i/> {view==='assured-supercoins'||view==='manual-supercoins'||view==='pincode-stock'||view==='availability'?'FLIPKART DEAL INTELLIGENCE':view==='gold-catalogue'?'LIVE GOLD PRICE INTELLIGENCE':'SOURCE INTELLIGENCE'}</div><h1>{title}</h1><p>{view==='feed'?'A single place to review fashion and beauty signals from the accounts you follow.':view==='sources'?'Manage the X accounts you want to keep an eye on.':view==='assured-supercoins'?'SuperCoins deals found on the saved watch list, kept only when cashback is more than half the price.':view==='manual-supercoins'?'Hand-picked Flipkart watch links. Saved only when the yellow SuperCoins banner is present, separate from the catalogue.':view==='pincode-stock'?'Paste a Flipkart product link and see the city pincodes where that listing can be delivered.':view==='gold-catalogue'?'Scan your saved 24K catalogue for live price, stock, and ₹/g deals under your threshold.':view==='availability'?'One logged-in page per Manual SuperCoins watch. Banner on and Notify off means it is buyable somewhere.':'Affiliate-ready drafts you have approved for publishing.'}</p></div>{view!=='assured-supercoins'&&view!=='manual-supercoins'&&view!=='pincode-stock'&&view!=='gold-catalogue'&&view!=='availability'&&<div className="intro-buttons"><button className="btn secondary" onClick={()=>void loadData()}><RefreshCw size={15}/>Refresh</button><button className="btn primary" onClick={()=>setImportOpen(true)}><Plus size={16}/>Import post URL</button></div>}</section>
    {dataError&&<div className="source-note"><ShieldCheck size={16}/><div><b>Database connection required</b><span>{dataError} Run <code>docker compose up -d</code> then <code>npm run db:migrate</code>.</span></div></div>}
    {(view==='feed'||view==='shortlist')&&<section className="stats">
     <Stat icon={<Radar size={18}/>} label="Monitored sources" value={String(active)} detail={sources.length+' configured'} color="blue"/>
     <Stat icon={<Activity size={18}/>} label="Posts collected today" value={String(posts.filter(p=>RENDER_ANCHOR-Date.parse(p.createdAt)<86400000).length)} detail="Demo + manual imports" color="purple"/>
     <Stat icon={<CheckCircle2 size={18}/>} label="Approved" value={String(approvedTotal)} detail="Affiliate drafts prepared" color="green"/>
     <Stat icon={<Clock3 size={18}/>} label="New to review" value={String(posts.filter(p=>p.status==='new').length)} detail="Awaiting your decision" color="amber"/>
    </section>}
    {view==='sources'?<Sources sources={sources} onAdd={()=>setSourceOpen(true)} onToggle={toggleSource}/>:view==='assured-supercoins'?<TargetSupercoinsPanel/>:view==='manual-supercoins'?<ManualSupercoinsPanel/>:view==='pincode-stock'?<FlipkartPincodeStockPanel/>:view==='gold-catalogue'?<GoldCataloguePanel/>:view==='availability'?<AvailabilityProbePage/>:<>
     <div className="toolbar"><div className="search"><Search size={17}/><input value={query} onChange={e=>setQuery(e.target.value)} placeholder="Search posts, brands, products or sources..."/><kbd>⌘ K</kbd></div><button className={'btn tool-btn '+(filters?'selected':'')} onClick={()=>setFilters(!filters)}><SlidersHorizontal size={16}/>Filters<ChevronDown size={14}/></button><button className="btn tool-btn sort" onClick={()=>notify('Showing newest posts first')}><ArrowDownUp size={15}/>Newest</button></div>
     {filters&&<div className="filter-panel"><label>Source<select value={sourceFilter} onChange={e=>setSourceFilter(e.target.value)}><option value="All">All sources</option>{sources.map(s=><option key={s.id} value={s.id}>@{s.handle}</option>)}</select></label><label>Review status<select value={status} onChange={e=>setStatus(e.target.value as 'All'|ReviewStatus)}><option value="All">All statuses</option><option value="new">New</option><option value="shortlisted">Approved</option><option value="rejected">Rejected</option></select></label><button onClick={()=>{setSourceFilter('All');setStatus('All');setCategory('All');setQuery('');}}>Clear all</button></div>}
     <div className="feed-heading"><div className="tabs">{cats.map(c=><button key={c} className={category===c?'tab active':'tab'} onClick={()=>setCategory(c)}>{c}</button>)}</div><span>{visible.length} of {filteredPostTotal} posts</span></div>
     <section className="post-list">{visible.length?visible.map(p=><Post key={p.id} post={p} onStatus={changeStatus} onCopy={copy} onCreate={()=>setDraftPost(p)}/>):<div className="empty"><div><Search size={22}/></div><b>No posts found</b><p>Try changing your filters or import an X post URL.</p><button className="btn secondary" onClick={()=>{setCategory('All');setStatus('All');setSourceFilter('All');setQuery('');}}>Clear filters</button></div>}</section>
     <div ref={feedEnd} className="feed-sentinel" aria-live="polite">{loadingMore?<><RefreshCw size={14}/>Loading 50 more posts…</>:hasMore?'Scroll to load more':visible.length?'You reached the end':''}</div>
     <div className="footnote"><ShieldCheck size={15}/>Source posts are shown for research and review. Demo records are illustrative and not live X data.</div>
    </>}
   </div>
  </main>
  {importOpen&&<Modal title="Import an X post" description="Persist a post URL and optional notes in your review queue." onClose={()=>setImportOpen(false)}><form onSubmit={addPost} className="form"><label>Original X post URL<input required value={url} onChange={e=>setUrl(e.target.value)} placeholder="https://x.com/username/status/123..."/></label><label>Post text or your notes <em>Optional</em><textarea value={notes} onChange={e=>setNotes(e.target.value)} rows={4} placeholder="Paste the visible post text or add notes..."/></label><div className="notice"><ShieldCheck size={15}/>The URL and supplied notes are saved; manual import does not fetch X content.</div><div className="modal-actions"><button type="button" className="btn secondary" onClick={()=>setImportOpen(false)}>Cancel</button><button className="btn primary" type="submit">Add to feed<ArrowUpRight size={15}/></button></div></form></Modal>}
  {sourceOpen&&<Modal title="Add a source" description="Save an X account for the background worker to monitor." onClose={()=>setSourceOpen(false)}><form onSubmit={addSource} className="form"><label>X username<input required value={handle} onChange={e=>setHandle(e.target.value)} placeholder="e.g. FashionFindsIN"/></label><label>Primary category<select value={sourceCategory} onChange={e=>setSourceCategory(e.target.value as Category|'Mixed')}><option>Fashion</option><option>Beauty</option><option>Skincare</option><option>Footwear</option><option>Accessories</option><option>Mixed</option></select></label><div className="notice"><Activity size={15}/>Sources are added paused. Enabling one collects its latest post every five minutes while the worker runs.</div><div className="modal-actions"><button type="button" className="btn secondary" onClick={()=>setSourceOpen(false)}>Cancel</button><button className="btn primary" type="submit">Add source<Plus size={15}/></button></div></form></Modal>}
  {draftPost&&<DraftModal post={draftPost} onClose={()=>setDraftPost(null)} onApproved={()=>{if(draftPost.status!=='shortlisted')setApprovedTotal(current=>current+1);setPosts(current=>current.map(post=>post.id===draftPost.id?{...post,status:'shortlisted'}:post));setDraftPost(null);notify('Draft approved and saved');}} notify={notify}/>}
  {toast&&<div className="toast"><CheckCircle2 size={17}/>{toast}</div>}
 </div>;
}
function Stat({icon,label,value,detail,color}:{icon:ReactNode;label:string;value:string;detail:string;color:string}){return <div className="stat"><div className={'stat-icon '+color}>{icon}</div><div><span>{label}</span><b>{value}</b><small>{detail}</small></div></div>;}
function Post({post,onStatus,onCopy,onCreate}:{post:MonitoredPost;onStatus:(id:string,s:ReviewStatus)=>void;onCopy:(u:string)=>void;onCreate:()=>void}){
 const [details,setDetails]=useState(false);
 const score=calculateTapworthyScore(post,RENDER_ANCHOR);
 const marketplaceTags=marketplacesForLinks(post.productLinks);
 return <article className={'post '+(post.status==='shortlisted'?'is-saved':'')}>
  <div className="post-main">
   <div className="post-author"><div className="source-avatar">{post.sourceName.slice(0,1)}</div><div><b>{post.sourceName}</b><small>@{post.sourceHandle} <i>·</i> {ago(post.createdAt)}</small></div><span className="xmark">𝕏</span><button className="more" title="Copy original URL" onClick={()=>onCopy(post.url)}><MoreHorizontal size={19}/></button></div>
   <p className="post-copy"><RichPostText text={post.text}/></p>
   {post.imageUrl&&<div className="post-image"><Image src={post.imageUrl} alt="Illustrative product-category reference" width={900} height={600}/><span>Illustrative image</span></div>}
   <div className="post-meta"><span className={'tapworthy-score '+(score.total>=70?'high':score.total>=45?'medium':'low')}>{score.total} Signal</span><span className={'category '+tagClass[post.category]}>{post.category}</span>{marketplaceTags.map(marketplace=><span className={'marketplace-tag marketplace-'+marketplace.key} key={marketplace.key+marketplace.name}><Tag size={11}/>{marketplace.name}</span>)}{post.merchant&&<span className="merchant"><Tag size={12}/>{post.merchant}</span>}{post.price&&<span className="price">{post.price}</span>}{post.isDemo&&<span className="demo-record">DEMO RECORD</span>}</div>
   {post.productLinks.length>0&&<div className="outbound"><Link2 size={14}/><span>{post.productLinks.length} outbound {post.productLinks.length===1?'link':'links'}</span>{post.productLinks.slice(0,4).map(link=>{const marketplace=detectMarketplace(link);return <a key={link} href={link} target="_blank" rel="noreferrer"><i className={'market-dot marketplace-'+marketplace.key}/>{marketplace.name}<ExternalLink size={11}/></a>;})}</div>}
   {details&&<div className="details"><div><small>SOURCE POST</small><a href={post.url} target="_blank" rel="noreferrer">Open original post <ArrowUpRight size={13}/></a></div><div><small>PRODUCT LINKS</small>{post.productLinks.length?post.productLinks.map(u=>{const marketplace=detectMarketplace(u);return <a key={u} href={u} target="_blank" rel="noreferrer"><b>{marketplace.name}</b> · {u}</a>}):<span>No outbound links extracted</span>}</div><div><small>SOURCE SIGNAL SCORE</small><span>{score.total}/100 · Freshness {score.freshness} · Engagement {score.engagement} · Completeness {score.completeness} · Confidence {score.confidence}</span></div><div><small>REVIEW STATUS</small><span>{statusText[post.status]}</span></div></div>}
   <footer><div className="engagement"><span><Heart size={14}/>{post.likes.toLocaleString('en-IN')}</span><span><RefreshCw size={13}/>{post.reposts.toLocaleString('en-IN')}</span><span><MessageCircle size={14}/>{post.replies}</span></div><div className="post-actions"><button onClick={()=>setDetails(!details)}><Eye size={14}/>{details?'Less':'Details'}</button><button className="approve" onClick={onCreate}><CheckCircle2 size={14}/>{post.status==='shortlisted'?'Edit draft':'Create post'}</button><button className="reject" onClick={()=>onStatus(post.id,post.status==='rejected'?'new':'rejected')}><XCircle size={14}/>{post.status==='rejected'?'Undo':'Reject'}</button></div></footer>
  </div>
  <aside><span className={'status status-'+post.status}>{post.status==='shortlisted'&&<Check size={12}/>} {statusText[post.status]}</span><a href={post.url} target="_blank" rel="noreferrer">View on X <ArrowUpRight size={13}/></a></aside>
 </article>;
}
function RichPostText({text}:{text:string}){
 const tokenPattern=/((?:https?:\/\/|www\.)[^\s<]+|@[A-Za-z0-9_]{1,15}|#[\p{L}\p{N}_]+)/gu;
 return text.split(tokenPattern).map((part,index)=>{
  if(!part)return null;
  if(part.startsWith('@'))return <a className="post-token" href={`https://x.com/${part.slice(1)}`} target="_blank" rel="noreferrer" key={index}>{part}</a>;
  if(part.startsWith('#'))return <a className="post-token" href={`https://x.com/search?q=${encodeURIComponent(part)}`} target="_blank" rel="noreferrer" key={index}>{part}</a>;
  if(/^https?:\/\//i.test(part)||part.startsWith('www.')){
   const trailing=part.match(/[.,!?;:)\]}]+$/)?.[0]??'';
   const url=trailing?part.slice(0,-trailing.length):part;
   return <span key={index}><a className="post-link" href={url.startsWith('www.')?`https://${url}`:url} target="_blank" rel="noreferrer">{url}<ExternalLink size={10}/></a>{trailing}</span>;
  }
  return part;
 });
}
function ComposerEditor({value,onChange}:{value:string;onChange:(value:string)=>void}){
 return <div className="composer-field"><label htmlFor="final-post">Final post</label><textarea id="final-post" required value={value} onChange={event=>onChange(event.target.value)} rows={6} placeholder="Use a template or ask the local AI to create three variants."/><div className="composer-preview"><div><span className="xmark">𝕏</span><b>Composer preview</b><small>Links, mentions and hashtags render as they will on X</small></div><p>{value?<RichPostText text={value}/>:<em>Your formatted post preview will appear here.</em>}</p></div><span className={value.length>280?'char-count over':'char-count'}>{value.length}/280</span></div>;
}
function DraftModal({post,onClose,onApproved,notify}:{post:MonitoredPost;onClose:()=>void;onApproved:()=>void;notify:(message:string)=>void}){
 const originalLinks=(post.productLinks.length?post.productLinks:[post.url]).slice(0,4);
 const [links,setLinks]=useState(originalLinks.map(originalUrl=>({originalUrl,affiliateUrl:'',provider:'manual'})));
 const [productName,setProductName]=useState(post.productName??post.text.replace(/https?:\/\/\S+/g,'').replace(/\s+/g,' ').trim().slice(0,90));
 const [template,setTemplate]=useState<DealTemplate>('clean');
 const [contentMode,setContentMode]=useState<TapworthyContentMode>('worth-your-tap');
 const [verification,setVerification]=useState<DraftVerification>(emptyVerification);
 const [draftText,setDraftText]=useState('');
 const [saving,setSaving]=useState(false);
 const [convertingIndex,setConvertingIndex]=useState<number|null>(null);
 const [audience,setAudience]=useState<'broad'|'women'|'men'|'partner-gift'>('broad');
 const [rewriting,setRewriting]=useState(false);
 const [aiVariants,setAiVariants]=useState<{angle:string;text:string}[]>([]);
 const [priceVerdict,setPriceVerdict]=useState<'unchecked'|'recorded-low'|'below-usual'|'normal'|'high-or-unclear'>('unchecked');
 const [postEvidence,setPostEvidence]=useState<PostEvidence>({visuallyAttractive:false,curiosity:false,relatablePrice:false,usefulOrGiftable:false,strongAudienceAngle:false,shareable:false});
 const score=calculateTapworthyScore(post,RENDER_ANCHOR);
 const verdictDetails={unchecked:{score:0,recommendation:'Reject' as const,confidence:'Low' as const,reason:'Price history has not been checked.'},'recorded-low':{score:90,recommendation:'Excellent' as const,confidence:'High' as const,reason:'Price is at or near the recorded low.'},'below-usual':{score:75,recommendation:'Good' as const,confidence:'Medium' as const,reason:'Price is meaningfully below its usual recorded range.'},normal:{score:55,recommendation:'Average' as const,confidence:'Medium' as const,reason:'Price is around its normal recorded range.'},'high-or-unclear':{score:20,recommendation:'Reject' as const,confidence:'Low' as const,reason:'Price is high or history is insufficient/unclear.'}}[priceVerdict];
 const dealPotential={total:verdictDetails.score,confidence:verdictDetails.confidence,recommendation:verdictDetails.recommendation,reasons:[verdictDetails.reason],missing:priceVerdict==='unchecked'?['PriceBefore history verdict']:[]};
 const postPotential=calculatePostPotential(postEvidence);
 const verificationComplete=Object.values(verification).every(Boolean);
 const updateLink=(index:number,patch:Partial<(typeof links)[number]>)=>{setLinks(current=>current.map((link,i)=>i===index?{...link,...patch}:link));setAiVariants([]);};
 const affiliateUrls=links.map(link=>link.affiliateUrl.trim()).filter(Boolean);
 const hasAllAffiliateLinks=affiliateUrls.length===links.length;
 const convertLink=async(index:number)=>{setConvertingIndex(index);try{const response=await fetch('/api/affiliate/convert',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url:links[index].originalUrl})});const body=await response.json() as {affiliateUrl?:string;error?:string};if(!response.ok||!body.affiliateUrl)throw new Error(body.error??'Could not convert this link');updateLink(index,{affiliateUrl:body.affiliateUrl,provider:'extrape'});notify(`Affiliate link ${index+1} generated`);}catch(error){notify(error instanceof Error?error.message:'Could not convert this link');}finally{setConvertingIndex(null);}};
 const generate=()=>{if(!hasAllAffiliateLinks){notify('Generate or paste an affiliate link for every product');return;}setDraftText(createDealDraft(template,productName,affiliateUrls,contentMode));};
 const verifiedFacts=priceVerdict==='unchecked'?'':`Independent price-history verdict: ${verdictDetails.reason}`;
 const rewriteWithAi=async()=>{if(!hasAllAffiliateLinks){notify('Generate or paste an affiliate link for every product');return;}if(dealPotential.total<55){notify('Deal Potential below 55: verify more facts or reject this deal');return;}setRewriting(true);try{const response=await fetch('/api/ai/rewrite',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({originalText:post.text,productName,category:post.category,affiliateUrls,audience,contentMode,verifiedFacts,dealPotential:{total:dealPotential.total,confidence:dealPotential.confidence,recommendation:dealPotential.recommendation,reasons:dealPotential.reasons,missing:dealPotential.missing},postPotential:postPotential.total})});const body=await response.json() as {variants?:{angle:string;text:string}[];error?:string};if(!response.ok||!body.variants?.length)throw new Error(body.error??'AI rewrite failed');setAiVariants(body.variants);setDraftText(body.variants[0].text);notify('AI created '+body.variants.length+' variants');}catch(error){notify(error instanceof Error?error.message:'AI rewrite failed');}finally{setRewriting(false);}};
 const copyDraft=async()=>{if(!draftText.trim()){notify('Generate or write the post first');return;}try{await navigator.clipboard.writeText(draftText);notify('Draft copied');}catch{notify('Clipboard unavailable');}};
 const openComposer=()=>{if(!draftText.trim()){notify('Generate or write the post first');return;}window.open(`https://x.com/intent/post?text=${encodeURIComponent(draftText)}`,'_blank','noopener,noreferrer');};
 const approve=async(e:FormEvent<HTMLFormElement>)=>{e.preventDefault();if(!hasAllAffiliateLinks){notify('Every product needs an affiliate link');return;}if(dealPotential.total<55){notify('Deals below 55 cannot be approved for promotion');return;}if(!verificationComplete){notify('Complete every verification check before approval');return;}if(draftText.length>280){notify('X posts must be 280 characters or fewer');return;}setSaving(true);try{const response=await fetch(`/api/posts/${post.id}/draft`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({links,productName,templateKey:template,contentMode,verification,tapworthyScore:dealPotential.total,draftText})});if(!response.ok){const body=await response.json() as {error?:string};throw new Error(body.error??'Could not save draft');}onApproved();}catch(error){notify(error instanceof Error?error.message:'Could not save draft');}finally{setSaving(false);}};
 return <Modal title="Create a Tapworthy post" description={`Convert ${links.length} product ${links.length===1?'link':'links'}, choose a format, verify the facts, then approve it.`} onClose={onClose}>
  <form className="form draft-form" onSubmit={approve}>
   <div className="draft-source"><small>ORIGINAL POST</small><p>{post.text}</p></div>
   <div className="score-card"><div><b>{score.total}</b><span>/100</span></div><p><strong>Source Signal Score</strong><small>Freshness {score.freshness} · Engagement {score.engagement} · Completeness {score.completeness} · Confidence {score.confidence}</small></p></div>
   <div className="affiliate-links"><div className="field-heading"><b>Product and affiliate links</b><small>Up to four links from the source post</small></div>{links.map((link,index)=><div className="affiliate-link-row" key={link.originalUrl}><label>Product link {index+1}<input type="url" readOnly value={link.originalUrl}/></label><label>Affiliate link {index+1}<input type="url" required value={link.affiliateUrl} onChange={e=>updateLink(index,{affiliateUrl:e.target.value,provider:'manual'})} placeholder="Generate automatically or paste a link"/></label><button className="btn secondary" type="button" disabled={convertingIndex!==null} onClick={()=>void convertLink(index)}><Link2 size={14}/>{convertingIndex===index?'Converting…':'Convert'}</button></div>)}</div>
   <label>Product name<input required maxLength={180} value={productName} onChange={e=>{setProductName(e.target.value);setAiVariants([]);}} placeholder="Short, accurate product name"/></label>
   <PriceHistoryCheck links={originalLinks} verdict={priceVerdict} onChange={setPriceVerdict}/>
   <PostEvaluation evidence={postEvidence} onChange={setPostEvidence} score={postPotential.total}/>
   <div className="editorial-controls"><label>Tapworthy format<select value={contentMode} onChange={e=>{setContentMode(e.target.value as TapworthyContentMode);setAiVariants([]);}}>{Object.entries(tapworthyModes).map(([value,mode])=><option value={value} key={value}>{mode.label}</option>)}</select></label><label>Wording tone<select value={template} onChange={e=>setTemplate(e.target.value as DealTemplate)}><option value="clean">Clean</option><option value="urgent">Curious</option><option value="expert">Editorial</option></select></label><button className="btn secondary" type="button" onClick={generate}>Use template</button></div>
   <div className="ai-rewrite"><label>Audience<select value={audience} onChange={e=>{setAudience(e.target.value as typeof audience);setAiVariants([]);}}><option value="broad">All shoppers</option><option value="women">Women</option><option value="men">Men</option><option value="partner-gift">Partner gifting</option></select></label><button className="btn ai-button" type="button" disabled={rewriting||dealPotential.total<55} onClick={()=>void rewriteWithAi()}><Sparkles size={14}/>{rewriting?'Writing…':dealPotential.total<55?'Score below 55':'AI rewrite'}</button></div>
   {aiVariants.length>0&&<div className="ai-variants">{aiVariants.map((variant,index)=><button type="button" className={draftText===variant.text?'selected':''} key={variant.angle+index} onClick={()=>setDraftText(variant.text)}><b>{variant.angle}</b><span>{variant.text}</span></button>)}</div>}
   <ComposerEditor value={draftText} onChange={setDraftText}/>
   <fieldset className="verification-checklist"><legend>Required verification</legend>{(Object.entries(verificationLabels) as [VerificationKey,string][]).map(([key,label])=><label key={key}><input type="checkbox" checked={verification[key]} onChange={e=>setVerification(current=>({...current,[key]:e.target.checked}))}/><span>{label}</span></label>)}</fieldset>
   <div className="notice"><ShieldCheck size={15}/>{verificationComplete?'Verification complete. The draft can be approved.':'Complete all six checks before approval.'}</div>
   <div className="draft-tools"><button type="button" className="btn secondary" onClick={()=>void copyDraft()}><Copy size={14}/>Copy</button><button type="button" className="btn secondary" onClick={openComposer}><Send size={14}/>Open X composer</button></div>
   <div className="modal-actions"><button type="button" className="btn secondary" onClick={onClose}>Cancel</button><button className="btn primary" disabled={saving||!hasAllAffiliateLinks||!verificationComplete||dealPotential.total<55||draftText.length>280} type="submit"><CheckCircle2 size={14}/>{saving?'Saving…':'Approve draft'}</button></div>
  </form>
 </Modal>;
}
function PriceHistoryCheck({links,verdict,onChange}:{links:string[];verdict:'unchecked'|'recorded-low'|'below-usual'|'normal'|'high-or-unclear';onChange:(value:'unchecked'|'recorded-low'|'below-usual'|'normal'|'high-or-unclear')=>void}){
 const verdicts={unchecked:{score:0,label:'Not checked'},'recorded-low':{score:90,label:'At or near recorded low'},'below-usual':{score:75,label:'Meaningfully below usual price'},normal:{score:55,label:'Around normal price'},'high-or-unclear':{score:20,label:'High price or unclear history'}};
 const selected=verdicts[verdict];
 return <section className="evaluation-panel"><div className="field-heading"><b>Independent price-history check</b><small>Powered by PriceBefore; no price data is guessed by DealRadar.</small></div><div className="history-links">{links.map((link,index)=><a className="btn secondary" href={`https://www.pricebefore.com/search/?q=${encodeURIComponent(link)}`} target="_blank" rel="noreferrer" key={link}><ExternalLink size={13}/>Check product {index+1} history</a>)}</div><label>What does the independent chart show?<select value={verdict} onChange={e=>onChange(e.target.value as typeof verdict)}><option value="unchecked">Select after checking PriceBefore</option><option value="recorded-low">At or near the recorded low</option><option value="below-usual">Meaningfully below the usual price</option><option value="normal">Around its normal price</option><option value="high-or-unclear">High price or insufficient history</option></select></label><div className={'potential-result '+(selected.score>=70?'high':selected.score>=55?'medium':'low')}><b>{selected.score}/100 · {selected.label}</b><span>{verdict==='unchecked'?'Verification required':'Externally checked'}</span><small>Always confirm the current checkout price, stock, seller and variant on the retailer page. Price history may exclude card offers, coupons and shipping.</small></div></section>;
}
function PostEvaluation({evidence,onChange,score}:{evidence:PostEvidence;onChange:(value:PostEvidence)=>void;score:number}){
 const checks:[keyof PostEvidence,string][]=[['visuallyAttractive','Visually attractive product'],['curiosity','Creates genuine curiosity'],['relatablePrice','Price is relatable'],['usefulOrGiftable','Useful or gift-worthy'],['strongAudienceAngle','Strong audience-specific angle'],['shareable','Naturally shareable/bookmarkable']];
 return <section className="evaluation-panel"><div className="field-heading"><b>Post Potential · {score}/100</b><small>Evaluate content potential separately from deal quality.</small></div><div className="evidence-checks">{checks.map(([key,label])=><label key={key}><input type="checkbox" checked={evidence[key]} onChange={e=>onChange({...evidence,[key]:e.target.checked})}/>{label}</label>)}</div></section>;
}
function Sources({sources,onAdd,onToggle}:{sources:MonitoredSource[];onAdd:()=>void;onToggle:(id:string)=>void}){return <section className="sources-panel"><div className="panel-head"><div><b>Tracked accounts</b><p>Accounts persisted for background monitoring.</p></div><button className="btn primary" onClick={onAdd}><Plus size={15}/>Add source</button></div><div className="source-list">{sources.map(s=><div className="source-row" key={s.id}><div className="source-avatar" style={{background:s.avatarColor}}>{s.name.slice(0,1)}</div><div className="source-name"><b>{s.name}</b><small>@{s.handle} <i>·</i> {s.category}</small></div><div className="source-last"><span>{s.postsToday} posts today</span><small>{s.lastChecked==='Not connected'?'Not connected':'Checked '+ago(s.lastChecked)}</small></div><span className={'source-state '+(s.active?'enabled':'paused')}><i/>{s.active?'Enabled':'Paused'}</span><button className={'toggle '+(s.active?'on':'')} onClick={()=>onToggle(s.id)} aria-label={(s.active?'Pause ':'Enable ')+s.handle}><i/></button></div>)}</div><div className="source-note"><ShieldCheck size={16}/><div><b>Worker-managed collection</b><span>Active accounts are checked every five minutes through Agent Reach; only the latest post is requested.</span></div></div></section>;}
function Modal({title,description,onClose,children}:{title:string;description:string;onClose:()=>void;children:ReactNode}){return <div className="backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)onClose();}}><div className="modal" role="dialog" aria-modal="true"><div className="modal-head"><div><b>{title}</b><p>{description}</p></div><button className="icon-btn" onClick={onClose} aria-label="Close"><X size={18}/></button></div>{children}</div></div>;}
