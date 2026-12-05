import React,{Suspense,useCallback,useEffect,useMemo,useReducer,useRef,useState}from"react";
import LocalDrop from "./LocalDrop.jsx";
import UniversalDrop from "./UniversalDrop.jsx";
import{createPortal}from"react-dom";
import{createRoot}from"react-dom/client";
import{FolderUp,Inbox,ChevronDown,QrCode,Plus,Folder,FolderPlus,Image as ImageI,Film,Music,FileText,Trash2,Settings as Cog,Search,Upload,LayoutGrid,List,MoreHorizontal,X,Download,Pencil,RotateCcw,ExternalLink,Check,AlertCircle,CheckCircle2,ChevronLeft,ChevronRight,ChevronUp,PanelLeft,User,Share2,Copy,Lock,Clock,ShieldCheck,Wifi,DoorOpen,Link2,Timer,Trash2 as TrashIcon,Users,Move,CopyPlus,Archive,CheckSquare,Square,StickyNote,ArrowUpDown,PanelLeftClose,PanelLeftOpen,Save,Eye,EyeOff,Menu as MenuI,ListChecks,Globe}from"lucide-react";
import"@fontsource-variable/inter";
import"./style.css";
import "./macos.css";
import "./shell.css";
import "./components.css";
import "./skins/glass.css";
import "./skins/obsidian.css";
import "./skins/tonal.css";
import "./skins/studio.css";
import "./design-polish.css";
import "./polish.css";
import{applyAppearance,APPEARANCE_DEFAULTS,migrateAppearancePreferences,cleanCustomFonts}from"./appearance.js";
import{loadCustomFonts,addFontFile}from"./fonts.js";
import{fetchAppearance,saveAppearance,fetchFonts,cacheServerFonts}from"./appearance-sync.js";
import{ACCENTS,fmt,kindOf,KIND_LABEL,KIcon,dt,api,Thumb,Avatar,Modal,Confirm,Toasts,folderInSubtree}from"./ui.jsx";
import{Profile,Settings}from"./panels.jsx";
import{createDeviceQueue}from"./device-queue.js";
import NativeConnection from"./NativeConnection.jsx";
import{nativeServerPublicUrl}from"./native-server-url.js";
import{safeDecodeSegment}from"./url-safety.js";
import{downloadsReducer,DOWNLOADS}from"./native-downloads.js";
const Notes=React.lazy(()=>import("./notes/Notes.jsx"));
const PdfViewer=React.lazy(()=>import("./PdfViewer.jsx"));
const MediaPreview=React.lazy(()=>import("./MediaPreview.jsx"));
import PublicNote from"./notes/PublicNote.jsx";
import{QRCodeSVG,QRCodeCanvas}from"qrcode.react";

/* Installed PWA (iOS standalone / Android / desktop): expose it to CSS so the
   top safe-area band can be painted opaquely under the system status bar.
   navigator.standalone is the iOS-only legacy API, so data-ios-pwa marks
   exactly the installed iOS PWA, in any orientation. */
if(navigator.standalone||window.matchMedia?.("(display-mode: standalone)")?.matches)
  document.documentElement.dataset.pwa="standalone";
if(navigator.standalone) document.documentElement.dataset.iosPwa="1";
const DUMP_PATH="@dump";
const VIRTUAL_DUMP="DUMP";
const VIRTUAL_FILES="FILES";
const FILES_IDS=["all","photos","videos","audio","docs"];
const NAV=[["dump","DUMP",Inbox],["all","All files",Folder],["photos","Photos",ImageI],["videos","Videos",Film],["audio","Audio",Music],["docs","Documents",FileText],["notes","Notes",StickyNote],["shares","Shares",Share2],["universal","Universal Drop",Globe],["local","Local Drop",Wifi],["rooms","Drop Rooms",DoorOpen],["trash","Trash",Trash2]];
const SORTS=[["new","Newest first"],["old","Oldest first"],["name","Name (A–Z)"],["zname","Name (Z–A)"],["size","Largest first"],["small","Smallest first"],["type","Type"]];
const DEF={view:"grid",sort:"new",density:"comfortable",tile:"m",thumbs:true,theme:"dark",accent:"blue",text:"m",nav:"full",motion:"system",...APPEARANCE_DEFAULTS};
const loadPrefs=()=>{try{const s=JSON.parse(localStorage.getItem("dumpbox.prefs")||"{}");return{...DEF,...s,...migrateAppearancePreferences(s)}}catch{return DEF}};

function Mark(){return <svg className="mark" viewBox="0 0 20 20" fill="none"><path d="M3 7.5 10 4l7 3.5v6L10 17l-7-3.5z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/><path d="M3 7.5 10 11l7-3.5M10 11v6" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/></svg>}

export function Auth({setup,onDone}){
 const[stage,setStage]=useState(setup?"setup":"login"),[u,setU]=useState(""),[p,setP]=useState(""),[e,setE]=useState(""),[b,setB]=useState(false),[showPassword,setShowPassword]=useState(false);
 async function go(ev){ev.preventDefault();setE("");setB(true);
  try{const j=await api("/dumpbox/api/"+(stage==="setup"?"setup":"login"),{json:{username:u,password:p}});onDone(j.user)}catch(x){setE(x.message)}setB(false)}
 return <div className="auth"><form className="auth-box" onSubmit={go}>
  <div className="auth-logo"><Mark/><span>dumpbox</span></div>
  <h1>{stage==="setup"?"Create your account":"Sign in"}</h1>
  <p className="muted">{stage==="setup"?"Set up the owner account for this dumpbox.":"Your private file space."}</p>
  <label>Username<input value={u} onChange={x=>setU(x.target.value)} autoFocus autoComplete="username"/></label>
  <label>Password<div className="auth-password"><input className="auth-password-input" value={p} onChange={x=>setP(x.target.value)} type={showPassword?"text":"password"} autoComplete={stage==="setup"?"new-password":"current-password"}/><button className="auth-password-toggle" type="button" aria-label={showPassword?"Hide password":"Show password"} aria-pressed={showPassword} title={showPassword?"Hide password":"Show password"} onClick={()=>setShowPassword(value=>!value)}>{showPassword?<EyeOff aria-hidden="true"/>:<Eye aria-hidden="true"/>}</button></div></label>
  {e&&<div className="err">{e}</div>}
  <button className="btn primary wide" disabled={b||!u||!p}>{stage==="setup"?"Create account":"Sign in"}</button></form></div>;
}

export function SessionError({message,onRetry}){
 return <div className="auth"><div className="auth-box">
  <div className="auth-logo"><Mark/><span>dumpbox</span></div>
  <h1>Cannot load dumpbox</h1>
  <p className="muted">{message}</p>
  <button className="btn primary wide" onClick={onRetry}>Try again</button>
 </div></div>;
}

function Menu({m,tab,act,close}){
 const ref=useRef(),[pos,setPos]=useState({left:m.x,top:m.y});
 useEffect(()=>{
  if(!ref.current)return;
  const r=ref.current.getBoundingClientRect();
  setPos({
   left:Math.max(8,Math.min(m.x,innerWidth-r.width-8)),
   top:Math.max(8,Math.min(m.y,innerHeight-r.height-8))
  });
  const h=e=>e.key==="Escape"&&close();
  addEventListener("keydown",h);
  addEventListener("resize",close);
  return()=>{removeEventListener("keydown",h);removeEventListener("resize",close)}
 },[]);

 const I=({i:Ic,t,a,red})=><button className={red?"red":""} onClick={()=>{close();act(a,m.f)}}><Ic/>{t}</button>;

 if(m.folder){
  return <><div className="menu-scrim" onMouseDown={close}/>
   <div className="ctx" ref={ref} style={pos}>
    <I i={ExternalLink} t="Open" a="openFolder"/>
    <I i={Pencil} t="Rename" a="renameFolder"/>
    <I i={Move} t="Move" a="moveFolder"/>
    <I i={CopyPlus} t="Make a copy" a="copyFolder"/>
    <I i={Archive} t="Download as ZIP" a="zipFolder"/>
    <div className="sepl"/>
    <I i={Trash2} t="Move folder to Trash" a="trashFolder"/>
    <I i={Trash2} t="Delete folder permanently" a="deleteFolder" red/>
   </div>
  </>;
 }

 return <><div className="menu-scrim" onMouseDown={close}/>
  <div className="ctx" ref={ref} style={pos}>
   {tab==="trash"
    ?<><I i={RotateCcw} t="Restore" a="restore"/><div className="sepl"/><I i={Trash2} t="Delete permanently" a="delete" red/></>
    :<><I i={ExternalLink} t="Open" a="open"/><I i={Download} t="Download" a="download"/>
    <I i={Archive} t="Download as ZIP" a="zip"/><I i={Share2} t="Share" a="share"/><I i={Pencil} t="Rename" a="rename"/><I i={Move} t="Move" a="move"/><I i={CopyPlus} t="Make a copy" a="copy"/><div className="sepl"/><I i={Trash2} t="Move to Trash" a="trash" red/></>}
  </div>
 </>;
}
function Details({f,tab,act,close}){
 const k=kindOf(f),canOpen=true;
 return <aside className="details"><div className="dhead"><span>Details</span><button className="icon" aria-label="Close details" onClick={close}><X/></button></div>
  <div className={"dprev "+k+(canOpen?" click":"")} onClick={()=>canOpen&&act("open",f)}><Thumb f={f}/></div>
  <h3 title={f.original_name}>{f.original_name}</h3>
  <dl className="kv tight"><dt>Type</dt><dd>{KIND_LABEL[k]}{f.mime?<em> {f.mime}</em>:null}</dd><dt>Size</dt><dd>{fmt(f.size)}</dd><dt>Uploaded</dt><dd>{dt(f.created_at,true)}</dd>
   <dt>Location</dt><dd>{f.trashed_at?"Trash":(f.folder==="@dump"?"DUMP":(f.folder||"All files"))}</dd>{f.trashed_at&&<><dt>Deleted</dt><dd>{dt(f.trashed_at,true)}</dd></>}</dl>
  <div className="dact">{tab==="trash"?<><button className="btn" onClick={()=>act("restore",f)}><RotateCcw/>Restore</button><button className="btn danger" onClick={()=>act("delete",f)}><Trash2/>Delete permanently</button></>:
   <><button className="btn primary" onClick={()=>act("open",f)}><ExternalLink/>Open</button><button className="btn" onClick={()=>act("download",f)}><Download/>Download</button><button className="btn" onClick={()=>act("share",f)}><Share2/>Share</button><button className="btn" onClick={()=>act("rename",f)}><Pencil/>Rename</button><button className="btn danger" onClick={()=>act("trash",f)}><Trash2/>Move to Trash</button></>}</div></aside>;
}

function Viewer({list,i,setI,close,act}){
 const f=list[i],k=kindOf(f),src="/dumpbox/api/files/"+f.id+"/preview";
 useEffect(()=>{const h=e=>{if(e.key==="Escape"){if(document.fullscreenElement)return;close()}if(e.key==="ArrowRight"&&i<list.length-1)setI(i+1);if(e.key==="ArrowLeft"&&i>0)setI(i-1)};addEventListener("keydown",h);return()=>removeEventListener("keydown",h)},[i,list.length]);
 return <div className="viewer"><div className="vbar"><strong>{f.original_name}</strong><span className="muted">{fmt(f.size)}</span><span className="sp"/>
  {!f.trashed_at&&<button className="icon" title="Download" aria-label="Download" onClick={()=>act("download",f)}><Download/></button>}<button className="icon" title="Close" aria-label="Close viewer" onClick={close}><X/></button></div>
  <div className="vstage" onMouseDown={e=>e.target===e.currentTarget&&close()}>
   {i>0&&<button className="vnav l" aria-label="Previous file" onClick={()=>setI(i-1)}><ChevronLeft/></button>}
   {k==="image"&&<img key={f.id} src={src} alt=""/>}
   {k==="video"&&<Suspense fallback={<div className="vaudio"><p className="muted">Loading video…</p></div>}><MediaPreview key={f.id} kind="video" src={src} name={f.original_name} onDownload={()=>act("download",f)}/></Suspense>}
   {k==="audio"&&<Suspense fallback={<div className="vaudio"><p className="muted">Loading audio…</p></div>}><MediaPreview key={f.id} kind="audio" src={src} name={f.original_name} onDownload={()=>act("download",f)}/></Suspense>}
   {k==="pdf"&&<Suspense fallback={<div className="vaudio"><p className="muted">Loading PDF…</p></div>}><PdfViewer key={f.id} src={src} name={f.original_name} onDownload={()=>act("download",f)}/></Suspense>}
   {!["image","video","audio","pdf"].includes(k)&&<div className="vaudio"><KIcon k={k}/><p className="muted">No preview available for this file type.</p><button className="btn primary" onClick={()=>act("download",f)}><Download/>Download</button></div>}
   {i<list.length-1&&<button className="vnav r" aria-label="Next file" onClick={()=>setI(i+1)}><ChevronRight/></button>}</div></div>;
}

function Uploads({ups,onCancel,clear}){
 const[open,setOpen]=useState(true);if(!ups.length)return null;
 const act=ups.filter(u=>u.status==="queued"||u.status==="uploading").length,done=ups.filter(u=>u.status==="done").length;
 return <div className="uq"><div className="uq-head" role="button" tabIndex={0} aria-expanded={open} onClick={()=>setOpen(!open)} onKeyDown={e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();setOpen(!open)}}}><strong>{act?`Uploading ${act} file${act>1?"s":""}`:`${done} upload${done===1?"":"s"} complete`}</strong><span className="sp"/>
  {!act&&<button className="link" onClick={e=>{e.stopPropagation();clear()}}>Clear</button>}</div>
  {open&&<div className="uq-list">{ups.map(u=><div key={u.id} className={"uq-item "+u.status}>
   <div className="uq-top"><span className="uq-name">{u.name}</span>
    {u.status==="done"&&<CheckCircle2 className="ok"/>}{u.status==="error"&&<AlertCircle className="bad"/>}
    {(u.status==="queued"||u.status==="uploading")&&<button className="icon xs" title="Cancel" aria-label={`Cancel upload: ${u.name}`} onClick={()=>onCancel(u.id)}><X/></button>}</div>
   <div className="bar"><i style={{width:(u.status==="done"?100:u.pct)+"%"}}/></div>
   <span className="uq-meta">{u.status==="uploading"?`${Math.round(u.pct)}% of ${fmt(u.size)}`:u.status==="queued"?"Waiting...":u.status==="done"?fmt(u.size):u.status==="cancelled"?"Cancelled":u.err||"Failed"}</span></div>)}</div>}</div>;
}


/* ===== Shared share helpers (single place for URL, copy, QR) ===== */
const shareLink=s=>nativeServerPublicUrl(`s/${s.token}`);
const isActiveShare=s=>{
 if(!s||s.revoked)return false;
 if(s.expiresAt&&new Date(s.expiresAt).getTime()<=Date.now())return false;
 if(s.oneTime&&Number(s.downloadCount||0)>=1)return false;
 if(s.maxDownloads&&Number(s.downloadCount||0)>=Number(s.maxDownloads))return false;
 return true;
};
export async function copyText(text){
 try{
  if(navigator.clipboard&&window.isSecureContext){await navigator.clipboard.writeText(text);return true}
 }catch{}
 try{
  const t=document.createElement("textarea");
  t.value=text;t.setAttribute("readonly","");
  t.style.cssText="position:fixed;top:0;left:0;opacity:0";
  document.body.appendChild(t);t.select();t.setSelectionRange(0,text.length);
  const ok=document.execCommand("copy");t.remove();return ok;
 }catch{return false}
}

function useShareOptions(){
 const[expiry,setExpiry]=useState("86400"),[password,setPassword]=useState(""),[limit,setLimit]=useState(""),[one,setOne]=useState(false);
 const payload=()=>({
  expiresIn:expiry==="never"?null:Number(expiry),
  password:password.trim()||undefined,
  maxDownloads:one?undefined:(limit?Number(limit):undefined),
  oneTime:one
 });
 const reset=()=>{setExpiry("86400");setPassword("");setLimit("");setOne(false)};
 return{expiry,setExpiry,password,setPassword,limit,setLimit,one,setOne,payload,reset};
}

function ShareOptionsForm({o}){
 return <div className="share-options">
  <div className="share-section">
   <label htmlFor="so-expiry">Link expires</label>
   <select id="so-expiry" className="field" value={o.expiry} onChange={e=>o.setExpiry(e.target.value)}>
    <option value="600">10 minutes</option><option value="3600">1 hour</option><option value="21600">6 hours</option>
    <option value="86400">24 hours</option><option value="604800">7 days</option><option value="never">Never</option>
   </select>
  </div>
  <div className="share-section">
   <label htmlFor="so-pass">Password <span className="muted">Optional</span></label>
   <div className="share-input"><Lock/><input id="so-pass" className="field" type="password" value={o.password} onChange={e=>o.setPassword(e.target.value)} placeholder="No password" autoComplete="new-password"/></div>
  </div>
  <div className="share-section">
   <label htmlFor="so-limit">Download limit</label>
   <select id="so-limit" className="field" value={o.one?"1":o.limit} disabled={o.one} onChange={e=>o.setLimit(e.target.value)}>
    <option value="">Unlimited</option><option value="1">1 download</option><option value="5">5 downloads</option>
    <option value="10">10 downloads</option><option value="25">25 downloads</option><option value="100">100 downloads</option>
   </select>
  </div>
  <label className="share-toggle">
   <input type="checkbox" checked={o.one} onChange={e=>o.setOne(e.target.checked)}/>
   <span><strong>One-time download</strong><small>Link stops working after the first download.</small></span>
  </label>
 </div>;
}

function ShareLinkRow({url,copied,onCopy}){
 return <div className="share-url">
  <Link2/>
  <input readOnly value={url} onFocus={e=>e.target.select()} aria-label="Share link"/>
  <button type="button" className="btn sm primary" onClick={onCopy}>{copied?<Check/>:<Copy/>}{copied?"Copied":"Copy"}</button>
 </div>;
}

/* QR lives INSIDE the share modal / detail pane. Never its own popup. */
function QrBlock({url}){
 return <div className="qr-section">
  <div className="qr-label">QR code</div>
  <div className="qr-box"><QRCodeSVG value={url} size={176} level="M" bgColor="#ffffff" fgColor="#111111" marginSize={2}/></div>
  <div className="qr-hint">Scan to open</div>
 </div>;
}

function ShareBadges({s}){
 return <div className="share-meta">
  {s.expiresAt
   ?<span><Clock/>Expires {new Date(s.expiresAt).toLocaleString([],{day:"numeric",month:"short",hour:"numeric",minute:"2-digit"})}</span>
   :<span><Clock/>Never expires</span>}
  {s.passwordRequired&&<span><Lock/>Password</span>}
  {s.oneTime&&<span><ShieldCheck/>One-time</span>}
  {!s.oneTime&&s.maxDownloads?<span><Download/>{s.downloadCount||0}/{s.maxDownloads}</span>:null}
 </div>;
}

