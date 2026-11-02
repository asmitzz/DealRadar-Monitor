'use client';
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import Image from 'next/image';
import { Activity, ArrowDownUp, ArrowUpRight, Bookmark, Check, CheckCircle2, ChevronDown, Clock3, ExternalLink, Heart, Link2, Menu, MessageCircle, MoreHorizontal, Plus, Radio, Radar, RefreshCw, Search, Settings2, ShieldCheck, SlidersHorizontal, Tag, X, XCircle, Eye, Bell } from 'lucide-react';
import { initialPosts, initialSources } from '@/lib/demo-data';
import type { Category, MonitoredPost, MonitoredSource, ReviewStatus } from '@/lib/types';

type View = 'feed' | 'sources' | 'shortlist';
type FilterCategory = 'All' | 'Fashion' | 'Beauty' | 'Skincare' | 'Footwear' | 'Accessories';
const cats: FilterCategory[] = ['All','Fashion','Beauty','Skincare','Footwear','Accessories'];
const statusText: Record<ReviewStatus,string> = {new:'New',shortlisted:'Shortlisted',rejected:'Rejected'};
const tagClass: Record<string,string> = {Fashion:'tag-fashion',Beauty:'tag-beauty',Skincare:'tag-skin',Footwear:'tag-footwear',Accessories:'tag-accessory',Other:'tag-other'};
const ago = (date:string) => { const mins=Math.max(0,Math.floor((Date.now()-new Date(date).getTime())/60000)); return mins<1?'Just now':mins<60?mins+'m ago':mins<1440?Math.floor(mins/60)+'h ago':Math.floor(mins/1440)+'d ago'; };