function ShareModal({item,onClose,toast}){
 const isFolder=item?.type==="folder";
 const title=isFolder?item.name:item.original_name;
 const o=useShareOptions();
 const[view,setView]=useState("loading"); /* loading | create | list | created */
 const[shares,setShares]=useState([]);
 const[created,setCreated]=useState(null);
 const[busy,setBusy]=useState(false);
 const[copied,setCopied]=useState("");
 const[qrFor,setQrFor]=useState("");
 const[revokeFor,setRevokeFor]=useState("");
 const copyTimer=useRef(null);
 useEffect(()=>()=>clearTimeout(copyTimer.current),[]);

 useEffect(()=>{
  let live=true;
  setView("loading");setCreated(null);setQrFor("");setRevokeFor("");
  (async()=>{
   try{
    const j=await api("/dumpbox/api/shares");
    if(!live)return;
    const mine=(j.shares||[]).filter(s=>isFolder
      ?s.type==="folder"&&Number(s.folderId)===Number(item.id)
      :s.type==="file"&&Number(s.fileId)===Number(item.id)).filter(isActiveShare);
    setShares(mine);
    setView(mine.length?"list":"create");
   }catch(e){
    if(!live)return;
    toast(e.message||"Could not load shares","error");
    setShares([]);setView("create");
   }
  })();
  return()=>{live=false};
 },[item.id,isFolder]);

 const flashCopied=token=>{setCopied(token);clearTimeout(copyTimer.current);copyTimer.current=setTimeout(()=>setCopied(""),1800)};
 const copy=async s=>{
  const ok=await copyText(shareLink(s));
  if(ok){flashCopied(s.token);toast("Share link copied","ok")}else toast("Could not copy. Select the link and copy it manually.","error");
 };

 const create=async()=>{
  if(busy)return;
  setBusy(true);
  try{
   const payload={...o.payload()};
   if(isFolder)payload.folderId=item.id;else payload.fileId=item.id;
   const j=await api("/dumpbox/api/shares",{json:payload});
   if(!j?.share?.token)throw new Error("The server did not return a share link");
   setShares(prev=>[j.share,...prev.filter(x=>x.token!==j.share.token)]);
   setCreated(j.share);
   o.reset();
   setView("created");
   toast(isFolder?"Folder share created":"Share created","ok");
  }catch(e){
   toast(e.message||"Could not create share","error");
  }finally{
   setBusy(false);
  }
 };

 const revoke=async s=>{
  try{
   await api("/dumpbox/api/shares/"+encodeURIComponent(s.token),{method:"DELETE"});
   const rest=shares.filter(x=>x.token!==s.token);
   setShares(rest);setRevokeFor("");
   if(created?.token===s.token)setCreated(null);
   if(!rest.length)setView("create");
   else if(view==="created")setView("list");
   toast("Share revoked","ok");
  }catch(e){toast(e.message||"Could not revoke share","error")}
 };

 const heading=view==="created"?"Share link ready":view==="list"?(isFolder?"Folder shares":"File shares"):(isFolder?"Share folder":"Create share");
 const fileCard=<div className="share-file-card">
  {isFolder?<div className="public-icon"><Folder/></div>:<Thumb f={item} thumbs/>}
  <div><strong title={title}>{title}</strong><span>{isFolder?"Folder":KIND_LABEL[kindOf(item)]}{view==="list"?` · ${shares.length} active ${shares.length===1?"link":"links"}`:""}</span></div>
 </div>;

 return <Modal onClose={onClose} cls="share-modal">
  <div className="mhead">
   <div><h2>{heading}</h2><div className="muted share-filename" title={title}>{title}</div></div>
   <button className="icon" onClick={onClose} aria-label="Close"><X/></button>
  </div>

  {view==="loading"&&<div className="mbody"><div className="muted">Loading…</div></div>}

  {view==="create"&&<div className="mbody">{fileCard}<ShareOptionsForm o={o}/></div>}

  {view==="created"&&created&&<div className="mbody">
   {fileCard}
   <div className="share-section">
    <label>Share link</label>
    <ShareLinkRow url={shareLink(created)} copied={copied===created.token} onCopy={()=>copy(created)}/>
    <ShareBadges s={created}/>
   </div>
   <QrBlock url={shareLink(created)}/>
  </div>}

  {view==="list"&&<div className="mbody">
   {fileCard}
   <div className="share-list">
    {shares.map((s,i)=>{
     const url=shareLink(s);
     return <div key={s.token} className="share-item">
      <div className="share-item-top"><ShieldCheck/><div><strong>Link {shares.length-i}</strong><span title={url}>{url}</span></div></div>
      <ShareBadges s={s}/>
      {revokeFor===s.token
       ?<div className="share-confirm"><span>Revoke this link? Anyone using it loses access.</span>
         <div className="row gap"><button className="btn sm" onClick={()=>setRevokeFor("")}>Keep</button><button className="btn sm danger" onClick={()=>revoke(s)}>Revoke</button></div></div>
       :<div className="share-buttons">
         <button className="btn sm primary" onClick={()=>copy(s)}>{copied===s.token?<Check/>:<Copy/>}{copied===s.token?"Copied":"Copy"}</button>
         <button className={"btn sm"+(qrFor===s.token?" active":"")} aria-pressed={qrFor===s.token} onClick={()=>setQrFor(qrFor===s.token?"":s.token)}><QrCode/>QR</button>
         <a className="btn sm" href={url} target="_blank" rel="noopener noreferrer"><ExternalLink/>Open</a>
         <button className="btn sm danger-text" onClick={()=>setRevokeFor(s.token)}><Trash2/>Revoke</button>
        </div>}
      {qrFor===s.token&&<QrBlock url={url}/>}
     </div>;
    })}
   </div>
  </div>}

  <div className="mfoot">
   {view==="create"&&<>
    <button className="btn" onClick={()=>shares.length?setView("list"):onClose()}>{shares.length?"Back":"Cancel"}</button>
    <span className="sp"/>
    <button className="btn primary" disabled={busy} onClick={create}><Share2/>{busy?"Creating…":"Create share"}</button>
   </>}
   {view==="created"&&<>
    <button className="btn" onClick={()=>setView("create")}><Plus/>Another link</button>
    <span className="sp"/>
    <button className="btn primary" onClick={onClose}>Done</button>
   </>}
   {view==="list"&&<>
    <button className="btn" onClick={()=>setView("create")}><Plus/>Create another</button>
    <span className="sp"/>
    <button className="btn primary" onClick={onClose}>Done</button>
   </>}
   {view==="loading"&&<><span className="sp"/><button className="btn" onClick={onClose}>Close</button></>}
  </div>
 </Modal>;
}

/* ===== Sort dropdown (replaces the cramped native <select>) ===== */
function SortMenu({value,onChange}){
 const[open,setOpen]=useState(false),[pos,setPos]=useState(null),btn=useRef();
 const cur=SORTS.find(x=>x[0]===value)||SORTS[0];
 const toggle=()=>{
  if(open){setOpen(false);return}
  const r=btn.current.getBoundingClientRect(),w=Math.max(208,r.width);
  setPos({top:r.bottom+6,left:Math.max(8,Math.min(window.innerWidth-w-8,r.right-w)),width:w});
  setOpen(true);
 };
 useEffect(()=>{
  if(!open)return;
  const key=e=>{if(e.key==="Escape")setOpen(false)},close=()=>setOpen(false);
  window.addEventListener("keydown",key);window.addEventListener("resize",close);
  return()=>{window.removeEventListener("keydown",key);window.removeEventListener("resize",close)};
 },[open]);
 return <>
  <button ref={btn} type="button" className={"sort-btn"+(open?" open":"")} aria-haspopup="listbox" aria-expanded={open} title="Sort order" onClick={toggle}>
   <ArrowUpDown/><span className="sort-label">{cur[1]}</span><ChevronDown className="sort-chev"/>
  </button>
  {open&&pos&&createPortal(<div className="sort-scrim" onMouseDown={()=>setOpen(false)}>
   <div className="sort-pop" role="listbox" aria-label="Sort by" style={{top:pos.top,left:pos.left,minWidth:pos.width}} onMouseDown={e=>e.stopPropagation()}>
    {SORTS.map(([v,l])=><button key={v} type="button" role="option" aria-selected={v===value} className={v===value?"on":""} onClick={()=>{onChange(v);setOpen(false)}}>
     <span>{l}</span>{v===value&&<Check/>}
    </button>)}
   </div>
  </div>,document.body)}
 </>;
}

export function ShareCenter({selection,toast,onBrowse,onSelectionConsumed,onFilesChanged}){
 const[shares,setShares]=useState([]);
 const[selected,setSelected]=useState(null);
 const[loading,setLoading]=useState(true);
 const[busy,setBusy]=useState(false);
 const[expiry,setExpiry]=useState("86400");
 const[password,setPassword]=useState("");
 const[limit,setLimit]=useState("");
 const[one,setOne]=useState(false);
 const[copied,setCopied]=useState("");
 const[creating,setCreating]=useState(false);
 const[source,setSource]=useState("dumpbox");
 const[result,setResult]=useState(null);
 const[deviceFiles,setDeviceFiles]=useState([]);
 const devXhrs=useRef({});
 const devQueue=useRef(createDeviceQueue());
 const devRunning=useRef(false);
 const[qrOpen,setQrOpen]=useState(false);
 const[revokeTarget,setRevokeTarget]=useState(null);
 const[detailOpen,setDetailOpen]=useState(false);

 const load=useCallback(async()=>{
  try{
   const j=await api("/dumpbox/api/shares");
   const now=Date.now();
   const active=(j.shares||[]).filter(s=>
    !s.revoked &&
    (!s.expiresAt||new Date(s.expiresAt).getTime()>now) &&
    !(s.oneTime&&Number(s.downloadCount||0)>=1) &&
    !(s.maxDownloads&&Number(s.downloadCount||0)>=Number(s.maxDownloads))
   );
   setShares(active);
   setSelected(prev=>prev?active.find(x=>x.token===prev.token)||null:(active[0]||null));
  }catch(e){toast(e.message||"Could not load shares","error")}
  finally{setLoading(false)}
 },[toast]);

 useEffect(()=>{load()},[load]);
 useEffect(()=>{
  if(selection.length){
   setSource("dumpbox");setResult(null);setCreating(true);
  }
 },[selection]);
 useEffect(()=>{setQrOpen(false)},[selected?.token]);



 const o={expiry,setExpiry,password,setPassword,limit,setLimit,one,setOne};
 const resetForm=()=>{setPassword("");setLimit("");setOne(false);setExpiry("86400")};
 const optionPayload=()=>({
  expiresIn:expiry==="never"?null:Number(expiry),
  password:password.trim()||undefined,
  maxDownloads:one?undefined:(limit?Number(limit):undefined),
  oneTime:one
 });

 const closeCreate=()=>{
  if(busy)return;
  setCreating(false);setResult(null);setDeviceFiles(devQueue.current.clear());setSource("dumpbox");
  if(onSelectionConsumed)onSelectionConsumed();
 };

 const openCreate=()=>{
  setResult(null);setDeviceFiles(devQueue.current.clear());
  setSource("dumpbox");
  setCreating(true);
 };

 const patchDevice=(key,p)=>setDeviceFiles(devQueue.current.patch(key,p));

 const pumpDevice=()=>{
  if(devRunning.current)return;
  const next=devQueue.current.next();
  if(!next)return;
  devRunning.current=true;
  const key=next.key;
  patchDevice(key,{status:"uploading",pct:0,err:""});
  const file=next.file;
  const x=new XMLHttpRequest(),fd=new FormData();
  fd.append("files",file);
  fd.append("folder","");
  devXhrs.current[key]=x;
  x.open("POST","/dumpbox/api/upload");
  x.upload.onprogress=e=>{if(e.lengthComputable)patchDevice(key,{pct:e.loaded/e.total*100})};
  x.onload=()=>{
   delete devXhrs.current[key];
   devRunning.current=false;
   if(x.status>=200&&x.status<300){
    let fileId=null;
    try{const j=JSON.parse(x.responseText);const c=j?.ids?.[0]??(j.files||j[0]||[])[0];fileId=(c&&typeof c==="object")?c.id:c}catch{}
    if(fileId){patchDevice(key,{status:"done",pct:100,id:fileId});pumpDevice();return}
    patchDevice(key,{status:"error",err:"The server did not confirm the upload."});
   }else{
    let m="Upload failed";
    try{m=JSON.parse(x.responseText).error||m}catch{}
    if(x.status===401)m="Session expired";
    patchDevice(key,{status:"error",err:m});
   }
  };
  x.onerror=()=>{delete devXhrs.current[key];devRunning.current=false;patchDevice(key,{status:"error",err:"Network error"});pumpDevice()};
  x.onabort=()=>{delete devXhrs.current[key];devRunning.current=false;patchDevice(key,{status:"cancelled"});pumpDevice()};
  x.send(fd);
 };

 const addDeviceFiles=list=>{
  /* The queue wraps raw Files itself; pre-wrapping here double-wraps and appends an object instead of a File. */
  setDeviceFiles(devQueue.current.add(list));
  pumpDevice();
 };

 const cancelDevice=key=>{const x=devXhrs.current[key];if(x)x.abort();else patchDevice(key,{status:"cancelled"})};
 const retryDevice=key=>{patchDevice(key,{status:"queued"});pumpDevice()};
 const deviceAllDone=deviceFiles.length>0&&deviceFiles.every(x=>x.status==="done");
 const deviceBusy=deviceFiles.some(x=>x.status==="uploading"||x.status==="queued");

 const finishCreated=async share=>{
  setResult(share);
  setSelected(share);
  resetForm();
  await load();
 };

 const create=async()=>{
  if(busy)return;
  if(source!=="device"&&!selection.length)return;
  if(source==="device"&&!deviceAllDone)return;
  setBusy(true);
  try{
   if(source==="device"){
    /* 1. upload the selected device files with the normal secure pipeline, 2. share the managed copies */
    const j=await api("/dumpbox/api/shares",{json:{
     files:deviceFiles.filter(x=>x.status==="done").map(x=>x.id),
     ...optionPayload()
    }});
    if(!j?.share?.token)throw new Error("The server did not return a share link");
    if(onFilesChanged)onFilesChanged();
    setDeviceFiles(devQueue.current.clear());
    await finishCreated(j.share);
    toast("Files uploaded and shared","ok");
   }else{
    const j=await api("/dumpbox/api/shares",{json:{
     files:selection.filter(x=>x.type==="file").map(x=>x.id),
      folders:selection.filter(x=>x.type==="folder").map(x=>x.id),
     ...optionPayload()
    }});
    if(!j?.share?.token)throw new Error("The server did not return a share link");
    if(onSelectionConsumed)onSelectionConsumed();
    await finishCreated(j.share);
    toast(selection.length>1?"Share created for selected items":"Share created","ok");
   }
  }catch(e){toast(e.message||"Could not create share","error")}
  finally{setBusy(false)}
 };

 const doRevoke=async token=>{
  try{
   await api("/dumpbox/api/shares/"+encodeURIComponent(token),{method:"DELETE"});
   setShares(prev=>{const rest=prev.filter(x=>x.token!==token);setSelected(cur=>cur?.token===token?(rest[0]||null):cur);return rest});
   setDetailOpen(false);
   toast("Share revoked","ok");
  }catch(e){toast(e.message||"Could not revoke share","error")}
 };

 const url=shareLink;
 const copy=async s=>{
  if(await copyText(url(s))){
   setCopied(s.token);setTimeout(()=>setCopied(""),1500);toast("Share link copied","ok");
  }else toast("Could not copy. Select the link and copy it manually.","error");
 };

 const itemLines=s=>{
  if(!s)return[];
  if(s.type==="bundle")return s.items||[];
  if(s.type==="folder")return[{type:"folder",name:s.name,size:s.size,fileCount:s.fileCount}];
  return[{type:"file",name:s.name,size:s.size,mime:s.mime}];
 };
 const countOf=s=>s.type==="bundle"?(s.items||[]).length:s.type==="folder"?Number(s.fileCount||0):1;
 const countLabel=s=>s.type==="folder"?`Folder · ${countOf(s)} file${countOf(s)===1?"":"s"}`:`${countOf(s)} item${countOf(s)===1?"":"s"}`;
 const createdOn=s=>s.createdAt?new Date(s.createdAt).toLocaleDateString([],{day:"numeric",month:"short",year:"numeric"}):"";
 const expiryInfo=s=>{
  if(!s.expiresAt)return{t:"No expiry",warn:false};
  const ms=new Date(s.expiresAt).getTime()-Date.now();
  if(ms<=0)return{t:"Expired",warn:true};
  const m=Math.floor(ms/60000),h=Math.floor(m/60),d=Math.floor(h/24);
  return{t:d>=1?`${d}d left`:h>=1?`${h}h left`:`${Math.max(1,m)}m left`,warn:ms<3600000};
 };
 const downloadsOf=s=>`${s.downloadCount||0}${s.maxDownloads?` / ${s.maxDownloads}`:""}`;
 const securityOf=s=>{
  const p=[];if(s.passwordRequired)p.push("Password");if(s.oneTime)p.push("One-time");
  return p.length?p.join(" · "):"Anyone with link";
 };
 const iconFor=s=>s.type==="bundle"?<Archive/>:s.type==="folder"?<Folder/>:<KIcon k={kindOf({mime:s.mime,original_name:s.name})}/>;
 const sel=selected;

 return <section className="sc">
  <div className="sc-head">
   <div><h1>Shares</h1><p>Manage your active share links</p></div>
   <button className="btn primary" onClick={openCreate} disabled={busy}>
    {selection.length>0?<><Share2/>Share Selection ({selection.length})</>:<><Plus/>New Share</>}
   </button>
  </div>

  {loading?<div className="sc-empty"><div className="muted">Loading shares…</div></div>
  :shares.length===0?<div className="sc-empty">
    <div className="eicon"><Share2/></div>
    <h2>No active shares</h2>
    <p>Create a share to securely send files and folders.</p>
    <button className="btn primary" onClick={openCreate}><Plus/>Create Share</button>
   </div>
  :<div className="sc-body">
   <div className="sc-list">
    {shares.map(s=>{const ex=expiryInfo(s);return <button key={s.token} className={"sc-card"+(sel?.token===s.token?" on":"")} onClick={()=>{setSelected(s);setDetailOpen(true)}}>
     <div className="sc-ico">{iconFor(s)}</div>
     <div className="sc-card-body">
      <strong title={s.name}>{s.name}</strong>
      <span className="sc-sub">{countLabel(s)} · {createdOn(s)}</span>
      <span className="sc-badges">
       <span className={"sc-badge"+(ex.warn?" warn":"")}><Clock/>{ex.t}</span>
       <span className="sc-badge"><Download/>{downloadsOf(s)}</span>
       {s.passwordRequired&&<span className="sc-badge"><Lock/>Password</span>}
       {s.oneTime&&<span className="sc-badge"><ShieldCheck/>One-time</span>}
      </span>
     </div>
    </button>})}
   </div>

   <div className={"sc-detail"+(detailOpen?" open":"")}>
    <button className="btn sm sc-back" onClick={()=>setDetailOpen(false)}><ChevronLeft/>Back</button>
    {sel?<>
     <div className="sc-dhead">
      <div className="sc-ico big">{iconFor(sel)}</div>
      <div className="sc-dtitle"><h2 title={sel.name}>{sel.name}</h2><p>{countLabel(sel)} · Created {createdOn(sel)}</p></div>
     </div>
     <div className="sc-actions">
      <button className="btn primary" onClick={()=>copy(sel)}><Copy/>{copied===sel.token?"Copied":"Copy Link"}</button>
      <a className="btn" href={url(sel)} target="_blank" rel="noreferrer"><ExternalLink/>Open</a>
      <button className={"btn"+(qrOpen?" active":"")} aria-pressed={qrOpen} onClick={()=>setQrOpen(v=>!v)} title="Show QR code"><QrCode/>QR</button>
      <button className="btn danger outline" onClick={()=>setRevokeTarget(sel)}><Trash2/>Revoke</button>
     </div>
     <div className="sc-url"><Link2/><input readOnly value={url(sel)} onFocus={e=>e.target.select()} aria-label="Share link"/><button className="btn sm" onClick={()=>copy(sel)}><Copy/></button></div>
     {qrOpen&&<QrBlock url={url(sel)}/>}
     <div className="sc-meta">
      <div><small>Expiry</small><strong>{sel.expiresAt?new Date(sel.expiresAt).toLocaleString([],{day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"}):"Never"}</strong></div>
      <div><small>Downloads</small><strong>{downloadsOf(sel)}</strong></div>
      <div><small>Security</small><strong>{securityOf(sel)}</strong></div>
     </div>
     <div className="sc-items-head">Included items <span>{countOf(sel)}</span></div>
     <div className="sc-items">{itemLines(sel).map((x,i)=><div key={x.type+":"+x.id+":"+i} className="sc-item">
       <div className="sc-ico sm">{x.type==="folder"?<Folder/>:<KIcon k={kindOf({mime:x.mime,original_name:x.name})}/>}</div>
       <strong title={x.name}>{x.name}</strong>
       <span>{x.type==="folder"?(x.fileCount!=null?`${x.fileCount} files`:"Folder"):fmt(x.size)}</span>
     </div>)}</div>
    </>:<div className="sc-nosel">Select a share to see its details</div>}
   </div>
  </div>}

  {creating&&<Modal onClose={closeCreate} cls="sc-modal">
   <div className="mhead">
    <div><h2>{result?"Share link ready":"New share"}</h2>
     <div className="muted sc-modal-sub">{result?result.name:source==="device"?"Upload files from this device, then share them":selection.length?`${selection.length} item${selection.length===1?"":"s"} · one link`:"Pick what to share"}</div></div>
    <button className="icon" onClick={closeCreate} aria-label="Close" disabled={busy}><X/></button>
   </div>

   {result?<div className="mbody">
     <div className="share-section">
      <label>Share link</label>
      <ShareLinkRow url={url(result)} copied={copied===result.token} onCopy={()=>copy(result)}/>
      <ShareBadges s={result}/>
     </div>
     <QrBlock url={url(result)}/>
    </div>
   :<div className="mbody">
     <div className="seg sc-source" role="tablist">
      <button type="button" role="tab" aria-selected={source==="dumpbox"} className={source==="dumpbox"?"on":""} onClick={()=>setSource("dumpbox")}>dumpbox Files</button>
      <button type="button" role="tab" aria-selected={source==="device"} className={source==="device"?"on":""} onClick={()=>setSource("device")}>This Device</button>
     </div>

     {source==="dumpbox"&&(selection.length
      ?<div className="sc-chosen">{selection.map(x=><div key={x.type+":"+x.id}><x.Icon/><span>{x.name}</span></div>)}</div>
      :<div className="sc-pick-empty">
        <p>Nothing selected yet. Choose files or folders in dumpbox, then press Share.</p>
        <button type="button" className="btn" onClick={()=>{closeCreate();if(onBrowse)onBrowse()}}><CheckSquare/>Choose in Files</button>
       </div>)}

     {source==="device"&&<div className="lf-picked">
      <label className="btn">
       <Upload/>Add files from this device
       <input type="file" multiple hidden onChange={e=>{addDeviceFiles(e.target.files);e.target.value=""}}/>
      </label>
      {deviceFiles.length===0&&<p className="lf-note muted">Files stay on this device until you choose them for sharing.</p>}
      {deviceFiles.length>0&&<div className="lf-list">
       {deviceFiles.map(x=><div key={x.key} className="lf-row list">
        <KIcon k={kindOf({original_name:x.name,mime:""})}/>
        <span className="lf-name">{x.name}</span>
        <span className="lf-size">{x.status==="done"?`${fmt(x.size)} · ready`:(x.status==="uploading"?`${Math.round(x.pct)}%`:(x.status==="error"?x.err:(x.status==="cancelled"?"Cancelled":"queued")))}</span>
        {(x.status==="uploading"||x.status==="queued")&&<button type="button" className="icon sm" onClick={()=>cancelDevice(x.key)} aria-label="Cancel upload"><X/></button>}
        {x.status==="error"&&<button type="button" className="btn sm" onClick={()=>retryDevice(x.key)}>Retry</button>}
        {x.status==="cancelled"&&<button type="button" className="btn sm" onClick={()=>retryDevice(x.key)}>Resume</button>}
       </div>)}
      </div>}
     </div>}

     {(source==="device"?deviceAllDone:selection.length>0)&&<ShareOptionsForm o={o}/>}
    </div>}

   <div className="mfoot">
    {result
     ?<><button className="btn" onClick={()=>{setResult(null);setDeviceFiles(devQueue.current.clear())}}><Plus/>Another</button><span className="sp"/><button className="btn primary" onClick={closeCreate}>Done</button></>
     :<><button className="btn" onClick={closeCreate} disabled={busy}>Cancel</button><span className="sp"/>
       <button className="btn primary" onClick={create} disabled={busy||deviceBusy||(source==="device"?!deviceAllDone:!selection.length)}>
        <Share2/>{busy?((source==="device"?"Sharing…":"Creating…")):(source==="device"?"Upload & Create Share":"Create Share")}
       </button></>}
   </div>
  </Modal>}

  {revokeTarget&&<Confirm onClose={()=>setRevokeTarget(null)} c={{title:"Revoke this share?",body:"The link stops working immediately. Anyone who has it will no longer be able to download.",label:"Revoke share",danger:true,run:()=>doRevoke(revokeTarget.token)}}/>}
 </section>;
}


function PublicShare({token}){
 const[share,setShare]=useState(null);
 const[shareItems,setShareItems]=useState([]);
 const[error,setError]=useState("");
 const[password,setPassword]=useState("");
 const[busy,setBusy]=useState(false);
 const[ready,setReady]=useState(false);

 useEffect(()=>{
  api("/dumpbox/api/public/share/"+encodeURIComponent(token))
   .then(j=>{
    setShare(j.share);
    setReady(true);
   })
   .catch(e=>{
    setError(e.message);
    setReady(true);
   });
 },[token]);

 const download=async()=>{
  setBusy(true);

  try{
   const r=await fetch(
    "/dumpbox/api/public/share/"+encodeURIComponent(token)+"/download",
    {
     method:"POST",
     credentials:"same-origin",
     headers:{"Content-Type":"application/json"},
     body:JSON.stringify({password})
    }
   );

   if(!r.ok){
    let j={};
    try{j=await r.json()}catch{}
    throw new Error(j.error||"Download failed");
   }

   const blob=await r.blob();
   const a=document.createElement("a");
   const u=URL.createObjectURL(blob);

   a.href=u;
   a.download=(share.type==="folder"||share.type==="bundle")
     ?`${share.name}.zip`
     :share.name;

   document.body.appendChild(a);
   a.click();
   a.remove();

   setTimeout(()=>URL.revokeObjectURL(u),1000);

   if(share.oneTime)
    setError("This one-time share has now been used.");
  }catch(e){
   setError(e.message);
  }finally{
   setBusy(false);
  }
 };

 if(!ready)
  return <div className="public-page">
   <div className="public-card">
    <div className="public-logo"><Mark/>dumpbox</div>
    <div className="public-loading">Loading share…</div>
   </div>
  </div>;

 if(error&&!share)
  return <div className="public-page">
   <div className="public-card">
    <div className="public-logo"><Mark/>dumpbox</div>
    <div className="public-error">
     <X/>
     <h1>Share unavailable</h1>
     <p>{error}</p>
    </div>
   </div>
  </div>;

 const isFolder=share.type==="folder";
 // Password-protected previews would need the password in the URL. Keep them
 // hidden until the download flow can send the password in a request body.
 const preview=!isFolder&&!share.passwordRequired&&(share.mime?.startsWith("image/")||share.mime==="application/pdf");

 return <div className="public-page">
  <div className="public-card">
   <div className="public-logo"><Mark/><span>dumpbox</span></div>

   <div className="public-icon">
    {isFolder?<Folder/>:<KIcon k={kindOf({mime:share.mime,original_name:share.name})}/>}
   </div>

   <h1>{share.name}</h1>
   <p className="public-size">
    {isFolder?"Folder · downloads as ZIP":fmt(share.size)}
   </p>

   {preview&&
    <div className="public-preview">
     {share.mime?.startsWith("image/")
      ?<img src={"/dumpbox/api/public/share/"+encodeURIComponent(token)+"/preview"} alt="" referrerPolicy="no-referrer"/>
      :<Suspense fallback={<p className="muted">Loading PDF…</p>}><PdfViewer src={"/dumpbox/api/public/share/"+encodeURIComponent(token)+"/preview"} name={share.name} onDownload={download}/></Suspense>
     }
    </div>
   }

   {share.passwordRequired&&
    <div className="public-password">
     <Lock/>
     <input
      type="password"
      value={password}
      onChange={e=>setPassword(e.target.value)}
      placeholder="Enter password"
      onKeyDown={e=>e.key==="Enter"&&download()}
     />
    </div>
   }

   {error&&<div className="err">{error}</div>}

   <button className="btn primary public-download" disabled={busy} onClick={download}>
    <Download/>
    {busy
      ?(isFolder?"Preparing ZIP…":"Preparing download…")
      :(isFolder?"Download folder":"Download file")
    }
   </button>

   <div className="public-meta">
    {share.expiresAt
      ?<span><Clock/>Expires {new Date(share.expiresAt).toLocaleString()}</span>
      :<span><Clock/>No expiry</span>
    }

    {share.oneTime
      ?<span><ShieldCheck/>One-time download</span>
      :share.maxDownloads
       ?<span><Download/>{share.maxDownloads} download limit</span>
       :null
    }
   </div>

   <div className="public-note">Shared securely with dumpbox</div>
  </div>
 </div>;
}


function DropRoom({initialCode=""}){
 const[code,setCode]=useState(initialCode.toUpperCase());
 const[room,setRoom]=useState(null);
 const[isOwner,setIsOwner]=useState(false);
 const[hours,setHours]=useState("24");
 const[busy,setBusy]=useState(false);
 const[error,setError]=useState("");
 const[files,setFiles]=useState([]);
 const[fileInput,setFileInput]=useState(null);
 const[uploading,setUploading]=useState(false);
 const[uploadPct,setUploadPct]=useState(0);
 const[created,setCreated]=useState(false);
 const[copied,setCopied]=useState(false);
 const[showRoomQR,setShowRoomQR]=useState(false);
  useEffect(()=>{if(!showRoomQR)return;const h=e=>{if(e.key==="Escape")setShowRoomQR(false)};addEventListener("keydown",h);return()=>removeEventListener("keydown",h)},[showRoomQR]);

 const loadRoom=useCallback(async(c)=>{
  const clean=String(c||"").trim().toUpperCase();
  if(!clean)return;
  setBusy(true);
  setError("");
  try{
   const j=await api("/dumpbox/api/rooms/"+encodeURIComponent(clean));
   setRoom(j);
   setIsOwner(Boolean(j.owner));
   setCode(j.code);
   setFiles(j.files||[]);
   setCreated(false);
  }catch(e){
   setRoom(null);
   setFiles([]);
   setError(e.message);
  }finally{setBusy(false)}
 },[]);

 useEffect(()=>{
  if(initialCode)loadRoom(initialCode);
 },[initialCode,loadRoom]);

 useEffect(()=>{
  if(!room)return;
  const timer=setInterval(()=>{
   const left=new Date(room.expiresAt)-new Date();
   if(left<=0){
    setError("This room has expired.");
    setRoom(null);
    setFiles([]);
    return;
   }
   setRoom(r=>r?{...r}:r);
  },1000);
  return()=>clearInterval(timer);
 },[room]);

 const remaining=()=>{
  if(!room)return "";
  const ms=Math.max(0,new Date(room.expiresAt)-Date.now());
  const total=Math.floor(ms/1000);
  const d=Math.floor(total/86400);
  const h=Math.floor((total%86400)/3600);
  const m=Math.floor((total%3600)/60);
  const sec=total%60;
  if(d)return `${d}d ${h}h ${m}m`;
  if(h)return `${h}h ${m}m ${sec}s`;
  return `${m}m ${sec}s`;
 };

 const create=async()=>{
  setBusy(true);
  setError("");
  try{
   const j=await api("/dumpbox/api/rooms/create",{json:{hours:Number(hours)}});
   setRoom({code:j.code,createdAt:j.createdAt,expiresAt:j.expiresAt,files:[]});
   setIsOwner(true);
   setCode(j.code);
   setFiles([]);
   setCreated(true);
  }catch(e){setError(e.message)}
  finally{setBusy(false)}
 };

 const open=async()=>{
  if(code.trim().length!==6){
   setError("Enter a 6-character room code.");
   return;
  }
  await loadRoom(code);
 };

 const roomUrl=room
  ?nativeServerPublicUrl(`r/${encodeURIComponent(room.code)}`)
  :"";

 const copy=async(text,msg)=>{
  const ok=await copyText(text);
  if(ok){
   setCopied(true);
   setTimeout(()=>setCopied(false),1600);
  }else{
   setError("Could not copy to clipboard. Select the room link and copy it manually.");
  }
 };

 const upload=async(list)=>{
  if(!room||!list?.length)return;
  setUploading(true);
  setUploadPct(0);
  setError("");

  const fd=new FormData();
  [...list].forEach(f=>fd.append("files",f));

  const x=new XMLHttpRequest();
  x.open("POST","/dumpbox/api/rooms/"+encodeURIComponent(room.code)+"/upload");
  x.upload.onprogress=e=>{
   if(e.lengthComputable)setUploadPct(e.loaded/e.total*100);
  };
  x.onload=async()=>{
   setUploading(false);
   if(x.status>=200&&x.status<300){
    try{
     const j=JSON.parse(x.responseText);
     setFiles(f=>[...(j.files||[]).map(x=>({...x,original_name:x.original_name||x.name,created_at:x.created_at||new Date().toISOString()})),...f]);
    }catch{}
   }else{
    try{
     const j=JSON.parse(x.responseText);
     setError(j.error||"Upload failed");
    }catch{setError("Upload failed")}
   }
  };
  x.onerror=()=>{
   setUploading(false);
   setError("Network error during upload.");
  };
  x.send(fd);
 };

 const removeFile=async(id)=>{
  try{
   await api("/dumpbox/api/rooms/"+encodeURIComponent(room.code)+"/files/"+id,{method:"DELETE"});
   setFiles(f=>f.filter(x=>x.id!==id));
  }catch(e){setError(e.message)}
 };

 const destroy=async()=>{
  if(!room)return;
  if(!confirm(`Delete Drop Room ${room.code} and all its files?`))return;
  try{
   await api("/dumpbox/api/rooms/"+encodeURIComponent(room.code),{method:"DELETE"});
   setRoom(null);
   setIsOwner(false);
   setFiles([]);
   setCreated(false);
   setCode("");
  }catch(e){setError(e.message)}
 };

 const formatSize=n=>{
  if(n<1024)return `${n} B`;
  if(n<1024*1024)return `${(n/1024).toFixed(1)} KB`;
  if(n<1024*1024*1024)return `${(n/1024/1024).toFixed(1)} MB`;
  return `${(n/1024/1024/1024).toFixed(2)} GB`;
 };

 const formatDate=s=>{const d=s?new Date(s):null;return d&&!isNaN(d)?d.toLocaleString():""};

 return <div className="room-page">
  <div className="room-head">
   <div>
    <h1><DoorOpen/>Drop Rooms</h1>
    <p className="muted">Temporary file rooms. Everything inside expires with the room.</p>
   </div>
  </div>

  {error&&<div className="err room-error">{error}</div>}

  {!room&&<div className="room-start-grid">
   <section className="room-card">
    <div className="room-card-icon"><DoorOpen/></div>
    <h2>Create a Drop Room</h2>
    <p className="muted">Create a temporary room and share the code or link with anyone.</p>

    <label>Room lifetime</label>
    <select className="field" value={hours} onChange={e=>setHours(e.target.value)}>
     <option value="1">1 hour</option>
     <option value="6">6 hours</option>
     <option value="24">24 hours</option>
     <option value="168">7 days</option>
    </select>

    <button className="btn primary wide" disabled={busy} onClick={create}>
     <DoorOpen/>{busy?"Creating…":"Create room"}
    </button>
   </section>

   <section className="room-card">
    <div className="room-card-icon"><Link2/></div>
    <h2>Join a Drop Room</h2>
    <p className="muted">Enter a 6-character room code to open an existing room.</p>

    <label>Room code</label>
    <input
     className="field room-code-input"
     value={code}
     maxLength={6}
     placeholder="ABC123"
     onChange={e=>setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g,""))}
     onKeyDown={e=>e.key==="Enter"&&open()}
    />

    <button className="btn wide" disabled={busy||code.length!==6} onClick={open}>
     <Link2/>{busy?"Opening…":"Open room"}
    </button>
   </section>
  </div>}

  {showRoomQR&&room&&<Modal onClose={()=>setShowRoomQR(false)} cls="sm">
   <div className="mhead"><div><h2>Drop Room QR</h2><div className="muted">Scan to open this room</div></div><button className="icon" aria-label="Close QR" onClick={()=>setShowRoomQR(false)}><X/></button></div>
   <div className="mbody" style={{display:"grid",justifyItems:"center",gap:14}}>
    <div className="qr-box"><QRCodeCanvas value={roomUrl} size={220} bgColor="#fff" fgColor="#000" level="M"/></div>
    <div className="muted" style={{wordBreak:"break-all",textAlign:"center",fontSize:12}}>{roomUrl}</div>
    <button className="btn" onClick={()=>copy(roomUrl,"")}><Copy/>{copied?"Copied":"Copy link"}</button>
   </div>
  </Modal>}

  {room&&<section className="room-active">
   <div className="room-active-head">
    <div>
     <div className="room-label">DROP ROOM</div>
     <div className="room-code">{room.code}</div>
     <div className="muted">Created {formatDate(room.createdAt)}</div>
    </div>

    <div className="room-actions">
     <div className="room-expiry">
      <Timer/>
      <span><small>Expires in</small><strong>{remaining()}</strong></span>
     </div>
     <button className="btn" onClick={()=>copy(roomUrl,"")}><Copy/>{copied?"Copied":"Copy link"}</button>
     <button className="btn" onClick={()=>setShowRoomQR(true)}>QR</button>
     {isOwner&&<button className="btn danger" onClick={destroy}><TrashIcon/>Delete room</button>}
    </div>
   </div>

   <div className="room-share">
    <Link2/>
    <span>{roomUrl}</span>
    <button className="btn" onClick={()=>copy(roomUrl,"")}><Copy/>Copy</button>
   </div>

   <div
    className="room-dropzone"
    role="button"
    tabIndex={0}
    aria-label="Upload files"
    onKeyDown={e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();fileInput?.click()}}}
    onDragOver={e=>{e.preventDefault()}}
    onDrop={e=>{e.preventDefault();upload(e.dataTransfer.files)}}
    onClick={()=>fileInput?.click()}
   >
    <Upload/>
    <h2>Drop files here</h2>
    <p className="muted">or click to choose files</p>
    <span>Maximum 2 GB per file · 10 GB per room</span>
    <input
     type="file"
     multiple
     hidden
     ref={setFileInput}
     accept="*/*"
     onChange={e=>{upload(e.target.files);e.target.value=""}}
    />
   </div>

   {uploading&&<div className="room-upload">
    <div className="room-upload-top">
     <strong>Uploading…</strong>
     <span>{Math.round(uploadPct)}%</span>
    </div>
    <div className="bar"><i style={{width:uploadPct+"%"}}/></div>
   </div>}

   <div className="room-files-head">
    <strong>{files.length} file{files.length===1?"":"s"}</strong>
    <span className="muted">Files disappear when this room expires.</span>
   </div>

   {files.length===0
    ?<div className="room-empty"><DoorOpen/><p>No files in this room yet.</p></div>
    :<div className="room-files">
     {files.map(f=><div className="room-file" key={f.id}>
      <div className="room-file-icon"><KIcon k={kindOf({mime:f.mime,original_name:f.original_name})}/></div>
      <div className="room-file-info">
       <strong title={f.original_name}>{f.original_name}</strong>
       <span>{formatSize(f.size)} · {formatDate(f.created_at)}</span>
      </div>
      <div className="room-file-actions">
       {f.mime?.startsWith("image/")||f.mime==="application/pdf"
        ?<a className="btn" href={"/dumpbox/api/rooms/"+encodeURIComponent(room.code)+"/files/"+f.id+"/preview"} target="_blank" rel="noreferrer"><ExternalLink/>Preview</a>
        :null}
       <a className="btn" href={"/dumpbox/api/rooms/"+encodeURIComponent(room.code)+"/files/"+f.id+"/download"}><Download/>Download</a>
       {isOwner&&<button className="btn danger" onClick={()=>removeFile(f.id)}><TrashIcon/>Delete</button>}
      </div>
     </div>)}
    </div>}
  </section>}
 </div>;
}