export default function MonitorDashboard() {
 const [sources,setSources]=useState<MonitoredSource[]>(initialSources);
 const [posts,setPosts]=useState<MonitoredPost[]>(initialPosts);
 const [view,setView]=useState<View>('feed');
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
 const [now,setNow]=useState<number|null>(null);
 useEffect(()=>{setNow(Date.now());},[]);
 const saved=posts.filter(p=>p.status==='shortlisted').length;
 const active=sources.filter(s=>s.active).length;
 const visible=useMemo(()=>posts.filter(p=>{
   const cat=category==='All'||p.category===category||(category==='Beauty'&&p.category==='Skincare');
   const st=status==='All'||p.status===status;
   const src=sourceFilter==='All'||p.sourceId===sourceFilter;
   const q=(p.text+' '+p.sourceName+' '+p.sourceHandle+' '+(p.productName||'')+' '+(p.merchant||'')).toLowerCase();
   return cat&&st&&src&&(!query||q.includes(query.toLowerCase()));
 }).sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt)),[posts,category,status,sourceFilter,query]);
 const notify=(msg:string)=>{setToast(msg);window.setTimeout(()=>setToast(''),2600);};
 const changeStatus=(id:string,next:ReviewStatus)=>{setPosts(curr=>curr.map(p=>p.id===id?{...p,status:next}:p));notify(next==='shortlisted'?'Added to shortlist':next==='rejected'?'Post rejected':'Moved back to new');};
 const addPost=(e:FormEvent<HTMLFormElement>)=>{e.preventDefault();try{const parsed=new URL(url.trim());if(!/^https?:$/.test(parsed.protocol)||!/(^|\.)x\.com$|(^|\.)twitter\.com$/i.test(parsed.hostname))throw new Error('Enter a valid X post URL');const h=parsed.pathname.split('/').filter(Boolean)[0]||'ManualSource';const known=sources.find(s=>s.handle.toLowerCase()===h.toLowerCase());const p:MonitoredPost={id:'manual-'+Date.now(),sourceId:known?.id||'manual-'+h.toLowerCase(),sourceHandle:h,sourceName:known?.name||h,text:notes.trim()||'Manually imported X post. Review the original source for details.',url:parsed.toString(),createdAt:new Date().toISOString(),category:'Other',likes:0,reposts:0,replies:0,productLinks:[],status:'new',isDemo:false};setPosts(curr=>[p,...curr]);setUrl('');setNotes('');setImportOpen(false);setView('feed');setStatus('All');setCategory('All');notify('URL added. Post content has not been fetched.');}catch(err){notify(err instanceof Error?err.message:'Could not import URL');}};
 const addSource=(e:FormEvent<HTMLFormElement>)=>{e.preventDefault();const h=handle.trim().replace(/^@/,'');if(!/^[A-Za-z0-9_]{1,15}$/.test(h)){notify('Enter a valid X username');return;}if(sources.some(s=>s.handle.toLowerCase()===h.toLowerCase())){notify('Source already exists');return;}setSources(curr=>[{id:'src-'+h.toLowerCase(),handle:h,name:h,category:sourceCategory,platform:'X',active:false,lastChecked:'Not connected',postsToday:0,avatarColor:'#e5e7eb'},...curr]);setHandle('');setSourceOpen(false);notify('Source saved. API monitoring is not connected.');};
 const copy=(text:string)=>{void navigator.clipboard?.writeText(text).then(()=>notify('Original URL copied')).catch(()=>notify('Clipboard unavailable'));};
 const title=view==='feed'?'Post feed':view==='sources'?'Monitored sources':'Shortlist';
 return <div className="app-shell">
  <aside className={'sidebar '+(mobileNav?'sidebar-open':'')}>
   <div className="brand"><div className="brand-mark"><Radar size={20}/></div><div><b>DealRadar</b><small>MONITOR</small></div></div>
   <div className="workspace"><div className="workspace-logo">DR</div><div><b>DealRadar workspace</b><small>Personal workspace</small></div><ChevronDown size={15}/></div>
   <div className="nav-label">WORKSPACE</div><nav>
    <button className={view==='feed'?'nav-link active':'nav-link'} onClick={()=>{setView('feed');setStatus('All');setMobileNav(false);}}><Activity size={17}/>Post feed<span>{posts.length}</span></button>
    <button className={view==='shortlist'?'nav-link active':'nav-link'} onClick={()=>{setView('shortlist');setStatus('shortlisted');setMobileNav(false);}}><Bookmark size={17}/>Shortlist<span>{saved}</span></button>
    <button className={view==='sources'?'nav-link active':'nav-link'} onClick={()=>{setView('sources');setMobileNav(false);}}><Radio size={17}/>Sources<span>{sources.length}</span></button>
   </nav>
   <div className="nav-label monitor-label">MONITORING</div><div className="connection"><i/><div><b>Demo mode</b><small>Live X API not connected</small></div><span/></div>
   <div className="sidebar-bottom"><button className="nav-link"><Settings2 size={17}/>Settings</button><div className="profile"><div className="profile-avatar">A</div><div><b>Workspace admin</b><small>Prototype account</small></div><MoreHorizontal size={17}/></div></div>
  </aside>
  <main className="main-area">
   <header className="topbar"><button className="mobile-menu icon-btn" onClick={()=>setMobileNav(!mobileNav)}><Menu size={19}/></button><div className="crumb"><span>Workspace</span><i>/</i><b>{title}</b></div><div className="top-actions"><span className="demo-pill"><i/>Demo data</span><button className="icon-btn" aria-label="Notifications"><Bell size={18}/></button><div className="profile-avatar">A</div></div></header>
   <div className="content">
    <section className="intro"><div><div className="eyebrow"> <i/> SOURCE INTELLIGENCE</div><h1>{title}</h1><p>{view==='feed'?'A single place to review fashion and beauty signals from the accounts you follow.':view==='sources'?'Manage the X accounts you want to keep an eye on.':'Posts you have saved for deeper product and deal research.'}</p></div><div className="intro-buttons"><button className="btn secondary" onClick={()=>notify('Demo feed is already up to date')}><RefreshCw size={15}/>Refresh</button><button className="btn primary" onClick={()=>setImportOpen(true)}><Plus size={16}/>Import post URL</button></div></section>
    {view!=='sources'&&<section className="stats">
     <Stat icon={<Radar size={18}/>} label="Monitored sources" value={String(active)} detail={sources.length+' configured'} color="blue"/>
     <Stat icon={<Activity size={18}/>} label="Posts collected today" value={now===null?'—':String(posts.filter(p=>now-Date.parse(p.createdAt)<86400000).length)} detail="Demo + manual imports" color="purple"/>
     <Stat icon={<Bookmark size={18}/>} label="Shortlisted" value={String(saved)} detail="Ready for product review" color="green"/>
     <Stat icon={<Clock3 size={18}/>} label="New to review" value={String(posts.filter(p=>p.status==='new').length)} detail="Awaiting your decision" color="amber"/>
    </section>}
    {view==='sources'?<Sources sources={sources} onAdd={()=>setSourceOpen(true)} onToggle={id=>{setSources(curr=>curr.map(s=>s.id===id?{...s,active:!s.active}:s));notify('Source preference saved locally');}}/>:<>
     <div className="toolbar"><div className="search"><Search size={17}/><input value={query} onChange={e=>setQuery(e.target.value)} placeholder="Search posts, brands, products or sources..."/><kbd>⌘ K</kbd></div><button className={'btn tool-btn '+(filters?'selected':'')} onClick={()=>setFilters(!filters)}><SlidersHorizontal size={16}/>Filters<ChevronDown size={14}/></button><button className="btn tool-btn sort" onClick={()=>notify('Showing newest posts first')}><ArrowDownUp size={15}/>Newest</button></div>
     {filters&&<div className="filter-panel"><label>Source<select value={sourceFilter} onChange={e=>setSourceFilter(e.target.value)}><option value="All">All sources</option>{sources.map(s=><option key={s.id} value={s.id}>@{s.handle}</option>)}</select></label><label>Review status<select value={status} onChange={e=>setStatus(e.target.value as 'All'|ReviewStatus)}><option value="All">All statuses</option><option value="new">New</option><option value="shortlisted">Shortlisted</option><option value="rejected">Rejected</option></select></label><button onClick={()=>{setSourceFilter('All');setStatus('All');setCategory('All');setQuery('');}}>Clear all</button></div>}
     <div className="feed-heading"><div className="tabs">{cats.map(c=><button key={c} className={category===c?'tab active':'tab'} onClick={()=>setCategory(c)}>{c}</button>)}</div><span>{visible.length} posts</span></div>
     <section className="post-list">{visible.length?visible.map(p=><Post key={p.id} post={p} onStatus={changeStatus} onCopy={copy}/>):<div className="empty"><div><Search size={22}/></div><b>No posts found</b><p>Try changing your filters or import an X post URL.</p><button className="btn secondary" onClick={()=>{setCategory('All');setStatus('All');setSourceFilter('All');setQuery('');}}>Clear filters</button></div>}</section>
     <div className="footnote"><ShieldCheck size={15}/>Source posts are shown for research and review. Demo records are illustrative and not live X data.</div>
    </>}
   </div>
  </main>
  {importOpen&&<Modal title="Import an X post" description="Add a post URL to your review queue. This prototype does not fetch X content." onClose={()=>setImportOpen(false)}><form onSubmit={addPost} className="form"><label>Original X post URL<input required value={url} onChange={e=>setUrl(e.target.value)} placeholder="https://x.com/username/status/123..."/></label><label>Post text or your notes <em>Optional</em><textarea value={notes} onChange={e=>setNotes(e.target.value)} rows={4} placeholder="Paste the visible post text or add notes..."/></label><div className="notice"><ShieldCheck size={15}/>Only the URL and notes you submit are stored. No automated fetching occurs.</div><div className="modal-actions"><button type="button" className="btn secondary" onClick={()=>setImportOpen(false)}>Cancel</button><button className="btn primary" type="submit">Add to feed<ArrowUpRight size={15}/></button></div></form></Modal>}
  {sourceOpen&&<Modal title="Add a source" description="Save an X account to your monitoring list. Live collection requires API access." onClose={()=>setSourceOpen(false)}><form onSubmit={addSource} className="form"><label>X username<input required value={handle} onChange={e=>setHandle(e.target.value)} placeholder="e.g. FashionFindsIN"/></label><label>Primary category<select value={sourceCategory} onChange={e=>setSourceCategory(e.target.value as Category|'Mixed')}><option>Fashion</option><option>Beauty</option><option>Skincare</option><option>Footwear</option><option>Accessories</option><option>Mixed</option></select></label><div className="notice"><Activity size={15}/>New sources are saved inactive until the X API connector is configured.</div><div className="modal-actions"><button type="button" className="btn secondary" onClick={()=>setSourceOpen(false)}>Cancel</button><button className="btn primary" type="submit">Add source<Plus size={15}/></button></div></form></Modal>}
  {toast&&<div className="toast"><CheckCircle2 size={17}/>{toast}</div>}
 </div>;
}
function Stat({icon,label,value,detail,color}:{icon:ReactNode;label:string;value:string;detail:string;color:string}){return <div className="stat"><div className={'stat-icon '+color}>{icon}</div><div><span>{label}</span><b>{value}</b><small>{detail}</small></div></div>;}
function Post({post,onStatus,onCopy}:{post:MonitoredPost;onStatus:(id:string,s:ReviewStatus)=>void;onCopy:(u:string)=>void}){
 const [details,setDetails]=useState(false);
 return <article className={'post '+(post.status==='shortlisted'?'is-saved':'')}><div className="post-main"><div className="post-author"><div className="source-avatar">{post.sourceName.slice(0,1)}</div><div><b>{post.sourceName}</b><small>@{post.sourceHandle} <i>·</i> {ago(post.createdAt)}</small></div><span className="xmark">𝕏</span><button className="more" title="Copy original URL" onClick={()=>onCopy(post.url)}><MoreHorizontal size={19}/></button></div><p className="post-copy">{post.text}</p>{post.imageUrl&&<div className="post-image"><Image src={post.imageUrl} alt="Illustrative product-category reference" width={900} height={600}/><span>Illustrative image</span></div>}<div className="post-meta"><span className={'category '+tagClass[post.category]}>{post.category}</span>{post.merchant&&<span className="merchant"><Tag size={12}/>{post.merchant}</span>}{post.price&&<span className="price">{post.price}</span>}{post.isDemo&&<span className="demo-record">DEMO RECORD</span>}</div>{post.productLinks.length>0&&<div className="outbound"><Link2 size={14}/><span>{post.productLinks.length} outbound {post.productLinks.length===1?'link':'links'}</span>{post.productLinks.slice(0,2).map(link=><a key={link} href={link} target="_blank" rel="noreferrer">{new URL(link).hostname.replace('www.','')}<ExternalLink size={11}/></a>)}</div>}{details&&<div className="details"><div><small>SOURCE POST</small><a href={post.url} target="_blank" rel="noreferrer">Open original post <ArrowUpRight size={13}/></a></div><div><small>PRODUCT LINKS</small>{post.productLinks.length?post.productLinks.map(u=><a key={u} href={u} target="_blank" rel="noreferrer">{u}</a>):<span>No outbound links extracted</span>}</div><div><small>REVIEW STATUS</small><span>{statusText[post.status]}</span></div></div>}<footer><div className="engagement"><span><Heart size={14}/>{post.likes.toLocaleString('en-IN')}</span><span><RefreshCw size={13}/>{post.reposts.toLocaleString('en-IN')}</span><span><MessageCircle size={14}/>{post.replies}</span></div><div className="post-actions"><button onClick={()=>setDetails(!details)}><Eye size={14}/>{details?'Less':'Details'}</button><button onClick={()=>onStatus(post.id,post.status==='shortlisted'?'new':'shortlisted')}><Bookmark size={14}/>{post.status==='shortlisted'?'Saved':'Shortlist'}</button><button className="reject" onClick={()=>onStatus(post.id,post.status==='rejected'?'new':'rejected')}><XCircle size={14}/>{post.status==='rejected'?'Undo':'Reject'}</button></div></footer></div><aside><span className={'status status-'+post.status}>{post.status==='shortlisted'&&<Check size={12}/>} {statusText[post.status]}</span><a href={post.url} target="_blank" rel="noreferrer">View on X <ArrowUpRight size={13}/></a></aside></article>;
}
function Sources({sources,onAdd,onToggle}:{sources:MonitoredSource[];onAdd:()=>void;onToggle:(id:string)=>void}){return <section className="sources-panel"><div className="panel-head"><div><b>Tracked accounts</b><p>Accounts saved for future monitoring. Demo mode does not fetch their timelines.</p></div><button className="btn primary" onClick={onAdd}><Plus size={15}/>Add source</button></div><div className="source-list">{sources.map(s=><div className="source-row" key={s.id}><div className="source-avatar" style={{background:s.avatarColor}}>{s.name.slice(0,1)}</div><div className="source-name"><b>{s.name}</b><small>@{s.handle} <i>·</i> {s.category}</small></div><div className="source-last"><span>{s.postsToday} demo posts today</span><small>{s.lastChecked==='Not connected'?'Not connected':'Checked '+ago(s.lastChecked)}</small></div><span className={'source-state '+(s.active?'enabled':'paused')}><i/>{s.active?'Enabled':'Paused'}</span><button className={'toggle '+(s.active?'on':'')} onClick={()=>onToggle(s.id)} aria-label={(s.active?'Pause ':'Enable ')+s.handle}><i/></button></div>)}</div><div className="source-note"><ShieldCheck size={16}/><div><b>API connection not configured</b><span>Enabling an account saves your preference only. Collection starts after an authorised X API connector is configured.</span></div></div></section>;}
function Modal({title,description,onClose,children}:{title:string;description:string;onClose:()=>void;children:ReactNode}){return <div className="backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)onClose();}}><div className="modal" role="dialog" aria-modal="true"><div className="modal-head"><div><b>{title}</b><p>{description}</p></div><button className="icon-btn" onClick={onClose} aria-label="Close"><X size={18}/></button></div>{children}</div></div>;}