function FMMenu({m,tab,act,close,onMoveFile,onCopyFile,onRenameFolder,onMoveFolder,onShareSelection,multi}){
 if(!m)return null;

 const f=m.f;

 const menu=(
  <>
   <div
    className="fm-menu-backdrop" aria-hidden="true"
    onMouseDown={close}
   />

   <div
    className="fm-context-menu" role="menu"
    style={{
      position:"fixed",
      left:Math.max(8,Math.min(m.x,window.innerWidth-220)),
      top:Math.max(8,Math.min(m.y,window.innerHeight-360)),
      zIndex:2147483647
    }}
    onMouseDown={e=>e.stopPropagation()}
    onClick={e=>e.stopPropagation()}
   >
    {m.folder ? (
     <>
      <button className="mi" role="menuitem" onClick={()=>{close();act("openFolder",f)}}>
       <ExternalLink/><span>Open</span>
      </button>
      <button className="mi" role="menuitem" onClick={()=>{close();onRenameFolder(f)}}>
       <Pencil/><span>Rename</span>
      </button>
      <button className="mi" role="menuitem" onClick={()=>{close();onMoveFolder(f)}}>
       <Move/><span>Move to…</span>
      </button>
      <button className="mi" role="menuitem" onClick={()=>{close();act("copyFolder",f)}}>
       <CopyPlus/><span>Make a copy</span>
      </button>
      <button className="mi" role="menuitem" onClick={()=>{close();act("zipFolder",f)}}>
       <Archive/><span>Download as ZIP</span>
      </button>
      <button className="mi" role="menuitem" onClick={()=>{close();multi?onShareSelection():act("shareFolder",f)}}>
       <Share2/><span>{multi?"Share selected":"Share folder"}</span>
      </button>

      <div className="msep"/>

      <button className="mi" role="menuitem" onClick={()=>{close();act("trashFolder",f)}}>
       <Trash2/><span>Move folder to Trash</span>
      </button>

      <button
       className="mi danger" role="menuitem"
       onClick={()=>{
        close();
        act("deleteFolder",f);
       }}
      >
       <Trash2/><span>Delete folder permanently</span>
      </button>
     </>
    ) : (
     <>
      <button className="mi" role="menuitem" onClick={()=>{close();act("open",f)}}>
       <ExternalLink/><span>Open</span>
      </button>

      <button className="mi" role="menuitem" onClick={()=>{close();act("download",f)}}>
       <Download/><span>Download</span>
      </button>

      {tab!=="trash" && <>
       <button className="mi" role="menuitem" onClick={()=>{close();act("zip",f)}}>
        <Archive/><span>Download as ZIP</span>
       </button>

       <button className="mi" role="menuitem" onClick={()=>{close();onMoveFile(f)}}>
        <Move/><span>Move to…</span>
       </button>

       <button className="mi" role="menuitem" onClick={()=>{close();onCopyFile(f)}}>
        <CopyPlus/><span>Copy to…</span>
       </button>

       <button className="mi" role="menuitem" onClick={()=>{close();multi?onShareSelection():act("share",f)}}>
        <Share2/><span>{multi?"Share selected":"Share"}</span>
       </button>

       <button className="mi" role="menuitem" onClick={()=>{close();act("rename",f)}}>
        <Pencil/><span>Rename</span>
       </button>

       <div className="msep"/>

       <button className="mi danger" role="menuitem" onClick={()=>{close();act("trash",f)}}>
        <Trash2/><span>Move to Trash</span>
       </button>
      </>}

      {tab==="trash" && <>
       <button className="mi" role="menuitem" onClick={()=>{close();act("restore",f)}}>
        <RotateCcw/><span>Restore</span>
       </button>

       <button className="mi danger" role="menuitem" onClick={()=>{close();act("delete",f)}}>
        <Trash2/><span>Delete permanently</span>
       </button>
      </>}
     </>
    )}
   </div>
  </>
 );

 return createPortal(menu,document.body);
}

export function FileManagerApp({nativeSessionPersisted=true}={}){
 const[sess,setSess]=useState(null),[sessErr,setSessErr]=useState(""),[sessTry,setSessTry]=useState(0),[profile,setProfile]=useState(null),[sys,setSys]=useState(null);
 const[tab,setTab]=useState("all");
 useEffect(()=>{if(new URLSearchParams(location.search).has("join"))setTab("local")},[]);
 const[active,setActive]=useState([]);
 const[trash,setTrash]=useState([]);
 const[listStatus,setListStatus]=useState("loading"); /* loading | ready | error */
 const[listError,setListError]=useState("");
 const[storage,setStorage]=useState({active:{n:0,c:0},trash:{n:0,c:0}});
 const[currentFolder,setCurrentFolder]=useState("");
/* DUMPBOX FILE MANAGER NAVIGATION */

const [fmHistory,setFmHistory]=useState([""]);
const [fmHistoryIndex,setFmHistoryIndex]=useState(0);



const fmGoTo=(target,addHistory=true)=>{
  const next=String(target??"")
    .replace(/\\/g,"/")
    .replace(/^\/+|\/+$/g,"")
    .replace(/\/+/g,"/");

  if(next===currentFolder){
    fmClearSelection();
    return;
  }

  if(addHistory){
    const history=fmHistory.slice(0,fmHistoryIndex+1);
    history.push(next);
    setFmHistory(history);
    setFmHistoryIndex(history.length-1);
  }

  setCurrentFolder(next);
  setQ("");
  fmClearSelection();

  // DUMP is its own folder workspace. Always load the exact
  // folder path so nested folders render correctly.
  if(next===DUMP_PATH || next.startsWith(DUMP_PATH+"/")){
    loadFolders(next);
  }
};

const openFolder=(folder)=>{
  let next=typeof folder==="string"
    ? folder
    : folder?.path;

  if(next==null)return;
  next=String(next);

  // Virtual root rows are displayed in the file manager; clicking one should
  // switch to that workspace rather than navigating to a plain folder path.
  if(next===VIRTUAL_DUMP)return go("dump");
  if(next===VIRTUAL_FILES)return go("all");

  fmGoTo(next,true);
};

const navigateFolder=(path)=>{
  fmGoTo(path,true);
};

const fmBack=()=>{
  if(fmHistoryIndex<=0)return;

  const index=fmHistoryIndex-1;

  setFmHistoryIndex(index);
  setCurrentFolder(fmHistory[index]||"");
  setQ("");
  fmClearSelection();
};

const fmForward=()=>{
  if(fmHistoryIndex>=fmHistory.length-1)return;

  const index=fmHistoryIndex+1;

  setFmHistoryIndex(index);
  setCurrentFolder(fmHistory[index]||"");
  setQ("");
  fmClearSelection();
};

const fmUp=()=>{
  if(!currentFolder)return;

  const parts=currentFolder.split("/").filter(Boolean);
  parts.pop();

  fmGoTo(parts.join("/"),true);
};

const goRoot=()=>{
  fmGoTo("",true);
};

const goBreadcrumb=(index)=>{
  const parts=currentFolder.split("/").filter(Boolean);

  if(index<0){
    fmGoTo("",true);
    return;
  }

  fmGoTo(parts.slice(0,index+1).join("/"),true);
};

const[fmSidebar,setFmSidebar]=useState(true);
 const[folders,setFolders]=useState([]);
 const[allFolders,setAllFolders]=useState([]);
 const[trashedFolders,setTrashedFolders]=useState([]);
 const[q,setQ]=useState("");
 const globalSearch=!!q.trim();
 const searchInputRef=useRef(null);
 const[prefs,setPrefsS]=useState(loadPrefs);
 /* SELECTION: `selectedKeys` ("file:ID" / "folder:ID") is the ONLY selection state.
    Everything else below is derived from it, so the pieces can never disagree. */
 const[selectedKeys,setSelectedKeys]=useState(()=>new Set());
 const[selectionMode,setSelectionMode]=useState(false);
 const[sharePick,setSharePick]=useState(false);
 const selected=useMemo(()=>new Set([...selectedKeys].filter(k=>k.startsWith("file:")).map(k=>Number(k.slice(5))).filter(Number.isFinite)),[selectedKeys]);
 const selectedFolder=useMemo(()=>{for(const k of selectedKeys)if(k.startsWith("folder:")){const n=Number(k.slice(7));if(Number.isFinite(n))return n}return null},[selectedKeys]);
 const sel=useMemo(()=>{
  if(selectionMode||selectedKeys.size!==1)return null;
  const k=[...selectedKeys][0];
  return k.startsWith("file:")?Number(k.slice(5)):null;
 },[selectedKeys,selectionMode]);
const[shareSelection,setShareSelection]=useState([]);
 const[selectionAnchor,setSelectionAnchor]=useState(null);
 const[selectionFocus,setSelectionFocus]=useState(null);
 const[ctx,setCtx]=useState(null);
 const[viewer,setViewer]=useState(null);
 const[rename,setRename]=useState(null);
 const[name,setName]=useState("");
 const[conf,setConf]=useState(null);
 const logoutPending=useRef(false);
 const[panel,setPanel]=useState(null);
 const[share,setShare]=useState(null);
 const[toasts,setToasts]=useState([]);
 const[downloads,dispatchDownloads]=useReducer(downloadsReducer,[]);
 const downloadControllers=useRef(new Map());
 const[ups,setUps]=useState([]);

 const cancelUpload=useCallback((id)=>{
  const xhr=xhrs.current[id];
  if(xhr){
   try{xhr.abort()}catch{}
   delete xhrs.current[id];
  }
  setUps(u=>u.map(x=>
   x.id===id && (x.status==="queued"||x.status==="uploading")
    ? {...x,status:"cancelled"}
    : x
  ));
 },[]);
 const[drag,setDrag]=useState(false),[moveDrag,setMoveDrag]=useState(null),[dropTarget,setDropTarget]=useState(null);
 const[folderModal,setFolderModal]=useState(null);
 const[folderName,setFolderName]=useState("");
 const[moveModal,setMoveModal]=useState(null);
 const[drawer,setDrawer]=useState(false);
 const[tip,setTip]=useState(null);
 const[upMenu,setUpMenu]=useState(false);
 useEffect(()=>{
  if(!upMenu)return;
  const down=e=>{if(!e.target.closest(".split-btn"))setUpMenu(false)};
  const key=e=>{if(e.key==="Escape"){e.stopPropagation();setUpMenu(false)}};
  document.addEventListener("mousedown",down);window.addEventListener("keydown",key,true);
  return()=>{document.removeEventListener("mousedown",down);window.removeEventListener("keydown",key,true)};
 },[upMenu]);
 /* Mobile navigation drawer: close on navigation, lock page scroll while open, Escape closes, desktop resize closes. */
 useEffect(()=>{setDrawer(false)},[tab,currentFolder]);
 useEffect(()=>{
  document.body.classList.toggle("drawer-open",drawer);
  if(!drawer)return;
  const key=e=>{if(e.key==="Escape"){e.stopPropagation();setDrawer(false)}};
  const mq=window.matchMedia("(min-width:768px)"),wide=()=>{if(mq.matches)setDrawer(false)};
  window.addEventListener("keydown",key,true);
  mq.addEventListener&&mq.addEventListener("change",wide);
  const t=setTimeout(()=>document.querySelector(".sidebar nav button")?.focus({preventScroll:true}),80);
  return()=>{clearTimeout(t);window.removeEventListener("keydown",key,true);mq.removeEventListener&&mq.removeEventListener("change",wide);document.body.classList.remove("drawer-open")};
 },[drawer]);
 const railTip=e=>{
  const b=e.target.closest&&e.target.closest("[data-tip]"),side=e.currentTarget;
  if(!b||window.innerWidth<768||side.getBoundingClientRect().width>120){setTip(null);return}
  const r=b.getBoundingClientRect();setTip({t:b.getAttribute("data-tip"),x:r.right+10,y:r.top+r.height/2});
 };
 const[filesOpen,setFilesOpen]=useState(()=>{try{return localStorage.getItem("dumpbox.filesOpen")!=="0"}catch{return true}});
 const[pendingMove,setPendingMove]=useState("");
 const[upSheet,setUpSheet]=useState(false);
 const[folderPick,setFolderPick]=useState(false);

 const pick=useRef(),mediaPick=useRef(),folderPickRef=useRef(),queue=useRef([]),running=useRef(0),xhrs=useRef({}),dc=useRef(0),nid=useRef(0);

 const prefsTimer=useRef(null);
  const prefsPending=useRef(null);
  const flushPrefs=useCallback(()=>{
    clearTimeout(prefsTimer.current);
    if(prefsPending.current){try{localStorage.setItem("dumpbox.prefs",JSON.stringify(prefsPending.current))}catch{}prefsPending.current=null}
  },[]);
  /* Appearance is per-user and shared across devices. localStorage stays the
     paint-time cache; this debounced PUT makes the server authoritative. */
  const appearanceVersion=useRef(0);
  const appearanceTimer=useRef(null);
  const appearancePending=useRef(null);
  const pushAppearance=useRef(()=>{});
  const flushAppearance=()=>{
    clearTimeout(appearanceTimer.current);
    const shared=appearancePending.current;appearancePending.current=null;
    if(!shared)return;
    saveAppearance(shared,appearanceVersion.current,true).then(r=>{appearanceVersion.current=r.version}).catch(err=>{
      if(err?.status===409&&Number.isSafeInteger(err.body?.version)){
        /* Another device won. Adopt its authoritative profile so the local
           theme matches the server and the next write uses the right version. */
        appearanceVersion.current=err.body.version;
        appearancePending.current=null;
        if(err.body.profile)adoptAppearanceRef.current(err.body.profile);
        toast("Appearance was changed on another device; showing the saved theme","info");
      }
      /* otherwise offline: local cache still works */
    });
  };
  pushAppearance.current=p=>{
    clearTimeout(appearanceTimer.current);
    const shared={...p};delete shared.nav; /* sidebar state is device-specific */
    appearancePending.current=shared;
    appearanceTimer.current=setTimeout(flushAppearance,700);
  };
  const setPrefs=p=>{
    setPrefsS(p);
    // Writes are debounced so live preview (e.g. colour picker drags) does not
    // hammer localStorage on every pointer move; the final value still persists.
    prefsPending.current=p;
    clearTimeout(prefsTimer.current);
    prefsTimer.current=setTimeout(flushPrefs,300);
    pushAppearance.current(p);
  };
  /* a change made in the last debounce window must survive closing the tab or app */
  useEffect(()=>{
    const hide=()=>{flushPrefs();if(document.visibilityState==="hidden")flushAppearance()};
    window.addEventListener("pagehide",hide);document.addEventListener("visibilitychange",hide);
    return()=>{window.removeEventListener("pagehide",hide);document.removeEventListener("visibilitychange",hide);hide()};
  },[flushPrefs]);
  /* Adopt the server profile, keeping genuinely device-specific navigation. */
  const adoptAppearance=useCallback(profile=>{
    if(!profile||typeof profile!=="object")return;
    setPrefsS(prev=>{
      const next={...prev,...profile,nav:prev.nav};
      try{localStorage.setItem("dumpbox.prefs",JSON.stringify(next))}catch{}
      return next;
    });
  },[]);
  const adoptAppearanceRef=useRef(adoptAppearance);
  adoptAppearanceRef.current=adoptAppearance;
  const syncAppearance=useCallback(async()=>{
    try{
      const d=await fetchAppearance();
      if(!Number.isSafeInteger(d?.version))return;
      if(d.version<appearanceVersion.current)return;
      appearanceVersion.current=d.version;
      if(d.profile)adoptAppearanceRef.current(d.profile);
      else setPrefsS(prev=>{
        /* No server profile yet (often a different account on this device):
           start from defaults instead of reusing the previous user's theme. */
        const next={...prev,...DEF,nav:prev.nav};
        try{localStorage.setItem("dumpbox.prefs",JSON.stringify(next))}catch{}
        appearancePending.current=null;
        return next;
      });
    }catch{/* offline: cached prefs stay in place */}
  },[]);
  useEffect(()=>{
    if(!sess?.authenticated){appearanceVersion.current=0;return}
    syncAppearance();
  },[sess?.authenticated,syncAppearance]);
  /* Font binaries follow the account: fetch them into the device cache so the
     selected uploaded font renders on every device. */
  useEffect(()=>{
    if(!sess?.authenticated)return;
    let live=true;
    (async()=>{
      try{const d=await fetchFonts();if(live)await cacheServerFonts(d?.fonts,addFontFile)}catch{}
    })();
    return()=>{live=false};
  },[sess?.authenticated]);
 const toast=useCallback((text,type="info")=>{
  const id=Math.random();
  setToasts(t=>[...t,{id,text,type}]);
  setTimeout(()=>setToasts(t=>t.filter(x=>x.id!==id)),3800);
 },[]);

 const load=useCallback(async()=>{
  setListStatus("loading");setListError("");
  try{
   const[a,t,s,tf]=await Promise.all([
    api("/dumpbox/api/files?trash=0"),
    api("/dumpbox/api/files?trash=1"),
    api("/dumpbox/api/storage"),
    api("/dumpbox/api/trash/folders")
   ]);
   setActive(a||[]);
   setTrash(t||[]);
   setTrashedFolders(tf?.data||[]);
   setStorage(s||{active:{n:0,c:0},trash:{n:0,c:0}});
   setListStatus("ready");
  }catch(e){
   if(e.status===401)setSess(s=>s&&{...s,authenticated:false});
   else{setListError(e.message||"Could not load your files.");setListStatus("error")}
  }
 },[toast]);

 const loadFolders=useCallback(async(pathValue=currentFolder)=>{
  try{
   const j=await api("/dumpbox/api/folders?local=1&path="+encodeURIComponent(pathValue||""));
   setFolders(j.folders||[]);
  }catch(e){toast(e.message,"error")}
 },[currentFolder,toast]);

 const loadAllFolders=useCallback(async()=>{
  try{
   const j=await api("/dumpbox/api/folders/all");
   setAllFolders(j.folders||[]);
  }catch(e){}
 },[]);

 const loadProfile=useCallback(async()=>{
  try{
   const p=await api("/dumpbox/api/profile");
   setProfile(p);
   setSess(s=>s&&{...s,user:{...s.user,username:p.username}});
  }catch{}
 },[]);

 useEffect(()=>{api("/dumpbox/api/session").then(j=>{setSessErr("");setSess(j)}).catch(()=>setSessErr("Could not reach the dumpbox server. Check that it is running, then try again."))},[sessTry]);
 // Browsers can restore this SPA from the back/forward cache without a reload;
 // re-check the session so a signed-out UI is never shown from a stale shell.
 useEffect(()=>{const onShow=e=>{if(e.persisted)setSessTry(v=>v+1)};window.addEventListener("pageshow",onShow);return()=>window.removeEventListener("pageshow",onShow)},[]);
 useEffect(()=>{
  if(sess?.authenticated){
   load();
   loadProfile();
   loadFolders(currentFolder);
   loadAllFolders();
   api("/dumpbox/api/system").then(setSys).catch(()=>{});
  }
 },[sess?.authenticated]);

 useEffect(()=>{
  if(sess?.authenticated&&tab!=="trash"&&tab!=="rooms"&&tab!=="local"&&tab!=="universal")loadFolders(currentFolder);
 },[currentFolder,tab,sess?.authenticated]);

 /* Leaving a view drops the selection; Shares/LocalDrop/Rooms also leave select mode. */
 useEffect(()=>{
  fmClearSelection();
  setCtx(null);
  if(tab==="shares"||tab==="local"||tab==="rooms"||tab==="universal")setSelectionMode(false);
 },[currentFolder,tab]);

 /* Drop selected ids that no longer exist (deleted, moved to Trash, emptied, folder removed). */
 useEffect(()=>{
  setSelectedKeys(prev=>{
   if(!prev.size)return prev;
   const fileIds=new Set([...(active||[]),...(trash||[])].map(f=>Number(f.id)));
   const folderIds=new Set([...(allFolders||[]),...(folders||[])].map(f=>Number(f.id)));
   const next=new Set([...prev].filter(k=>k.startsWith("file:")?fileIds.has(Number(k.slice(5))):k.startsWith("folder:")?folderIds.has(Number(k.slice(7))):false));
   return next.size===prev.size?prev:next;
  });
 },[active,trash,allFolders,folders]);

 /* uploaded font files live in IndexedDB; register them so the selected custom font can render */
 useEffect(()=>{loadCustomFonts(cleanCustomFonts(prefs.customFonts))},[prefs.customFonts]);
 useEffect(()=>{
  const r=document.documentElement;
  const mq=window.matchMedia?window.matchMedia("(prefers-color-scheme: light)"):null;
  const rawTheme=prefs.theme==="system"?(mq&&mq.matches?"light":"dark"):prefs.theme;
  r.dataset.theme=rawTheme;
  r.dataset.motion=prefs.motion||"system";
  applyAppearance(prefs,rawTheme==="light"?"light":"dark",rawTheme);
  r.style.fontSize={s:"14px",m:"15.5px",l:"17px"}[prefs.text]||"15.5px";
  document.body.dataset.density=prefs.density;
  document.body.dataset.tile=prefs.tile;
  if(prefs.theme!=="system"||!mq)return;
  const onChange=()=>{const t=mq.matches?"light":"dark";r.dataset.theme=t;applyAppearance(prefs,t,t)};
  if(mq.addEventListener){mq.addEventListener("change",onChange);return()=>mq.removeEventListener("change",onChange)}
 },[prefs]);

 /* Live updates: one SSE connection per tab. A mutation on any device
    (upload/trash/restore/rename/move/copy/folder/notes) broadcasts a
    tiny "change" event; this debounces and re-fetches just the lists
    already being requested elsewhere, so no new endpoints are hit. */
 const liveReloadRef=useRef(()=>{});
 liveReloadRef.current=kind=>{
  if(kind==="notes")return; // Notes re-fetches itself; nothing to do here
  load();
  if(tab!=="trash"&&tab!=="rooms"&&tab!=="local"&&tab!=="notes"&&tab!=="universal")loadFolders(currentFolder);
  loadAllFolders();
 };
 useEffect(()=>{
  if(!sess?.authenticated)return;
  let es,retryTimer,debounceTimer,closed=false;
  const schedule=kind=>{clearTimeout(debounceTimer);debounceTimer=setTimeout(()=>{
   if(closed)return;
   /* Appearance changes from another device must not reload file lists. */
   if(kind==="appearance")syncAppearance();else liveReloadRef.current(kind);
  },350)};
  const connect=()=>{
   es=new EventSource("/dumpbox/api/events");
   es.addEventListener("change",e=>{let kind;try{kind=JSON.parse(e.data).kind}catch{}schedule(kind)});
   es.onerror=()=>{es.close();if(!closed)retryTimer=setTimeout(connect,4000)};
  };
  connect();
  return()=>{closed=true;clearTimeout(retryTimer);clearTimeout(debounceTimer);es&&es.close()};
 },[sess?.authenticated,syncAppearance]);

 /* Filesystem watchers are optional, so poll the same lists at a calm cadence
    (and on focus) as a fallback for external SMB/WebDAV writes. */
 useEffect(()=>{
  if(!sess?.authenticated)return;
  const refresh=()=>{
   if(tab==="trash"||tab==="rooms"||tab==="local"||tab==="universal")return;
   load();
   if(tab!=="notes")loadFolders(currentFolder);
   loadAllFolders();
  };
  const timer=setInterval(refresh,15000);
  window.addEventListener("focus",refresh);
  return()=>{clearInterval(timer);window.removeEventListener("focus",refresh)};
 },[sess?.authenticated,tab,currentFolder,load,loadFolders,loadAllFolders]);

 useEffect(()=>{
  if(!sess?.authenticated)return;
  const has=e=>e.dataTransfer?.types?.includes("Files");
  const en=e=>{if(has(e)){e.preventDefault();dc.current++;setDrag(true)}};
  const ov=e=>has(e)&&e.preventDefault();
  const lv=e=>{
   if(has(e)){
    dc.current--;
    if(dc.current<=0){dc.current=0;setDrag(false)}
   }
  };
  const dr=e=>{
   if(has(e)){
    e.preventDefault();
    dc.current=0;
    setDrag(false);
    if(tab!=="trash"&&tab!=="rooms"&&tab!=="local"&&tab!=="universal")startUpload(e.dataTransfer.files,currentFolder);
    else toast("Files cannot be uploaded here","info");
   }
  };
  addEventListener("dragenter",en);
  addEventListener("dragover",ov);
  addEventListener("dragleave",lv);
  addEventListener("drop",dr);
  return()=>{
   removeEventListener("dragenter",en);
   removeEventListener("dragover",ov);
   removeEventListener("dragleave",lv);
   removeEventListener("drop",dr);
  };
 },[sess?.authenticated,tab,currentFolder]);

 const patch=(id,p)=>setUps(u=>u.map(x=>x.id===id?{...x,...p}:x));

 function pump(){
  while(running.current<3&&queue.current.length){
   const it=queue.current.shift();
   running.current++;
   send(it);
  }
 }

 function send(it){
   const x=new XMLHttpRequest(),fd=new FormData();
   for(const f of it.files||[])fd.append("files",f.file,f.name);
   fd.append("folder",it.folder||"");
   xhrs.current[it.id]=x;
   x.open("POST","/dumpbox/api/upload");
   patch(it.id,{status:"uploading"});
   x.upload.onprogress=e=>{
    if(e.lengthComputable)patch(it.id,{pct:e.loaded/e.total*100});
   };
   const fin=p=>{
    running.current--;
    delete xhrs.current[it.id];
    patch(it.id,p);
    pump();
   };
   x.onload=()=>{
    if(x.status>=200&&x.status<300){
     fin({status:"done",pct:100});
     load();
     loadFolders(currentFolder);
    }else{
     let m="Upload failed";
     try{m=JSON.parse(x.responseText).error||m}catch{}
     if(x.status===401)m="Session expired";
     fin({status:"error",err:m});
    }
   };
   x.onerror=()=>fin({status:"error",err:"Network error"});
   x.onabort=()=>fin({status:"cancelled"});
   x.send(fd);
  }

async function startUpload(list,baseFolder=""){
   const files=Array.from(list||[]);
   if(!files.length)return;

   const isFolderUpload=files.some(f=>f.webkitRelativePath);
   toast(isFolderUpload?"Uploading folder…":"Uploading…","info");

   const groups=new Map();

   if(isFolderUpload){
    for(const f of files){
     const rel=String(f.webkitRelativePath||f.name)
      .replaceAll("\\","/")
      .split("/")
      .filter(Boolean);

     if(rel.length<2){
      const key=baseFolder||"";
      if(!groups.has(key))groups.set(key,[]);
      groups.get(key).push({file:f,name:f.name});
      continue;
     }

     const folderParts=rel.slice(0,-1);
     const name=rel[rel.length-1];

     let folder=folderParts.join("/");
     if(baseFolder)folder=[baseFolder,folder].filter(Boolean).join("/");

     if(!groups.has(folder))groups.set(folder,[]);
     groups.get(folder).push({file:f,name});
    }
   }else{
    groups.set(baseFolder||"",files.map(f=>({file:f,name:f.name})));
   }

   for(const [folder,items] of groups){
    const id="u"+(++nid.current);
    const size=items.reduce((a,x)=>a+(x.file.size||0),0);
    const name=items.length===1?items[0].name:(folder?folderNameFromPath(folder):"Folder upload")+" ("+items.length+")";
    const item={id,status:"queued",pct:0,err:"",name,size,folder,files:items};
    queue.current.push(item);
    setUps(u=>[...u,item]);
   }
   pump();
  }
function folderNameFromPath(path){
  const p=String(path||"")
    .replace(/\\/g,"/")
    .replace(/^\/+|\/+$/g,"");

  if(!p)return "All Files";
  if(p==="@dump")return "DUMP";

  const parts=p.split("/").filter(Boolean);
  return parts[parts.length-1]||"All Files";
}

function folderParentPath(path){
 const parts=String(path||"").split("/").filter(Boolean);
 parts.pop();
 return parts.join("/");
}
















function openItemMenu(e,item,isFolder=false){
 e.preventDefault();
 e.stopPropagation();

 const r=e.currentTarget.getBoundingClientRect();
 const w=190;
 const h=isFolder?220:260;
 const gap=6;

 let x=r.right+gap;
 let y=r.top;

 if(x+w>window.innerWidth-8)
  x=r.left-w-gap;

 if(y+h>window.innerHeight-8)
  y=Math.max(8,window.innerHeight-h-8);

 setCtx({
  x:Math.max(8,x),
  y:Math.max(8,y),
  f:item,
  folder:isFolder
 });
}

function fmItems(){
  return [
    ...(visibleFolders||[]).map(f=>({
      key:"folder:"+f.id,
      type:"folder",
      id:f.id,
      data:f
    })),
    ...(list||[]).map(f=>({
      key:"file:"+f.id,
      type:"file",
      id:f.id,
      data:f
    }))
  ];
}

function fmCurrentSelection(){
  return new Set(selectedKeys);
}

function fmSetSelection(keys,anchor,focus){
  const next=new Set(keys);
  setSelectedKeys(next);

  if(anchor!==undefined){
    setSelectionAnchor(anchor);
  }

  if(focus!==undefined){
    setSelectionFocus(focus);
  }else if(anchor!==undefined){
    setSelectionFocus(anchor);
  }
}

function fmClearSelection(){
  clearTimeout(window.__dumpboxFolderClickTimer);
  window.__dumpboxFolderClickTimer=null;

  clearTimeout(window.__dumpboxFileClickTimer);
  window.__dumpboxFileClickTimer=null;

  setSelectedKeys(prev=>prev.size?new Set():prev);
  setSelectionAnchor(null);
  setSelectionFocus(null);
}

function ensureSelected(key){
  if(!selectedKeys.has(key))fmSetSelection(new Set([key]),key);
}


function fmVisibleKeys(){
  const keys=[];

  for(const f of (visibleFolders||[])){
    keys.push("folder:"+f.id);
  }

  for(const f of (list||[])){
    keys.push("file:"+f.id);
  }

  return keys;
}

function fmEnterSelectionMode(){
  fmClearSelection();
  setSelectionMode(true);
  setCtx(null);
  setViewer(null);
}

function fmExitSelectionMode(clear=true){
  setSharePick(false);
  setSelectionMode(false);
  setCtx(null);
  if(clear)fmClearSelection();
}
const fmExitSelection=fmExitSelectionMode;

/* "Done" in selection mode finishes the task the user started. When the
   selection was opened from the New Share chooser, hand the chosen items back
   to Share Center instead of only clearing the selection. */
function fmDoneSelection(){
  if(sharePick&&selectedKeys.size>0){openShareSelection();return}
  fmExitSelection(true);
}

function fmSelectAllVisible(){
  const keys=fmVisibleKeys();

  if(!keys.length){
    toast("There are no visible items to select.","info");
    return;
  }

  fmSetSelection(
    new Set(keys),
    keys[0],
    keys[keys.length-1]
  );
}

function fmToggleSelectionKey(key){
  const next=new Set(selectedKeys);

  if(next.has(key)){
    next.delete(key);
  }else{
    next.add(key);
  }

  if(!next.size){
    fmClearSelection();
    return;
  }

  fmSetSelection(next,key,key);
}

function fmSelect(item,e){
  const items=fmItems();
  const index=items.findIndex(x=>x.key===item.key);
  if(index<0)return;

  const ctrl=!!(e?.ctrlKey||e?.metaKey);
  const shift=!!e?.shiftKey;

  let keys=fmCurrentSelection();

  if(shift && selectionAnchor){
    const anchorIndex=items.findIndex(x=>x.key===selectionAnchor);

    if(anchorIndex>=0){
      const lo=Math.min(anchorIndex,index);
      const hi=Math.max(anchorIndex,index);

      if(!ctrl)keys=new Set();

      for(let i=lo;i<=hi;i++){
        keys.add(items[i].key);
      }

      fmSetSelection(keys,selectionAnchor);
      return;
    }
  }

  if(ctrl){
    if(keys.has(item.key)){
      keys.delete(item.key);
    }else{
      keys.add(item.key);
    }

    fmSetSelection(keys,selectionAnchor||item.key);
    return;
  }

  fmSetSelection(new Set([item.key]),item.key);
}

function fmSelectAll(){
  const items=fmItems();
  if(!items.length)return;

  fmSetSelection(
    new Set(items.map(x=>x.key)),
    selectionAnchor||items[0].key,
    items[items.length-1].key
  );
}


function fmKeyboardSelection(e){
  if(tab==="rooms")return;

  const t=e.target;

  if(
    t &&
    (
      t.tagName==="INPUT" ||
      t.tagName==="TEXTAREA" ||
      t.tagName==="SELECT" ||
      t.isContentEditable
    )
  )return;

  const items=fmItems();
  if(!items.length)return;

  const ctrl=e.ctrlKey||e.metaKey;

  if(ctrl && e.key.toLowerCase()==="a"){
    e.preventDefault();
    fmSelectAll();
    return;
  }

  if(e.key==="Escape"){
    if(document.querySelector(".scrim,.viewer,.msheet-scrim,.drawer-scrim"))return; /* Escape belongs to the open dialog */
    e.preventDefault();
    fmClearSelection();
    return;
  }

  const isGrid=prefs.view==="grid";

  // List view: vertical navigation only.
  // Grid view: all four directions.
  const validKeys=isGrid
    ?["ArrowLeft","ArrowRight","ArrowUp","ArrowDown","Home","End"]
    :["ArrowUp","ArrowDown","Home","End"];

  if(!validKeys.includes(e.key))return;

  e.preventDefault();

  let current=-1;

  if(selectionFocus){
    current=items.findIndex(x=>x.key===selectionFocus);
  }

  if(current<0 && selectionAnchor){
    current=items.findIndex(x=>x.key===selectionAnchor);
  }

  if(current<0){
    const keys=fmCurrentSelection();
    current=items.findIndex(x=>keys.has(x.key));
  }

  // Nothing selected yet.
  if(current<0){
    current=(e.key==="ArrowUp"||e.key==="ArrowLeft")
      ?items.length-1
      :0;
  }

  let nextIndex=current;

  if(e.key==="Home"){
    nextIndex=0;
  }else if(e.key==="End"){
    nextIndex=items.length-1;
  }else if(isGrid){
    let columns=1;

    const grid=document.querySelector(".fm-files.grid");

    if(grid){
      const children=[...grid.children].filter(el=>{
        const r=el.getBoundingClientRect();
        return r.width>0 && r.height>0;
      });

      if(children.length){
        const firstTop=children[0].getBoundingClientRect().top;

        columns=children.filter(el=>{
          const top=el.getBoundingClientRect().top;
          return Math.abs(top-firstTop)<5;
        }).length;
      }
    }

    columns=Math.max(1,columns);

    if(e.key==="ArrowLeft"){
      nextIndex=Math.max(0,current-1);
    }else if(e.key==="ArrowRight"){
      nextIndex=Math.min(items.length-1,current+1);
    }else if(e.key==="ArrowUp"){
      nextIndex=Math.max(0,current-columns);
    }else if(e.key==="ArrowDown"){
      nextIndex=Math.min(items.length-1,current+columns);
    }
  }else{
    if(e.key==="ArrowUp"){
      nextIndex=Math.max(0,current-1);
    }else if(e.key==="ArrowDown"){
      nextIndex=Math.min(items.length-1,current+1);
    }
  }

  if(nextIndex===current && !selectionAnchor){
    return;
  }

  const next=items[nextIndex];

  if(e.shiftKey){
    const anchorIndex=selectionAnchor
      ?items.findIndex(x=>x.key===selectionAnchor)
      :-1;

    const base=anchorIndex>=0
      ?anchorIndex
      :current;

    const lo=Math.min(base,nextIndex);
    const hi=Math.max(base,nextIndex);
    const range=new Set();

    for(let i=lo;i<=hi;i++){
      range.add(items[i].key);
    }

    fmSetSelection(range,items[base].key,next.key);
  }else{
    fmSetSelection(new Set([next.key]),next.key,next.key);
  }

  requestAnimationFrame(()=>{
    const el=document.querySelector(
      `[data-fm-item-key="${CSS.escape(next.key)}"]`
    );

    if(el){
      el.scrollIntoView({
        block:"nearest",
        inline:"nearest"
      });
    }
  });
}

const handleFolderClick=(e,f)=>{
  e.preventDefault();
  e.stopPropagation();

  const key="folder:"+f.id;

  if(selectionMode){
    fmToggleSelectionKey(key);
    return;
  }

  clearTimeout(window.__dumpboxFolderClickTimer);

  window.__dumpboxFolderClickTimer=setTimeout(()=>{
    window.__dumpboxFolderClickTimer=null;

    fmSelect({
      key,
      type:"folder",
      id:f.id,
      data:f
    },e);
  },250);
};

const handleFolderDoubleClick=(e,f)=>{
  e.preventDefault();
  e.stopPropagation();

  clearTimeout(window.__dumpboxFolderClickTimer);
  window.__dumpboxFolderClickTimer=null;

  if(selectionMode)return;

  openFolder(f);
};

const handleFileClick=(e,f)=>{
  e.preventDefault();
  e.stopPropagation();

  const key="file:"+f.id;

  if(selectionMode){
    fmToggleSelectionKey(key);
    return;
  }

  clearTimeout(window.__dumpboxFileClickTimer);

  window.__dumpboxFileClickTimer=setTimeout(()=>{
    window.__dumpboxFileClickTimer=null;

    fmSelect({
      key,
      type:"file",
      id:f.id,
      data:f
    },e);
  },250);
};

const handleFileDoubleClick=(e,f)=>{
  e.preventDefault();
  e.stopPropagation();

  clearTimeout(window.__dumpboxFileClickTimer);
  window.__dumpboxFileClickTimer=null;

  if(selectionMode)return;

  if(tab!=="trash")act("open",f);
};


async function moveFilesToFolder(ids,dest){
 const files=[...new Set(ids||[])].filter(Boolean);
 if(!files.length)return;
 try{
  for(const id of files){
   await api("/dumpbox/api/files/"+id+"/move",{json:{folder:dest||""}});
  }
  fmClearSelection();
  await load();
  await loadFolders(currentFolder);
  await loadAllFolders();
  toast(`${files.length} file${files.length===1?"":"s"} moved`,"ok");
 }catch(e){
  toast(e.message,"error");
 }
}

async function moveFolderToFolder(folder,dest){
 if(!folder)return;
 const target=String(dest||"");
 if(target===folder.path||target.startsWith(folder.path+"/")){
  toast("A folder cannot be moved inside itself","error");
  return;
 }
 try{
  await api("/dumpbox/api/folders/"+folder.id+"/move",{json:{folder:target}});
  fmClearSelection();
  await loadFolders(currentFolder);
  await loadAllFolders();
  toast("Folder moved","ok");
 }catch(e){
  toast(e.message,"error");
 }
}

function beginFileDrag(e,f){
 const ids=selected.has(f.id)?[...selected]:[f.id];
 e.dataTransfer.effectAllowed="move";
 e.dataTransfer.setData("application/x-dumpbox-files",JSON.stringify(ids));
 setMoveDrag({type:"files",ids});
}

function beginFolderDrag(e,f){
 e.dataTransfer.effectAllowed="move";
 e.dataTransfer.setData("application/x-dumpbox-folder",JSON.stringify({id:f.id,path:f.path,name:f.name}));
 setMoveDrag({type:"folder",folder:f});
}

function folderDragOver(e,f){
 e.preventDefault();
 e.stopPropagation();
 e.dataTransfer.dropEffect="move";
 setDropTarget(f.id);
}

function folderDragLeave(e,f){
 if(!e.currentTarget.contains(e.relatedTarget))setDropTarget(null);
}

async function folderDrop(e,f){
 e.preventDefault();
 e.stopPropagation();
 setDropTarget(null);

 const fileData=e.dataTransfer.getData("application/x-dumpbox-files");
 const folderData=e.dataTransfer.getData("application/x-dumpbox-folder");

 try{
  if(fileData){
   const ids=JSON.parse(fileData);
   await moveFilesToFolder(ids,f.path);
  }else if(folderData){
   const dragged=JSON.parse(folderData);
   await moveFolderToFolder(dragged,f.path);
  }
 }catch(err){
  toast(err.message||"Move failed","error");
 }
 setMoveDrag(null);
}

function cancelMoveDrag(){
 setMoveDrag(null);
 setDropTarget(null);
}

async function createFolder(){
  const n=folderName.trim();
  if(!n)return;
  try{
   await api("/dumpbox/api/folders",{json:{name:n,parent:currentFolder}});
   setFolderModal(null);
   setFolderName("");
   await loadFolders(currentFolder);
   await loadAllFolders();
   toast("Folder created","ok");
  }catch(e){toast(e.message,"error")}
 }

 async function renameFolder(){
  if(!folderModal?.folder||!folderName.trim())return;
  try{
   const j=await api("/dumpbox/api/folders/"+folderModal.folder.id+"/rename",{json:{name:folderName.trim()}});
   setFolderModal(null);
   setFolderName("");
   if(currentFolder===folderModal.folder.path){
    setCurrentFolder(j.path||currentFolder);
   }
   await loadFolders(currentFolder);
   await loadAllFolders();
   toast("Folder renamed","ok");
  }catch(e){toast(e.message,"error")}
 }

 async function moveSelected(target){
  const dest=target||"";
  try{
   const keys=[...selectedKeys];
   const fileIds=[...new Set(keys.filter(k=>k.startsWith("file:")).map(k=>Number(k.slice(5))).filter(Number.isFinite))];
   const folderIds=[...new Set(keys.filter(k=>k.startsWith("folder:")).map(k=>Number(k.slice(7))).filter(Number.isFinite))];
   if(!keys.length&&selectedFolder)folderIds.push(Number(selectedFolder));
   if(!fileIds.length&&!folderIds.length)throw new Error("Nothing selected");
   if(folderIds.length){
    if(dest===DUMP_PATH||dest.startsWith(DUMP_PATH+"/"))throw new Error("Folders cannot be moved into DUMP");
    for(const id of folderIds){
     const f=(allFolders||[]).find(x=>Number(x.id)===id)||(folders||[]).find(x=>Number(x.id)===id);
     if(!f)continue;
     if(dest===f.path||dest.startsWith(f.path+"/"))throw new Error("A folder cannot be moved inside itself");
     await api("/dumpbox/api/folders/"+id+"/move",{json:{folder:dest}});
    }
   }
   for(const id of fileIds)await api("/dumpbox/api/files/"+id+"/move",{json:{folder:dest}});
   const total=fileIds.length+folderIds.length;
   toast(`${total} item${total===1?"":"s"} moved`,"ok");
   setMoveModal(null);setPendingMove("");fmClearSelection();
   await load();await loadFolders(currentFolder);await loadAllFolders();
  }catch(e){toast(e.message||"Move failed","error")}
 }

 async function copySelected(target){
  const dest=target||"";
  try{
   const keys=[...selectedKeys];
   const fileIds=[...new Set(keys.filter(k=>k.startsWith("file:")).map(k=>Number(k.slice(5))).filter(Number.isFinite))];
   const folderIds=[...new Set(keys.filter(k=>k.startsWith("folder:")).map(k=>Number(k.slice(7))).filter(Number.isFinite))];
   if(!fileIds.length&&!folderIds.length)throw new Error("Nothing selected");
   if(folderIds.length&&(dest===DUMP_PATH||dest.startsWith(DUMP_PATH+"/")))throw new Error("Folders cannot be copied into DUMP");
   for(const id of folderIds)await api("/dumpbox/api/folders/"+id+"/copy",{method:"POST",json:{folder:dest}});
   for(const id of fileIds)await api("/dumpbox/api/files/"+id+"/copy",{json:{folder:dest}});
   const total=fileIds.length+folderIds.length;
   toast(`${total} item${total===1?"":"s"} copied`,"ok");
   setMoveModal(null);setPendingMove("");fmClearSelection();
   await load();await loadFolders(currentFolder);await loadAllFolders();
  }catch(e){toast(e.message||"Copy failed","error")}
 }

 function getShareSelection(){
  const out=[];

  for(const key of selectedKeys){
   if(key.startsWith("file:")){
    const id=Number(key.slice(5));
    if(!Number.isFinite(id))continue;

    // Do not depend on the currently filtered "list".
    // The selected ID is authoritative.
    const f=(active||[]).find(x=>Number(x.id)===id);
    if(f && !f.trashed_at){
     out.push({
      type:"file",
      id,
      name:f.original_name,
      size:f.size,
      mime:f.mime,
      Icon:()=> <KIcon k={kindOf(f)}/>
     });
    }
   }else if(key.startsWith("folder:")){
    const id=Number(key.slice(7));
    if(!Number.isFinite(id))continue;

    const f=(allFolders||[]).find(x=>Number(x.id)===id)
      ||(folders||[]).find(x=>Number(x.id)===id);

    if(f){
     out.push({
      type:"folder",
      id,
      name:f.name,
      path:f.path,
      Icon:Folder
     });
    }
   }
  }

  return out;
 }

 function openShareSelection(){
  const items=getShareSelection();

  if(!items.length){
   toast("Select at least one file or folder to share.","info");
   return;
  }

  // Create an independent snapshot for Share Center.
  // File Manager selection is cleared immediately afterwards.
  setSharePick(false);
  setShareSelection(items.map(item=>({...item})));

  fmExitSelection(true);
  setShare(null);
  setCtx(null);
  setTab("shares");
  setQ("");
 }

 async function downloadZip(extraFolderPath=null){
  let ids=[...selected];
  let folderPaths=[];
  if(extraFolderPath)folderPaths=[extraFolderPath];
  else{
   for(const key of selectedKeys){
    if(key.startsWith("file:"))ids.push(Number(key.slice(5)));
    if(key.startsWith("folder:")){
     const folder=(allFolders||[]).find(x=>Number(x.id)===Number(key.slice(7)))||(folders||[]).find(x=>Number(x.id)===Number(key.slice(7)));
     if(folder)folderPaths.push(folder.path);
    }
   }
   ids=[...new Set(ids.filter(Number.isFinite))];
   folderPaths=[...new Set(folderPaths)];
  }
  if(!ids.length&&!folderPaths.length)return;

  if(window.__DUMPBOX_NATIVE__){
   const id=`dbx-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
   const controller=new AbortController();
   downloadControllers.current.set(id,controller);
   dispatchDownloads({type:DOWNLOADS.ADD,entry:{id,name:"dumpbox-download.zip",phase:"choosing",received:0,total:null}});
   try{
    const {saveNativeFile}=await import("./native-download.js");
    const bytes=await saveNativeFile(null,"dumpbox-download.zip",{
     zipFiles:ids,
     zipFolders:folderPaths,
     downloadId:id,
     signal:controller.signal,
     onProgress:progress=>dispatchDownloads({type:DOWNLOADS.UPDATE,id,patch:progress})
    });
    toast(`Saved ZIP · ${fmt(bytes)}`,"ok");
   }catch(error){
    if(error?.message&&!/cancel/i.test(error.message))toast(error.message,"error");
   }finally{
    downloadControllers.current.delete(id);
    dispatchDownloads({type:DOWNLOADS.REMOVE,id});
   }
   return;
  }

  try{
    const r=await fetch("/dumpbox/api/files/zip",{
      method:"POST",
      credentials:"same-origin",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({
        files:ids,
        folders:folderPaths
      })
    });

    if(!r.ok){
      let j={};
      try{j=await r.json()}catch{}
      throw new Error(j.error||"ZIP download failed");
    }

    const blob=await r.blob();
    const u=URL.createObjectURL(blob);
    const a=document.createElement("a");

    a.href=u;
    a.download="dumpbox-download.zip";
    document.body.appendChild(a);
    a.click();
    a.remove();

    setTimeout(()=>URL.revokeObjectURL(u),1000);

    toast("ZIP download started","ok");
  }catch(e){
    toast(e.message,"error");
  }
 }
 async function restoreSelected(){
  const ids=[...selected];
  if(!ids.length)return;
  let ok=0;
  try{
   for(const id of ids){await api("/dumpbox/api/files/"+id+"/restore",{method:"POST"});ok++}
   toast(`${ok} file${ok===1?"":"s"} restored`,"ok");
  }catch(e){toast(e.message,"error")}
  fmClearSelection();
  await load();
  loadFolders(currentFolder);
 }

 function deletePermanentSelected(){
  const ids=[...selected];
  if(!ids.length)return;
  setConf({
   title:"Delete permanently?",
   body:`${ids.length} selected file${ids.length===1?"":"s"} will be removed from dumpbox and cannot be recovered.`,
   label:"Delete permanently",
   danger:true,
   run:async()=>{
    let ok=0;
    try{
     for(const id of ids){await api("/dumpbox/api/files/"+id,{method:"DELETE"});ok++}
     toast(`${ok} file${ok===1?"":"s"} deleted`,"ok");
    }catch(e){toast(e.message,"error")}
    fmClearSelection();
    load();
   }
  });
 }

 async function deleteSelected(){
  const ids=[...selected];
  if(!ids.length)return;
  setConf({
   title:"Move selected files to Trash?",
   body:`${ids.length} selected file${ids.length===1?"":"s"} will be moved to Trash.`,
   label:"Move to Trash",
   danger:true,
   run:async()=>{
    try{
     for(const id of ids)await api("/dumpbox/api/files/"+id+"/trash",{method:"POST"});
  fmClearSelection();
     toast(`${ids.length} file${ids.length===1?"":"s"} moved to Trash${selectedFolder!=null?" (folders were left alone)":""}`,"ok");
     await load();
     loadFolders(currentFolder);
    }catch(e){toast(e.message,"error")}
   }
  });
 }

 async function copyFolderItem(f){
  if(!f)return;

  try{
   await api("/dumpbox/api/folders/"+f.id+"/copy",{method:"POST"});
  fmClearSelection();
   await load();
   await loadFolders(currentFolder);
   await loadAllFolders();
   toast("Folder copied","ok");
  }catch(e){
   toast(e.message,"error");
  }
 }


 async function trashFolderItem(f){
  if(!f)return;
  try{
   await api("/dumpbox/api/folders/"+f.id+"/trash",{method:"POST"});
   fmClearSelection();
   await loadFolders(currentFolder);
   await loadAllFolders();
   await load();
   toast("Folder moved to Trash","ok");
  }catch(e){toast(e.message,"error")}
 }

 async function restoreFolderItem(f){
  if(!f)return;
  try{
   await api("/dumpbox/api/trash/folders/"+f.id+"/restore",{method:"POST"});
   await loadFolders(currentFolder);
   await loadAllFolders();
   await load();
   toast("Folder restored","ok");
  }catch(e){toast(e.message,"error")}
 }

 function deleteFolderItem(f){
  if(!f)return;
  setConf({
   title:`Delete folder "${f.name}"?`,
   body:(String(f.path||"")===DUMP_PATH||String(f.path||"").startsWith(DUMP_PATH+"/"))
     ?"This will delete the folder, all subfolders, and all files inside it."
     :"Only empty folders can be deleted. Move or delete its files first.",
   label:"Delete folder",
   danger:true,
   run:async()=>{
    try{
     await api("/dumpbox/api/folders/"+f.id,{method:"DELETE"});
     fmClearSelection();
     await loadFolders(currentFolder);
     await loadAllFolders();
     toast("Folder deleted","ok");
    }catch(e){toast(e.message,"error")}
   }
  });
 }

 async function act(a,f){
  try{
   if(a==="open"){
    const i=list.findIndex(x=>x.id===f.id);
    setViewer(i>=0?{list,i}:{list:[f],i:0});
   }else if(a==="download"){
    if(window.__DUMPBOX_NATIVE__){
     const id=`dbx-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
     const controller=new AbortController();
     downloadControllers.current.set(id,controller);
     dispatchDownloads({type:DOWNLOADS.ADD,entry:{id,name:f.original_name||"File",phase:"choosing",received:0,total:null}});
     try{
      const {saveNativeFile}=await import("./native-download.js");
      const bytes=await saveNativeFile(f.id,f.original_name||"download",{
       downloadId:id,
       signal:controller.signal,
       onProgress:progress=>dispatchDownloads({type:DOWNLOADS.UPDATE,id,patch:progress})
      });
      toast(`Saved ${fmt(bytes)}`,"ok");
     }catch(error){
      if(error?.message&&!/cancel/i.test(error.message))toast(error.message,"error");
     }finally{
      downloadControllers.current.delete(id);
      dispatchDownloads({type:DOWNLOADS.REMOVE,id});
     }
    }else{
     location.href="/dumpbox/api/files/"+f.id+"/download";
    }
   }else if(a==="zip"){
    await downloadZip(null);
   }else if(a==="zipFolder"){
    await downloadZip(f.path);
   }else if(a==="copyFolder"){
    await copyFolderItem(f);
   }else if(a==="openFolder"){
    openFolder(f);
   }else if(a==="renameFolder"){
    setFolderModal({mode:"rename",folder:f});
    setFolderName(f.name);
   }else if(a==="moveFolder"){
    ensureSelected("folder:"+f.id);
    setMoveModal({mode:"move-folder"});
    setPendingMove("");
   }else if(a==="deleteFolder"){
    deleteFolderItem(f);
   }else if(a==="trashFolder"){
    await trashFolderItem(f);
   }else if(a==="restoreFolder"){
    await restoreFolderItem(f);
   }else if(a==="share"){
    if(selectedKeys.size>1&&selectedKeys.has("file:"+f.id))openShareSelection();
    else setShare({...f,type:"file"});
   }else if(a==="shareFolder"){
    if(selectedKeys.size>1&&selectedKeys.has("folder:"+f.id))openShareSelection();
    else setShare({...f,type:"folder"});
   }else if(a==="rename"){
    setRename(f);
    setName(f.original_name);
   }else if(a==="trash"){
    if(selectedKeys.size>1&&selectedKeys.has("file:"+f.id)){deleteSelected();return}
    await api("/dumpbox/api/files/"+f.id+"/trash",{method:"POST"});
    toast("Moved to Trash","ok");
    fmClearSelection();
    await load();
    loadFolders(currentFolder);
   }else if(a==="restore"){
    await api("/dumpbox/api/files/"+f.id+"/restore",{method:"POST"});
    toast("File restored","ok");
    fmClearSelection();
    load();
   }else if(a==="delete"){
    setConf({
     title:"Delete permanently?",
     body:`"${f.original_name}" will be removed from dumpbox and cannot be recovered.`,
     label:"Delete permanently",
     danger:true,
     run:async()=>{
      try{
       await api("/dumpbox/api/files/"+f.id,{method:"DELETE"});
       toast("File deleted","ok");
       fmClearSelection();
       load();
      }catch(e){toast(e.message,"error")}
     }
    });
   }
  }catch(e){toast(e.message,"error")}
 }

 async function doRename(){
  if(!rename||!name.trim())return;
  try{
   await api("/dumpbox/api/files/"+rename.id+"/rename",{json:{name:name.trim()}});
   setRename(null);
   toast("File renamed","ok");
   load();
   loadFolders(currentFolder);
  }catch(e){toast(e.message,"error")}
 }

 const emptyTrash=()=>setConf({
  title:"Empty Trash?",
  body:`This permanently deletes ${storage.trash.c} file${storage.trash.c===1?"":"s"} (${fmt(storage.trash.n)}). This cannot be undone.`,
  label:"Empty Trash",
  danger:true,
  run:async()=>{
   try{
    const r=await api("/dumpbox/api/trash/empty",{method:"POST"});
    toast(`${r.count} file${r.count===1?"":"s"} permanently deleted`,"ok");
  fmClearSelection();
    load();
   }catch(e){toast(e.message,"error")}
  }
 });

 const logout=async()=>{
  if(logoutPending.current)return;
  logoutPending.current=true;
  try{await api("/dumpbox/api/logout",{method:"POST"})}
  catch(error){window.alert(error?.message||"Signed out, but secure session cleanup needs attention.")}
  finally{location.reload()}
 };
 const confirmLogout=()=>{
  setPanel(null);
  setConf({
  title:"Sign out of dumpbox?",
  body:"This ends your current session on this device. Your files stay safe.",
  label:"Sign out",
  danger:true,
  run:()=>logout()
  });
 };

 const src=tab==="trash"?trash:active;

 const currentFiles=useMemo(()=>{
  if(tab==="trash")return trash;
  return (active||[]).filter(f=>(f.folder||"")===(currentFolder||""));
 },[active,trash,currentFolder,tab]);

 // Category tabs (photos/videos/audio/docs) search recursively through the
 // current folder subtree; "all"/DUMP keep exact-folder children.
 const categoryFiles=useMemo(()=>{
  if(tab==="trash"||tab==="all"||tab==="dump")return currentFiles;
  return (active||[]).filter(f=>folderInSubtree(f.folder,currentFolder));
 },[active,currentFolder,tab,currentFiles]);

 const list=useMemo(()=>{
  if(!src)return[];
  const base=tab==="trash"?trash:(globalSearch?active:(tab==="all"||tab==="dump"?currentFiles:categoryFiles));
  const s=q.trim().toLowerCase();

  const fl=base.filter(f=>{
   if(s&&!f.original_name.toLowerCase().includes(s))return false;
   const k=kindOf(f);
   if(globalSearch)return true;
   return tab==="photos"?k==="image":
    tab==="videos"?k==="video":
    tab==="audio"?k==="audio":
    tab==="docs"?(k==="pdf"||k==="doc"):
    true;
  });

  const d=tab==="trash"?"trashed_at":"created_at";
  const c={
   new:(a,b)=>b[d].localeCompare(a[d]),
   old:(a,b)=>a[d].localeCompare(b[d]),
   name:(a,b)=>a.original_name.localeCompare(b.original_name,undefined,{numeric:true,sensitivity:"base"}),
   zname:(a,b)=>b.original_name.localeCompare(a.original_name,undefined,{numeric:true,sensitivity:"base"}),
   size:(a,b)=>b.size-a.size,
   small:(a,b)=>a.size-b.size,
   type:(a,b)=>(a.mime||"").localeCompare(b.mime||"")||a.original_name.localeCompare(b.original_name,undefined,{numeric:true,sensitivity:"base"})
  };
  return[...fl].sort(c[prefs.sort]||c.new);
 },[src,active,categoryFiles,q,tab,prefs.sort,globalSearch]);

 const visibleFolders=useMemo(()=>{
  const s=q.trim().toLowerCase();

  if(globalSearch&&tab!=="trash")return (allFolders||[]).filter(f=>String(f.path||"")!=="@dump").filter(f=>String(f.name||"").toLowerCase().includes(s));
  if(tab==="trash")return[];

  if(tab==="dump"){
    return (folders||[])
      .filter(f=>{
        const name=String(f.name||"");
        return !s || name.toLowerCase().includes(s);
      });
  }

  if(tab!=="all")return[];

  // The API root now returns exactly the two virtual roots (DUMP, FILES).
  // Filter any legacy @dump row defensively but keep the virtual entries.
  return (folders||[])
    .filter(f=>{
      const p=String(f.path||"");
      return p!==DUMP_PATH && !p.startsWith(DUMP_PATH+"/");
    })
    .filter(f=>!s||String(f.name||"").toLowerCase().includes(s));
},[folders,allFolders,q,tab,globalSearch]);

 const selF=src?.find(f=>f.id===sel);
 const ctxFileIds=f=>selectedKeys.has("file:"+f.id)&&selectedKeys.size>1?[...selectedKeys].filter(k=>String(k).startsWith("file:")).map(k=>Number(String(k).slice(5))):[f.id];
 const TYPE_SHORT={photos:"Photos",videos:"Videos",audio:"Audio",docs:"Docs"};
 const typeChip=id=>{const n=NAV.find(x=>x[0]===id),Ic=n[2];return <button key={id} type="button" data-tip={n[1]} aria-label={n[1]} aria-current={tab===id?"page":undefined} className={"type-chip"+(tab===id?" on":"")} onClick={()=>go(id)}><Ic/><span>{TYPE_SHORT[id]}</span></button>};
 const navBtn=id=>{const n=NAV.find(x=>x[0]===id),Ic=n[2];return <button key={id} data-tip={n[1]} aria-label={n[1]} aria-current={tab===id?"page":undefined} className={(tab===id?"on ":"")+(id==="dump"?"dump-nav":"")} onClick={()=>go(id)}><Ic/><span>{n[1]}</span></button>};

 const fmTree=useMemo(()=>{
  const map=new Map();
  allFolders
    .filter(f=>{
      const path=String(f.path||"");
      return path!==DUMP_PATH && !path.startsWith(DUMP_PATH+"/");
    })
    .forEach(f=>map.set(f.path,{...f,children:[]}));
  const roots=[];
  allFolders
    .filter(f=>{
      const path=String(f.path||"");
      return path!==DUMP_PATH && !path.startsWith(DUMP_PATH+"/");
    })
    .forEach(f=>{
      const parent=folderParentPath(f.path);
      const node=map.get(f.path);
      if(parent && map.has(parent)) map.get(parent).children.push(node);
      else roots.push(node);
    });
  const sortNodes=nodes=>{
    nodes.sort((a,b)=>a.name.localeCompare(b.name,undefined,{numeric:true,sensitivity:"base"}));
    nodes.forEach(n=>sortNodes(n.children));
    return nodes;
  };
  return sortNodes(roots);
 },[allFolders]);

 const FMTreeNode=({node,depth=0})=>{
  const open=currentFolder===node.path||currentFolder.startsWith(node.path+"/");
  return <div>
   <button
    className={"fm-tree-row "+(currentFolder===node.path?"active":"")}
    style={{paddingLeft:12+depth*16}}
    onClick={(e)=>{
      e.preventDefault();
      e.stopPropagation();
      navigateFolder(node.path);
    }}
    onDoubleClick={(e)=>{
      e.preventDefault();
      e.stopPropagation();
      navigateFolder(node.path);
    }}
    title={node.path}
   >
    <Folder/>
    <span>{node.name}</span>
   </button>
   {open&&node.children.map(ch=><FMTreeNode key={ch.id} node={ch} depth={depth+1}/>)}
  </div>;
 };

 /* dumpbox selection escape handler */
 useEffect(()=>{
  if(!selectionMode)return;

  const h=e=>{
   if(e.key==="Escape"){
    if(document.querySelector(".scrim,.viewer,.msheet-scrim,.drawer-scrim"))return; /* Escape belongs to the open dialog */
    e.preventDefault();
    fmExitSelection(true);
   }
  };

  addEventListener("keydown",h);
  return()=>removeEventListener("keydown",h);
 },[selectionMode]);

 if(sessErr)return <SessionError message={sessErr} onRetry={()=>setSessTry(x=>x+1)}/>;
 if(!sess)return <div className="boot"/>;
 if(!sess.authenticated)return <Auth setup={sess.setup} onDone={u=>setSess({authenticated:true,setup:true,user:u})}/>;

 const uname=profile?.username||sess.user?.username||"User";
 const label=NAV.find(n=>n[0]===tab)?.[1]||"All files";
 const used=storage.active.n+storage.trash.n;
 const pct=sys?.disk?Math.min(100,used/(used+sys.disk.free)*100):0;
 const isDump=tab==="dump";
 const setFilesOpenP=v=>{setFilesOpen(v);try{localStorage.setItem("dumpbox.filesOpen",v?"1":"0")}catch{}};
 const go=t=>{
  setTab(t);
  setQ("");
  setDrawer(false);
  setCtx(null);
  setViewer(null);
  setShare(null);
  setShareSelection([]);
  setSharePick(false);
  setSelectionMode(false);
  setCurrentFolder(t==="dump"?DUMP_PATH:"");
  if(t!=="dump"){setFmHistory([""]);setFmHistoryIndex(0)}
 };
 const openUpload=()=>{
  /* Touch devices: let the user choose between the system file browser and the photo picker.
     Phones otherwise tend to open only the gallery. Desktop: straight to the file dialog. */
  const touch=window.matchMedia&&window.matchMedia("(pointer:coarse)").matches;
  if(!touch){
   if(pick.current){pick.current.click();return}
   go("dump");setTimeout(()=>pick.current?.click(),250);return;
  }
  if(!(tab==="dump"||FILES_IDS.includes(tab)))go("dump");
  setUpSheet(true);
 };
 const isGrid=prefs.view==="grid";
 const isFileWorkspace=tab==="dump"||FILES_IDS.includes(tab)||tab==="trash";

 const crumbs=currentFolder
  ? currentFolder.split("/").filter(Boolean).filter(part=>part!=="@dump")
  : [];

 const normalFolderOptions=(allFolders||[])
  .filter(f=>{
    const path=String(f.path||"");
    return path!==DUMP_PATH && !path.startsWith(DUMP_PATH+"/");
  })
  .map(f=>({path:f.path,name:f.path}));

const targetOptions=[
  ...(!isDump&&moveModal?.mode!=="move-folder"?[{path:DUMP_PATH,name:"DUMP"}]:[]),
  {path:"",name:isDump?"Files (root)":"All files"},
  ...normalFolderOptions.filter(f=>f.path!==VIRTUAL_DUMP&&f.path!==VIRTUAL_FILES)
];





const FolderRow=({f})=><div
  key={"folder-"+f.id}
  className={"item folder-item "+(selectedKeys.has("folder:"+f.id)?"sel ":"")+(dropTarget===f.id?"drop-target":"")}
  data-fm-item-key={"folder:"+f.id}
  draggable
  onDragStart={e=>beginFolderDrag(e,f)}
  onDragEnd={cancelMoveDrag}
  onDragOver={e=>folderDragOver(e,f)}
  onDragLeave={e=>folderDragLeave(e,f)}
  onDrop={e=>folderDrop(e,f)}
  onClick={(e)=>handleFolderClick(e,f)}
  onDoubleClick={e=>handleFolderDoubleClick(e,f)}
  onContextMenu={e=>{
   e.preventDefault();
   e.stopPropagation();
   if(!selectedKeys.has("folder:"+f.id)){
    fmSetSelection(new Set(["folder:"+f.id]),"folder:"+f.id);
   }else{
    setSelectionAnchor("folder:"+f.id);
   }
   openItemMenu(e,f,true);
  }}
 >
  {selectionMode&&<span className={"fm-check"+(selectedKeys.has("folder:"+f.id)?" checked":"")}>
    {selectedKeys.has("folder:"+f.id)?<Check/>:null}
   </span>}
   <div className="thumb folder-thumb"><Folder/></div>
   <div className="fold-sil" aria-hidden="true"><svg viewBox="0 0 220 134" preserveAspectRatio="none"><path d="M16 1h50c6 0 10 2 13 5l6 7c3 3 6 5 11 5h108a16 16 0 0 1 16 16v84a16 16 0 0 1-16 16H16A16 16 0 0 1 0 118V17A16 16 0 0 1 16 1z"/></svg><div className="fs-front"><b>{f.name}</b><span>{dt(f.created_at)}</span></div></div>
  <div className="iname" title={f.name}><Folder className="lico"/><span>{f.name}</span></div>
  <div className="imeta"><span>Folder</span><span>{dt(f.created_at)}</span></div>
  <div className="ikind">Folder</div>
  <div className="isize">—</div>
  <div className="idate">{dt(f.created_at)}</div>
  <button className="dots" aria-label="More" title="More"
   onMouseDown={e=>e.stopPropagation()}
   onClick={e=>{
    e.preventDefault();
    e.stopPropagation();
    if(!selectedKeys.has("folder:"+f.id)){
     fmSetSelection(new Set(["folder:"+f.id]),"folder:"+f.id);
    }
    openItemMenu(e,f,true);
   }}><MoreHorizontal/></button>
 </div>;


const Row=f=>{
  const k=kindOf(f);
  const checked=selected.has(f.id);
  return <div
   key={f.id}
   className={"item "+(checked?"sel":"")}
   data-fm-item-key={"file:"+f.id}
   draggable={tab!=="trash"}
   onDragStart={e=>tab!=="trash"&&beginFileDrag(e,f)}
   onDragEnd={cancelMoveDrag}
   onClick={e=>handleFileClick(e,f)}
   onDoubleClick={(e)=>handleFileDoubleClick(e,f)}
   onContextMenu={e=>{
    e.preventDefault();
    e.stopPropagation();
    if(!selectedKeys.has("file:"+f.id)){
     fmSetSelection(new Set(["file:"+f.id]),"file:"+f.id);
    }
    openItemMenu(e,f,false);
   }}
  >
   {selectionMode&&<span className={"fm-check"+(selectedKeys.has("file:"+f.id)?" checked":"")}>
     {selectedKeys.has("file:"+f.id)?<Check/>:null}
    </span>}
    <div className={"thumb "+k}>
    <Thumb f={f} thumbs={prefs.thumbs}/>
   </div>
   <div className="iname" title={f.original_name}>
    {checked?<CheckSquare className="lico"/>:<Square className="lico"/>}
    <KIcon k={k}/>
    <span>{f.original_name}</span>
   </div>
   <div className="imeta"><span>{fmt(f.size)}</span><span>{dt(tab==="trash"?f.trashed_at:f.created_at)}</span></div>
   <div className="ikind">{KIND_LABEL[k]}</div>
   <div className="isize">{fmt(f.size)}</div>
   <div className="idate">{dt(tab==="trash"?f.trashed_at:f.created_at)}</div>
   <button className="dots" aria-label="More" title="More"
    onMouseDown={e=>e.stopPropagation()}
    onClick={e=>{
     e.preventDefault();
     e.stopPropagation();

     if(!selectedKeys.has("file:"+f.id)){
      fmSetSelection(new Set(["file:"+f.id]),"file:"+f.id);
     }

     openItemMenu(e,f,false);
    }}><MoreHorizontal/></button>
  </div>
 };

 const selectedCount=selectedKeys.size;

 return <div className={"app"+(selF?" has-details":"")+(ctx?" context-open":"")} data-tab={tab} data-nav={prefs.nav==="rail"?"rail":"full"}>
  {window.__DUMPBOX_NATIVE__&&!nativeSessionPersisted&&<div className="native-keyring-warning" role="status">This session is active in memory, but your desktop keyring is unavailable or locked. dumpbox will ask you to sign in again after it closes.</div>}
  <aside id="app-sidebar" className={"sidebar"+(drawer?" open":"")} aria-label="Primary" onMouseOver={railTip} onMouseLeave={()=>setTip(null)} onFocus={railTip} onBlur={()=>setTip(null)} onClick={e=>{setTip(null);if(e.target.closest("button:not(.nav-chev):not(.drawer-close)"))setDrawer(false)}}>
   <div className="logo"><Mark/><span>dumpbox</span><button type="button" className="drawer-close" aria-label="Close navigation" onClick={()=>setDrawer(false)}><X/></button></div>
   <nav>
    {navBtn("dump")}
    <div className={"nav-group"+(FILES_IDS.includes(tab)?" active":"")}>
     <div className="nav-group-head">
      <button className="nav-group-btn" data-tip="Files" aria-label="Files" onClick={()=>{
  go("all");
  setFilesOpen(v=>{
    try{localStorage.setItem("dumpbox.filesOpen","1")}catch{}
    return true;
  });
}}><Folder/><span>Files</span></button>
      <button className="nav-chev" aria-label={filesOpen?"Collapse Files":"Expand Files"} aria-expanded={filesOpen} onClick={()=>{
  setFilesOpen(v=>{
    const next=!v;
    try{localStorage.setItem("dumpbox.filesOpen",next?"1":"0")}catch{}
    return next;
  });
}}><ChevronDown className={filesOpen?"open":""}/></button>
     </div>
     <div className={"nav-sub"+(filesOpen?"":" closed")}>{navBtn("all")}<div className="type-chips" role="group" aria-label="Filter files by type">{["photos","videos","audio","docs"].map(typeChip)}</div></div>
    </div>
    {["notes","shares","universal","local","rooms","trash"].map(id=>navBtn(id))}
   </nav>
   <div className="sp"/>
   <div className="store">
    <div className="store-row"><span>{fmt(used)} used</span>{sys?.disk&&<span>{fmt(sys.disk.free)} free</span>}</div>
    <div className="bar"><i style={{width:Math.max(pct,used?2:0)+"%"}}/></div>
   </div>
   <button type="button" className="side-btn side-collapse" data-tip={prefs.nav==="rail"?"Expand sidebar":"Collapse sidebar"} aria-label={prefs.nav==="rail"?"Expand sidebar":"Collapse sidebar"} aria-pressed={prefs.nav==="rail"} onClick={()=>setPrefs({...prefs,nav:prefs.nav==="rail"?"full":"rail"})}>{prefs.nav==="rail"?<PanelLeftOpen/>:<PanelLeftClose/>}<span>{prefs.nav==="rail"?"Expand":"Collapse"}</span></button>
   <div className="userbar">
    <button className="user" data-tip={uname} aria-label={"Profile: "+uname} onClick={()=>setPanel("profile")}><Avatar src={profile?.avatar} name={uname} size={28}/><span className="un"><b>{uname}</b><small>{profile?.role==="ADMIN"?"Admin":"Member"}</small></span></button>
    <button className="ub-btn" data-tip="Settings" aria-label="Settings" onClick={()=>setPanel("settings")}><Cog/></button>
     {profile?.role==="ADMIN"&&<button className="ub-btn" data-tip="Server Admin" aria-label="Server Admin" onClick={()=>{setPanel("settings");setTimeout(()=>window.dispatchEvent(new Event("dumpbox:native-open-server-admin")),0)}}><ShieldCheck/></button>}
     <button className="ub-btn" data-tip="Sign out" aria-label="Sign out" onClick={confirmLogout}><DoorOpen/></button>
   </div>
  </aside>

  {drawer&&<div className="drawer-scrim" onClick={()=>setDrawer(false)} aria-hidden="true"/>}
  {tip&&<div className="rail-tip" role="tooltip" style={{left:tip.x,top:tip.y}}>{tip.t}</div>}

  <main className="fm-main">
   {isFileWorkspace&&<>
    {FILES_IDS.includes(tab)&&<div className="fm-ribbon" aria-label="Commands">
     <div className="rtabs" aria-hidden="true"><span className="on">Home</span><span>Share</span><span>View</span></div>
     <div className="ribbody">
      <div className="rg"><div className="rbtns"><button type="button" className="rb" onClick={()=>{setFolderModal({mode:"create"});setFolderName("")}}><FolderPlus/><span>New folder</span></button><button type="button" className="rb pr" onClick={openUpload}><Upload/><span>Upload</span></button><button type="button" className="rb" onClick={()=>folderPickRef.current?.click()}><FolderUp/><span>Upload folder</span></button></div><label>New</label></div>
      <div className="rg"><div className="rbtns"><div className="rbs"><button type="button" className="rb sm" disabled={!selectedCount} onClick={()=>{setPendingMove("");setMoveModal({mode:"move"})}}><Move/><span>Move to</span></button><button type="button" className="rb sm" disabled={!selectedCount} onClick={()=>{setPendingMove("");setMoveModal({mode:"copy"})}}><Copy/><span>Copy to</span></button></div><div className="rbs"><button type="button" className="rb sm" disabled={!selectedCount} onClick={deleteSelected}><Trash2/><span>Delete</span></button></div></div><label>Organise</label></div>
      <div className="rg"><div className="rbtns"><button type="button" className="rb" disabled={!selectedCount} onClick={openShareSelection}><Share2/><span>Share</span></button><button type="button" className="rb" disabled={!selectedCount} onClick={()=>downloadZip(null)}><Download/><span>Download</span></button></div><label>Send</label></div>
      <div className="rg"><div className="rbtns"><div className="rbs"><button type="button" className="rb sm" onClick={()=>{if(!selectionMode)fmEnterSelectionMode();fmSelectAllVisible()}}><CheckSquare/><span>Select all</span></button><button type="button" className="rb sm" disabled={!selectionMode} onClick={()=>fmExitSelection(true)}><X/><span>Clear</span></button></div></div><label>Select</label></div>
      <div className="rg"><div className="rbtns"><button type="button" className={"rb"+(isGrid?" on":"")} onClick={()=>setPrefs({...prefs,view:"grid"})}><LayoutGrid/><span>Tiles</span></button><button type="button" className={"rb"+(!isGrid?" on":"")} onClick={()=>setPrefs({...prefs,view:"list"})}><List/><span>Details</span></button></div><label>View</label></div>
     </div>
    </div>}
    <header className="fm-toolbar">
     <button type="button" className="fm-avatar" aria-label={"Profile: "+uname} onClick={()=>setPanel("profile")}><Avatar src={profile?.avatar} name={uname} size={36}/></button>
     <button type="button" className="fm-menu" aria-label="Open navigation" aria-controls="app-sidebar" aria-expanded={drawer} onClick={()=>setDrawer(true)}><MenuI/></button>
     <button type="button" className="fm-collapse" aria-pressed={prefs.nav==="rail"} title={prefs.nav==="rail"?"Expand sidebar":"Collapse sidebar"} aria-label={prefs.nav==="rail"?"Expand sidebar":"Collapse sidebar"} onClick={()=>setPrefs({...prefs,nav:prefs.nav==="rail"?"full":"rail"})}>
      {prefs.nav==="rail"?<PanelLeftOpen/>:<PanelLeftClose/>}
     </button>
     {!isDump&&<div className="fm-nav">
      <button className="fm-nav-btn" disabled={fmHistoryIndex<=0} onClick={fmBack} title="Back" aria-label="Back"><ChevronLeft/></button>
      <button className="fm-nav-btn" disabled={fmHistoryIndex>=fmHistory.length-1} onClick={fmForward} title="Forward" aria-label="Forward"><ChevronRight/></button>
      <button className="fm-nav-btn" disabled={!currentFolder} onClick={fmUp} title="Up" aria-label="Up"><ChevronUp/></button>
     </div>}

     <div className="fm-location">
      <button className="fm-home" onClick={isDump?()=>go("dump"):goRoot}>{isDump?<Inbox/>:tab==="trash"?<Trash2/>:<Folder/>}{isDump?"DUMP":tab==="trash"?"Trash":"Files"}</button>
      {crumbs.map((c,i)=>
       <React.Fragment key={c+i}>
        <ChevronRight className="fm-chevron"/>
        <button onClick={()=>goBreadcrumb(i)}>{c}</button>
       </React.Fragment>
      )}
     </div>

     <div className="fm-actions">
      <label className="search fm-search">
       <Search/>
       <input ref={searchInputRef} placeholder="Search all files and folders" value={q} onChange={e=>setQ(e.target.value)}/>
       {q&&<button type="button" aria-label="Clear search" onClick={()=>setQ("")}><X/></button>}
      </label>

      <SortMenu value={prefs.sort} onChange={v=>setPrefs({...prefs,sort:v})}/>

      <div className="seg icons">
       <button className={isGrid?"on":""} title="Icon view" aria-label="Icon view" aria-pressed={isGrid} onClick={()=>setPrefs({...prefs,view:"grid"})}><LayoutGrid/></button>
       <button className={!isGrid?"on":""} title="List view" aria-label="List view" aria-pressed={!isGrid} onClick={()=>setPrefs({...prefs,view:"list"})}><List/></button>
      </div>

      <button
       className={"btn fm-select-btn"+(selectionMode?" active":"")}
       title="Select files and folders"
       aria-pressed={selectionMode}
       onClick={()=>{if(selectionMode)fmDoneSelection();else fmEnterSelectionMode()}}
      >
       {selectionMode?<><span className="sel-bubble"><Check/></span><span className="sel-count">{selectedCount} selected</span><u>Done</u></>:<><ListChecks/><span>Select</span></>}
      </button>

     </div>
    </header>

    <div className={"fm-shell "+(!fmSidebar?"no-sidebar":"")}>


     <section className="fm-browser">
      {selectionMode&&
       <div className="fm-selection-bar">
        <div className="fm-selection-left">
         <button
          className="icon fm-selection-close"
          title="Cancel selection"
          onClick={()=>fmExitSelection(true)}
         >
          <X/>
         </button>

         <strong>{selectedCount} selected</strong>

         <button
          className="btn sm"
          onClick={fmSelectAllVisible}
          disabled={!fmVisibleKeys().length}
         >
          <CheckSquare/>
          Select all
         </button>

         <button
          className="btn sm"
          onClick={fmClearSelection}
          disabled={!selectedCount}
         >
          <X/>
          Clear
         </button>
        </div>

        <div className="fm-selection-actions">
         {tab==="trash"
          ?<>
            <button className="btn sm" disabled={!selected.size} onClick={restoreSelected}><RotateCcw/><span>Restore</span></button>
            <button className="btn sm danger-text" disabled={!selected.size} onClick={deletePermanentSelected}><Trash2/><span>Delete</span></button>
           </>
          :<>
            <button className="btn sm" disabled={!selectedCount} onClick={openShareSelection} title="Share selected"><Share2/><span>Share</span></button>
            <button className="btn sm" disabled={!selectedCount} onClick={()=>downloadZip(null)} title="Download selected as ZIP"><Download/><span>Download</span></button>
            <button className="btn sm" disabled={!selectedCount} onClick={()=>{setPendingMove("");setMoveModal({mode:"move"})}} title="Move selected"><Move/><span>Move</span></button>
            <button className="btn sm" disabled={!selectedCount} onClick={()=>{setPendingMove("");setMoveModal({mode:"copy"})}} title="Copy selected"><CopyPlus/><span>Copy</span></button>
            <button className="btn sm danger-text" disabled={!selected.size} onClick={deleteSelected} title="Move selected files to Trash"><Trash2/><span>Trash</span></button>
           </>}
        </div>
       </div>}

     <div className="fm-browser-head">
       <div>
        <h1>{globalSearch?"Search results":(isDump?"DUMP":currentFolder?folderNameFromPath(currentFolder):({photos:"Photos",videos:"Videos",audio:"Audio",docs:"Documents",trash:"Trash"})[tab]||"All Files")}</h1>
    {!isDump&&<span>{globalSearch?`${list.length+visibleFolders.length} result${list.length+visibleFolders.length===1?"":"s"}`:`${list.length+visibleFolders.length} item${list.length+visibleFolders.length===1?"":"s"}`}</span>}{isDump&&<p className="fm-sub">Drop anything here. Organize it later.</p>}
       </div>

       {(tab==="all"||isDump)&&
        <div className="fm-primary-actions">
         {/* desktop: ghost "New folder" + split Upload button (Upload files / Upload folder menu) */}
         <button type="button" className="btn ghost-action desk-only" onClick={()=>{setFolderModal({mode:"create"});setFolderName("")}}><FolderPlus/>New folder</button>
         <div className="split-btn desk-only">
          <button type="button" className="btn primary split-main" onClick={()=>{setUpMenu(false);openUpload()}}><Upload/>Upload</button>
          <button type="button" className="btn primary split-chev" aria-label="More upload options" aria-haspopup="menu" aria-expanded={upMenu} onClick={()=>setUpMenu(v=>!v)}><ChevronDown/></button>
          {upMenu&&<div className="split-menu" role="menu">
           <button type="button" role="menuitem" onClick={()=>{setUpMenu(false);pick.current?.click()}}><span className="sm-ic t-blue"><Upload/></span><span><strong>Upload files</strong><small>Choose files from this device</small></span></button>
           <button type="button" role="menuitem" title={isDump?"Upload a folder into DUMP":"Upload a folder"} onClick={()=>{setUpMenu(false);folderPickRef.current?.click()}}><span className="sm-ic t-amber"><FolderUp/></span><span><strong>Upload folder</strong><small>Keep its structure intact</small></span></button>
          </div>}
         </div>
         {/* phone: one unified action bar */}
         <div className="action-bar mob-only" role="group" aria-label="Add to this folder">
          <button type="button" className="t-green" onClick={()=>{setFolderModal({mode:"create"});setFolderName("")}}><span className="ab-ic"><FolderPlus/></span><span>New folder</span></button>
          <button type="button" className="t-blue" onClick={openUpload}><span className="ab-ic"><Upload/></span><span>Upload</span></button>
          <button type="button" className="t-amber" onClick={()=>folderPickRef.current?.click()}><span className="ab-ic"><FolderUp/></span><span>Upload folder</span></button>
         </div>
        </div>
       }
       {tab==="trash"&&
        <button className="btn danger" disabled={!trash.length} onClick={emptyTrash}><Trash2/>Empty Trash</button>
       }
       {FILES_IDS.includes(tab)&&<div className="m-chips" role="tablist" aria-label="File type">{FILES_IDS.map(id=><button key={id} type="button" role="tab" aria-selected={tab===id} className={tab===id?"on":""} onClick={()=>go(id)}>{id==="all"?"All":TYPE_SHORT[id]}</button>)}</div>}
      </div>

      {tab==="trash"&&trash.length>0&&<div className="note">Files in Trash are kept until you delete them. Select a file to restore it.</div>}

      {tab==="trash"&&trashedFolders.length>0&&
       <div className="note" role="group" aria-label="Folders in Trash">
        <span>Folders in Trash: </span>
        {trashedFolders.map(f=>
         <button key={f.id} className="btn" onClick={()=>restoreFolderItem(f)}>
          <RotateCcw/> Restore {f.name}
         </button>
        )}
       </div>
      }

      <input ref={pick} type="file" multiple hidden onChange={e=>{
       startUpload(e.target.files,currentFolder);
       e.target.value="";
      }}/>
      <input ref={mediaPick} type="file" multiple hidden accept="image/*,video/*" onChange={e=>{
       startUpload(e.target.files,currentFolder);
       e.target.value="";
      }}/>

      <input ref={folderPickRef} type="file" multiple hidden webkitdirectory="" directory="" onChange={e=>{
       startUpload(e.target.files,currentFolder);
       e.target.value="";
      }}/>


      <div
       className={"fm-content-scroll "+(tab==="rooms"?"room-scroll":"")}
       tabIndex={0}
       onKeyDown={fmKeyboardSelection}
       onMouseDownCapture={e=>{
        const item=e.target.closest(".item");

        if(!item){
         if(selectionMode)fmExitSelection(true);
         else fmClearSelection();
        }
       }}
       onDragOver={e=>{
        if(moveDrag){
         e.preventDefault();
         e.dataTransfer.dropEffect="move";
        }
       }}
      >
       {listStatus==="error"&&!src?.length?
        <div className="empty fm-empty">
         <div className="eicon"><AlertCircle/></div>
         <h2>Could not load {tab==="trash"?"trash":"files"}</h2>
         <p>{listError}</p>
         <div className="row gap">
          <button className="btn primary" onClick={load}><RotateCcw/>Try again</button>
         </div>
        </div>
       :listStatus==="loading"&&!src?.length?
        <div className="empty fm-empty"><div className="muted">Loading…</div></div>
       :list.length===0&&visibleFolders.filter(f=>!f.virtual).length===0?
        <div className="empty fm-empty">
         <div className="eicon">{tab==="trash"?<Trash2/>:q?<Search/>:isDump?<Inbox/>:<Folder/>}</div>
         <h2>{q?"No files found":tab==="trash"?"Trash is empty":isDump?"DUMP is empty":"This folder is empty"}</h2>
         <p>{q?`Nothing matches "${q}".`:tab==="trash"?"Files you move to Trash will show up here.":isDump?"Drop anything here. Organize it later.":"Create a folder or upload something to get started."}</p>
         {!q&&(tab==="all"||isDump)&&
          <div className="row gap">
           <button className="btn tone-green" onClick={()=>{setFolderModal({mode:"create"});setFolderName("")}}><FolderPlus/>New Folder</button>
           <button className="btn primary" onClick={()=>pick.current.click()}><Upload/>Upload files</button>
          </div>}
        </div>
       :
        <div
         className={"files fm-files "+(isGrid?"grid":"list")}
         onMouseDownCapture={e=>{
          const item=e.target.closest(".item");

          if(!item && !selectionMode){
           fmClearSelection();
          }
         }}
         onDragOver={e=>{
          if(moveDrag){
           e.preventDefault();
           e.dataTransfer.dropEffect="move";
          }
         }}
         onDrop={e=>{
          if(moveDrag){
           e.preventDefault();
           cancelMoveDrag();
          }
         }}
        >
         {!isGrid&&
          <div className="lhead">
           <span className="n">Name</span>
           <span className="k">Kind</span>
           <span className="s">Size</span>
           <span className="d">{tab==="trash"?"Deleted":"Modified"}</span>
           <span/>
          </div>}

         {isGrid&&visibleFolders.length>0
          ?<div className="folder-strip">{visibleFolders.map(f=><FolderRow key={"folder-"+f.id} f={f}/>)}</div>
          :visibleFolders.map(f=><FolderRow key={"folder-"+f.id} f={f}/>)}
         {list.map(Row)}
        </div>}
      </div>

      <div className="fm-status">
       <span>{selectedCount?`${selectedCount} selected · `:""}{list.length+visibleFolders.length} items</span>
       <span>{fmt(used)} used</span>
      </div>
     </section>
    </div>
   </>}

   {tab==="shares"&&<ShareCenter
    selection={shareSelection}
    toast={toast}
    onSelectionConsumed={()=>setShareSelection([])}
    onFilesChanged={()=>load()}
    onBrowse={()=>{setShareSelection([]);go("all");fmEnterSelectionMode();setSharePick(true)}}
   />}
   {tab==="notes"&&<React.Suspense fallback={<div className="muted" style={{padding:24}}>Loading notes…</div>}><Notes toast={toast}/></React.Suspense>}
   {tab==="local"&&<LocalDrop embedded/>}
   {tab==="universal"&&<UniversalDrop toast={toast}/>}
   {tab==="rooms"&&<DropRoom/>}
  </main>

  {selF&&isFileWorkspace&&<Details f={selF} tab={tab} act={act} close={()=>fmClearSelection()}/>}

  <nav className="bnav" aria-label="Quick navigation">
   <button className={tab==="dump"?"on":""} aria-current={tab==="dump"?"page":undefined} onClick={()=>go("dump")}><Inbox/><span>DUMP</span></button>
   <button className={FILES_IDS.includes(tab)?"on":""} aria-current={FILES_IDS.includes(tab)?"page":undefined} onClick={()=>go("all")}><Folder/><span>Files</span></button>
   <button className="upbtn" aria-label="Upload" onClick={openUpload}><Upload/></button>
   <button className={tab==="shares"?"on":""} aria-current={tab==="shares"?"page":undefined} onClick={()=>go("shares")}><Share2/><span>Shares</span></button>
   <button className={drawer||["notes","local","rooms","trash","universal"].includes(tab)?"on":""} aria-expanded={drawer} aria-controls="app-sidebar" onClick={()=>setDrawer(true)}><MoreHorizontal/><span>More</span></button>
  </nav>

  {upSheet&&<div className="msheet-scrim" onClick={()=>setUpSheet(false)}><div className="msheet" onClick={e=>e.stopPropagation()}>
   <div className="msheet-title">Upload to {isDump||tab==="shares"||tab==="notes"?"DUMP":currentFolder?currentFolder:"Files"}</div>
   <button onClick={()=>{setUpSheet(false);pick.current?.click()}}><FileText/><span>Files &amp; documents</span></button>
   <button onClick={()=>{setUpSheet(false);mediaPick.current?.click()}}><ImageI/><span>Photos &amp; videos</span></button>
   <p className="msheet-hint">“Files &amp; documents” opens your device&rsquo;s file browser: PDF, Word, ZIP, audio and any other file.</p>
  </div></div>}

  {drag&&tab!=="rooms"&&tab!=="universal"&&<div className="dropveil"><div><Upload/><h2>Drop to upload</h2><p>Files are added to {isDump?"DUMP":currentFolder?`“${currentFolder}”`:"Files"}</p></div></div>}

  {tab!=="rooms"&&tab!=="universal"&&<Uploads ups={ups} onCancel={cancelUpload} clear={()=>setUps(u=>u.filter(x=>x.status==="queued"||x.status==="uploading"))}/>}

  {ctx&&<FMMenu
   m={ctx}
   tab={tab}
   act={act}
   close={()=>setCtx(null)}
   multi={selectedKeys.size>1}
   onShareSelection={openShareSelection}
   onMoveFile={f=>{
    ensureSelected("file:"+f.id);
    setMoveModal({mode:"move"});
    setPendingMove("");
    setCtx(null);
   }}
   onCopyFile={f=>{
    ensureSelected("file:"+f.id);
    setMoveModal({mode:"copy"});
    setPendingMove("");
    setCtx(null);
   }}
   onRenameFolder={f=>{
    setFolderModal({mode:"rename",folder:f});
    setFolderName(f.name);
    setCtx(null);
   }}
   onMoveFolder={f=>{
    ensureSelected("folder:"+f.id);
    setMoveModal({mode:"move-folder"});
    setPendingMove("");
    setCtx(null);
   }}
 /> }

  {share&&<ShareModal item={share} onClose={()=>setShare(null)} toast={toast}/>}
  {viewer&&viewer.list[viewer.i]&&<Viewer list={viewer.list} i={viewer.i} setI={n=>setViewer(v=>v?{...v,i:n}:v)} close={()=>setViewer(null)} act={act}/>}

  {rename&&<Modal onClose={()=>setRename(null)} cls="sm">
   <h2>Rename file</h2>
   <input className="field" value={name} autoFocus onFocus={e=>{const n=name.lastIndexOf(".");e.target.setSelectionRange(0,n>0?n:name.length)}} onChange={e=>setName(e.target.value)} onKeyDown={e=>e.key==="Enter"&&doRename()}/>
   <div className="row end"><button className="btn" onClick={()=>setRename(null)}>Cancel</button><button className="btn primary" onClick={doRename}><Check/>Rename</button></div>
  </Modal>}

  {folderModal&&<Modal onClose={()=>setFolderModal(null)} cls="sm">
   <h2>{folderModal.mode==="create"?"New Folder":"Rename Folder"}</h2>
   <input
    className="field"
    value={folderName}
    autoFocus
    placeholder="Folder name"
    onChange={e=>setFolderName(e.target.value)}
    onKeyDown={e=>e.key==="Enter"&&(folderModal.mode==="create"?createFolder():renameFolder())}
   />
   <div className="row end">
    <button className="btn" onClick={()=>setFolderModal(null)}>Cancel</button>
    <button className="btn primary" onClick={folderModal.mode==="create"?createFolder:renameFolder}>
     <Check/>{folderModal.mode==="create"?"Create":"Rename"}
    </button>
   </div>
  </Modal>}

  {moveModal&&<Modal onClose={()=>setMoveModal(null)} cls="sm">
   <h2>{moveModal.mode==="copy"?"Copy files":moveModal.mode==="move-folder"?"Move folder":"Move selected"}</h2>
   <p className="muted">{isDump?"Choose where in Files these should go.":"Choose the destination."}</p>
   <select className="field" value={pendingMove} onChange={e=>setPendingMove(e.target.value)}>
    {targetOptions.map(x=><option key={x.path||"__root"} value={x.path}>{x.path===DUMP_PATH?"DUMP (flat workspace)":x.path||x.name}</option>)}
   </select>
   <div className="row end">
    <button className="btn" onClick={()=>setMoveModal(null)}>Cancel</button>
    <button className="btn primary" onClick={()=>moveModal.mode==="copy"?copySelected(pendingMove):moveSelected(pendingMove)}>
     <Check/>{moveModal.mode==="copy"?"Copy": "Move"}
    </button>
   </div>
  </Modal>}

  {conf&&<Confirm c={conf} onClose={()=>setConf(null)}/>}
  {panel==="profile"&&profile&&<Profile profile={profile} onClose={()=>setPanel(null)} reload={loadProfile} toast={toast} openSettings={()=>setPanel("settings")} logout={confirmLogout}/>}
  {panel==="settings"&&<Settings prefs={prefs} setPrefs={setPrefs} storage={storage} profile={profile} onClose={()=>setPanel(null)} openProfile={()=>setPanel("profile")} logout={confirmLogout}/>}
  {downloads.length>0&&<div className="native-downloads" role="status" aria-live="polite">
   {downloads.map(download=>(
    <div key={download.id} className="native-download-progress">
     <div className="native-download-copy"><strong>{download.phase==="choosing"?"Choose where to save":`Saving ${download.name}`}</strong><span>{download.total?`${fmt(download.received)} of ${fmt(download.total)}`:download.phase==="choosing"?"Waiting for the save location":"Preparing download…"}</span></div>
     {download.total>0&&<progress max={download.total} value={download.received||0}/>}
     <button className="btn sm" onClick={()=>downloadControllers.current.get(download.id)?.abort()}>Cancel</button>
    </div>))}
  </div>}
  <Toasts items={toasts} dismiss={id=>setToasts(t=>t.filter(x=>x.id!==id))}/>
 </div>;
}
function App(){
 if(window.__DUMPBOX_NATIVE__)return <NativeRoot/>;
 const dumpboxPath=location.pathname.startsWith("/dumpbox")?"/dumpbox":"";
 const publicPath=dumpboxPath+"/s/";
 const notePath=dumpboxPath+"/n/";
 const roomPath=dumpboxPath+"/r/";

 if(location.pathname.startsWith(publicPath)){
  return <PublicShare token={safeDecodeSegment(location.pathname.slice(publicPath.length).split("/")[0])}/>;
 }

 if(location.pathname.startsWith(notePath)){
  return <PublicNote Mark={Mark} token={safeDecodeSegment(location.pathname.slice(notePath.length).split("/")[0])}/>;
 }

 if(location.pathname.startsWith(roomPath)){
  return <DropRoom initialCode={safeDecodeSegment(location.pathname.slice(roomPath.length).split("/")[0])}/>;
 }

 return <FileManagerApp/>;
}

function NativeRoot(){
 const[connection,setConnection]=useState(null),[failed,setFailed]=useState(false);
 useEffect(()=>{
  let live=true;
  const readState=()=>api("/dumpbox/api/native/state").then(result=>{if(live){setConnection(result.data);setFailed(false)}}).catch(()=>{if(live){setConnection({connected:false,authenticated:false,server:null,user:null});setFailed(true)}});
  readState();
  const heartbeat=setInterval(readState,20000);
  const switchServer=async()=>{
   try{await api("/dumpbox/api/native/disconnect",{method:"POST"})}catch{}
   if(live)setConnection({connected:false,authenticated:false,server:null,user:null});
  };
  window.addEventListener("dumpbox:native-switch",switchServer);
  const openAdmin=()=>{setPanel("settings");setTimeout(()=>window.dispatchEvent(new Event("dumpbox:native-open-server-admin")),0)};
  window.addEventListener("dumpbox:open-server-admin",openAdmin);
  return()=>{live=false;clearInterval(heartbeat);window.removeEventListener("dumpbox:native-switch",switchServer);window.removeEventListener("dumpbox:open-server-admin",openAdmin)};
 },[]);
 if(!connection)return <div className="auth"><div className="auth-box"><div className="auth-logo"><Mark/><span>dumpbox</span></div><p className="muted">Starting secure connection…</p></div></div>;
 if(failed)return <NativeConnection connection={{connected:false}} onState={setConnection}/>;
 if(connection.connected&&connection.authenticated){
  const path=location.pathname;
  if(path.startsWith("/dumpbox/s/"))return <PublicShare token={safeDecodeSegment(path.slice("/dumpbox/s/".length).split("/")[0])}/>;
  if(path.startsWith("/dumpbox/n/"))return <PublicNote Mark={Mark} token={safeDecodeSegment(path.slice("/dumpbox/n/".length).split("/")[0])}/>;
  if(path.startsWith("/dumpbox/r/"))return <DropRoom initialCode={safeDecodeSegment(path.slice("/dumpbox/r/".length).split("/")[0])}/>;
  return <FileManagerApp nativeSessionPersisted={connection.sessionPersisted}/>;
 }
 return <NativeConnection connection={connection} onState={setConnection} onConnected={()=>location.reload()}/>;
}

const rootEl=document.getElementById("root");
if(rootEl)createRoot(rootEl).render(<App/>);
