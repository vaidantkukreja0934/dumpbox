import React,{useCallback,useEffect,useMemo,useRef,useState}from"react";
import{StickyNote,Plus,Search,X,Pin,Star,Share2,Clock,CalendarDays,Archive,Trash2,Notebook,NotebookPen,Tag,Hash,MoreHorizontal,ChevronDown,Inbox,CloudOff,AlertTriangle,Files,Pencil,ArrowDownUp,RotateCcw,Library,KeyRound,Link2,ExternalLink,Eye,EyeOff,Copy}from"lucide-react";
import{Confirm,Modal}from"../ui.jsx";
import{nfetch,qs,when,localDate,ui}from"./api.js";
import{NotesCtx}from"./ctx.js";
import{Pop,MI,Sep,Prompt,TagInput,Skeleton}from"./parts.jsx";
import{NoteMenu}from"./menus.jsx";
import{ShareDialog,VersionDialog}from"./dialogs.jsx";
import NoteEditor from"./NoteEditor.jsx";
import{DumpBar,KINDS,RESERVED,kindOf,urlIn,hostOf,secretValue,copyText}from"./dump.jsx";
import"./notes.css";

const SORTS=[["updated_desc","Recently updated"],["updated_asc","Oldest updated"],["created_desc","Recently created"],["created_asc","Oldest created"],["title_asc","Title A–Z"],["title_desc","Title Z–A"]];
const VIEWS=[["all","All notes",StickyNote],["pinned","Pinned",Pin],["recent","Recent",Clock],["favorites","Favorites",Star],["shared","Shared",Share2],["daily","Daily notes",CalendarDays],["archive","Archive",Archive],["trash","Trash",Trash2]];
const EMPTY={
 all:["No notes yet","Dump a thought, a link or a key in the box above, or start a full note. Everything saves as you type.",StickyNote],
 pinned:["Nothing pinned","Pin the notes you reach for most and they will wait for you here.",Pin],
 recent:["Nothing recent","Notes you write in will show up here.",Clock],
 favorites:["No favorites","Star a note to find it here.",Star],
 shared:["No shared notes","Notes with an active public link appear here.",Share2],
 daily:["No daily notes","Open today’s note to start a journal or a plan for the day.",CalendarDays],
 archive:["Archive is empty","Archive notes you want out of the way but not deleted.",Archive],
 trash:["Trash is empty","Deleted notes stay here until you delete them permanently.",Trash2]
};
const PAGE=50;

export default function Notes({toast}){
 const saved=useMemo(()=>ui.get(),[]);
 const[filter,setFilter]=useState({view:"all",notebook:null,tag:null});
 const[q,setQ]=useState(""),[sort,setSort]=useState(saved.sort||"updated_desc");
 const[list,setList]=useState({items:[],total:0,hasMore:false,state:"loading",error:""});
 const[meta,setMeta]=useState({counts:{},notebooks:[],unfiled:0,tags:[],pinned:[]});
 const[openId,setOpenId]=useState(null),[layout,setLayout]=useState("wide"),[libOpen,setLibOpen]=useState(false),[focus,setFocus]=useState(false);
 const[dlg,setDlg]=useState(null),[menu,setMenu]=useState(null),[newMenu,setNewMenu]=useState(null),[sortMenu,setSortMenu]=useState(null),[tpls,setTpls]=useState(null);
 const[tick,setTick]=useState(0),[online,setOnline]=useState(typeof navigator==="undefined"||navigator.onLine!==false);
 const root=useRef(null),search=useRef(null),sentinel=useRef(null),editorApi=useRef(null),libBtn=useRef(null),libNav=useRef(null),focusTitleFor=useRef(null),reqN=useRef(0),refreshT=useRef(null),itemsRef=useRef([]);
 itemsRef.current=list.items;
 const filterRef=useRef(filter),qRef=useRef(q),sortRef=useRef(sort);
 filterRef.current=filter;qRef.current=q;sortRef.current=sort;

 /* ---------- data ---------- */
 const params=useCallback((offset,limit)=>{
  const f=filterRef.current;
  return qs({view:f.view,notebook:f.notebook===null?undefined:f.notebook,tag:f.tag||undefined,q:qRef.current.trim()||undefined,sort:sortRef.current,limit,offset});
 },[]);
 const load=useCallback(async({append=false,keep=false}={})=>{
  const n=++reqN.current,offset=append?itemsRef.current.length:0,limit=keep?Math.min(100,Math.max(PAGE,itemsRef.current.length)):PAGE;
  if(!append&&!keep)setList(l=>({...l,state:"loading",error:""}));
  try{
   const j=await nfetch("/notes"+params(offset,limit));
   if(n!==reqN.current)return;
   setList(l=>({items:append?[...l.items,...j.notes.filter(x=>!l.items.some(y=>y.id===x.id))]:j.notes,total:j.total,hasMore:j.hasMore,state:"ready",error:""}));
  }catch(e){if(n===reqN.current)setList(l=>keep||append?l:({...l,state:"error",error:e.message}))}
 },[params]);
 const loadMeta=useCallback(()=>nfetch("/notes/meta").then(setMeta).catch(()=>{}),[]);
 const refresh=useCallback(()=>{clearTimeout(refreshT.current);refreshT.current=setTimeout(()=>{load({keep:true});loadMeta();setTick(t=>t+1)},350)},[load,loadMeta]);
 useEffect(()=>{loadMeta()},[loadMeta]);
 useEffect(()=>{
  const t=setTimeout(()=>load(),q?220:0);
  return()=>clearTimeout(t);
 },[filter,q,sort,load]);
 useEffect(()=>{
  let es,closed=false,retry;
  const connect=()=>{
   es=new EventSource("/dumpbox/api/events");
   es.addEventListener("change",e=>{try{if(JSON.parse(e.data).kind==="notes")refresh()}catch{/* ignore */}});
   es.onerror=()=>{es.close();if(!closed)retry=setTimeout(connect,4000)};
  };
  connect();
  return()=>{closed=true;clearTimeout(retry);clearTimeout(refreshT.current);es&&es.close()};
 },[refresh]);
 useEffect(()=>{
  const on=()=>setOnline(true),off=()=>setOnline(false);
  window.addEventListener("online",on);window.addEventListener("offline",off);
  return()=>{window.removeEventListener("online",on);window.removeEventListener("offline",off)};
 },[]);
 useEffect(()=>{
  const el=sentinel.current;if(!el||!list.hasMore)return;
  const io=new IntersectionObserver(es=>{if(es[0].isIntersecting)load({append:true})},{rootMargin:"200px"});
  io.observe(el);return()=>io.disconnect();
 },[list.hasMore,list.items.length,load]);

 /* ---------- layout ---------- */
 useEffect(()=>{
  const el=root.current;if(!el)return;
  const ro=new ResizeObserver(([e])=>{const w=e.contentRect.width;setLayout(w>=1000?"wide":w>=640?"medium":"narrow")});
  ro.observe(el);return()=>ro.disconnect();
 },[]);

 /* ---------- actions ---------- */
 const call=async(path,opts,okMsg)=>{
  try{const j=await nfetch(path,opts);if(okMsg)toast(okMsg,"ok");return j}
  catch(e){toast(e.message||"Something went wrong","error");return null}
 };
 const applyNote=j=>{if(j&&j.note&&editorApi.current)editorApi.current.merge(j.note);refresh();return j};
 const openNote=useCallback(id=>{setOpenId(id);setLibOpen(false)},[]);
 const closeNote=useCallback(()=>{setOpenId(null);setFocus(false)},[]);
 const createNote=useCallback(async(opts={})=>{
  const f=filterRef.current;
  const j=await call("/notes",{method:"POST",json:{...opts,date:localDate(),notebookId:typeof f.notebook==="number"?f.notebook:undefined,tags:f.tag?[f.tag]:undefined}});
  if(!j)return;
  if(f.view==="trash"||f.view==="archive"){setFilter({view:"all",notebook:null,tag:null})}
  focusTitleFor.current=j.note.id;openNote(j.note.id);refresh();
 // eslint-disable-next-line react-hooks/exhaustive-deps
 },[openNote,refresh]);
 const openDaily=async()=>{
  const j=await call("/notes/daily",{method:"POST",json:{date:localDate()}});
  if(j){openNote(j.note.id);refresh()}
 };
 const act={
  pin:async n=>applyNote(await call(`/notes/${n.id}/pin`,{method:"POST"})),
  favorite:async n=>applyNote(await call(`/notes/${n.id}/favorite`,{method:"POST"})),
  archive:async n=>{const j=applyNote(await call(`/notes/${n.id}/archive`,{method:"POST"},n.archived?"Unarchived":"Archived"));if(j&&openId===n.id&&!n.archived)closeNote()},
  duplicate:async n=>{const j=await call(`/notes/${n.id}/duplicate`,{method:"POST"},"Duplicated");if(j){refresh();openNote(j.note.id)}},
  move:async(n,nb)=>applyNote(await call(`/notes/${n.id}/move`,{method:"POST",json:{notebookId:nb}},nb?"Moved to notebook":"Moved to Inbox")),
  share:n=>setDlg({type:"share",note:n}),
  history:n=>setDlg({type:"history",note:n}),
  editTags:n=>setDlg({type:"tags",note:n}),
  rename:n=>setDlg({type:"rename",note:n}),
  saveTemplate:n=>setDlg({type:"template",note:n}),
  newNotebook:cb=>setDlg({type:"notebook",cb}),
  purge:n=>setDlg({type:"purge",note:n}),
  restore:n=>restoreNote(n.id),
  trash:async n=>{if(await call(`/notes/${n.id}`,{method:"DELETE"},"Moved to Trash")){if(openId===n.id)closeNote();refresh()}},
  exportAs:async(n,fmt)=>{
   if(editorApi.current&&openId===n.id)await editorApi.current.flush();
   const url=`/dumpbox/api/notes/${n.id}/export?format=${fmt}`;
   if(fmt==="pdf"){window.open(url,"_blank","noopener")}
   else{const a=document.createElement("a");a.href=url;a.download="";document.body.appendChild(a);a.click();a.remove()}
  }
 };
 const restoreNote=async id=>{const j=await call(`/notes/${id}/restore`,{method:"POST"},"Restored");if(j){applyNote(j);if(editorApi.current)editorApi.current.merge(j.note)}};
 const ctx={toast,meta,tick,focus,layout,act,openNote,closeNote,createNote,restoreNote,
  toggleFocus:()=>setFocus(f=>!f),
  afterChange:()=>refresh(),
  registerEditor:api=>{editorApi.current=api},
  consumeFocusTitle:id=>{const y=focusTitleFor.current===id;if(y)focusTitleFor.current=null;return y}};

 /* ---------- keyboard ---------- */
 useEffect(()=>{
  const key=e=>{
   const mod=e.ctrlKey||e.metaKey;
   if(mod&&!e.shiftKey&&!e.altKey&&e.key.toLowerCase()==="n"){e.preventDefault();createNote()}
   else if(mod&&!e.shiftKey&&!e.altKey&&e.key.toLowerCase()==="f"){e.preventDefault();setFocus(false);setOpenId(null);setTimeout(()=>search.current&&search.current.focus(),30)}
   else if(e.key==="Escape"&&!document.querySelector(".scrim,.nt-pop")){
    if(libOpen)setLibOpen(false);else if(focus)setFocus(false);
    else if(document.activeElement===search.current&&q){setQ("")}
   }
  };
  window.addEventListener("keydown",key);return()=>window.removeEventListener("keydown",key);
 },[createNote,libOpen,focus,q]);
 /* the library drawer takes focus when it opens and gives it back when it closes */
 const wasOpen=useRef(false);
 useEffect(()=>{
  if(libOpen){wasOpen.current=true;const b=libNav.current&&libNav.current.querySelector("button");b&&b.focus()}
  else if(wasOpen.current){wasOpen.current=false;const ae=document.activeElement;if(libBtn.current&&(ae===document.body||(libNav.current&&libNav.current.contains(ae))))libBtn.current.focus()}
 },[libOpen]);

 /* ---------- derived ---------- */
 const tagKey=filter.tag?filter.tag.toLowerCase():"";
 const nbName=typeof filter.notebook==="number"?(meta.notebooks.find(b=>b.id===filter.notebook)||{}).name:filter.notebook==="none"?"Inbox":null;
 const heading=({secret:"Secrets",link:"Links",checklist:"Checklists"})[tagKey]||(filter.tag?"#"+filter.tag:nbName||(VIEWS.find(v=>v[0]===filter.view)||VIEWS[0])[1]);
 const pickFilter=f=>{setFilter(f);setQ("");setLibOpen(false);setOpenId(null)};
 const sortLabel=(SORTS.find(s=>s[0]===sort)||SORTS[0])[1];
 const emptyKey=filter.view;
 const tagCount=n=>(meta.tags.find(t=>t.name.toLowerCase()===n)||{}).count||0;
 const isAll=filter.view==="all"&&filter.notebook===null&&!filter.tag;
 const kindHint=tagKey==="secret"?"secret":tagKey==="link"?"link":"note";
 const dumpWhere=typeof filter.notebook==="number"?(nbName||"this notebook"):"Inbox";
 const canDump=filter.view!=="trash"&&filter.view!=="archive";

 const countFor=v=>({all:meta.counts.all,pinned:meta.counts.pinned,favorites:meta.counts.favorites,shared:meta.counts.shared,daily:meta.counts.daily,archive:meta.counts.archive,trash:meta.counts.trash})[v];
 const dropOnto=(e,nb)=>{
  const id=Number(e.dataTransfer.getData("application/x-dumpbox-note"));e.preventDefault();e.currentTarget.classList.remove("drop");
  if(id)act.move({id},nb);
 };
 const dropProps=nb=>({
  onDragOver:e=>{if([...e.dataTransfer.types].includes("application/x-dumpbox-note")){e.preventDefault();e.currentTarget.classList.add("drop")}},
  onDragLeave:e=>e.currentTarget.classList.remove("drop"),onDrop:e=>dropOnto(e,nb)
 });

 /* quick dump: the existing POST /notes with title, body, tags and notebook */
 const dump=async p=>{
  const f=filterRef.current,inherit=f.tag&&!RESERVED.includes(f.tag.toLowerCase())?[f.tag]:[];
  const tags=[...new Set([...inherit,...p.tags])];
  const j=await call("/notes",{method:"POST",json:{title:p.title,body:p.body,tags:tags.length?tags:undefined,notebookId:typeof f.notebook==="number"?f.notebook:undefined,date:localDate()}});
  if(!j)return false;
  toast(typeof f.notebook==="number"?"Saved to "+(nbName||"notebook"):"Saved to Inbox","ok");
  load({keep:true});loadMeta();setTick(t=>t+1);
  return true;
 };

 return <NotesCtx.Provider value={ctx}>
  <div ref={root} className="nt" data-layout={layout} data-focus={focus?"1":"0"} data-pane={openId?"editor":"list"}>
   <section className="nt-list" aria-label="Notes list" hidden={!!openId}>
    <div className="nt-lscroll"><div className="nt-stream">
     <header className="nt-head">
      <h1 className="nt-h trunc">{heading}</h1><span className="count">{list.state==="ready"?list.total:""}</span>
      <div className="search nt-search"><Search/><input ref={search} value={q} onChange={e=>setQ(e.target.value)} placeholder="Search title, text and tags" aria-label="Search notes" maxLength={100}/>{q&&<button aria-label="Clear search" onClick={()=>setQ("")}><X/></button>}</div>
      <div className="nt-head-actions">
       {filter.view==="trash"&&list.total>0&&<button className="btn sm danger" onClick={()=>setDlg({type:"empty"})}>Empty Trash</button>}
       <button className="btn ghost nt-hbtn nt-iconly" title="Today’s note" onClick={openDaily}><CalendarDays/><span className="nt-sr">Today’s note</span></button>
       <button ref={libBtn} className="btn ghost nt-hbtn" aria-label="Library: views, notebooks and tags" aria-haspopup="dialog" aria-expanded={libOpen} title="Library: views, notebooks and tags" onClick={()=>setLibOpen(true)}><Library/><span className="nt-lbl">Library</span></button>
       <div className="nt-split">
        <button className="btn primary nt-newbtn" aria-label="New note" onClick={()=>createNote()}><Plus/><span className="nt-lbl">New note</span></button>
        <button className="btn primary nt-newcaret" aria-label="New from template" aria-haspopup="menu" onClick={e=>{setNewMenu(e.currentTarget);if(!tpls)nfetch("/notes/templates").then(j=>setTpls(j.templates)).catch(()=>setTpls([]))}}><ChevronDown/></button>
       </div>
      </div>
     </header>

     {canDump&&<DumpBar save={dump} where={dumpWhere} kindHint={kindHint}/>}

     <div className="nt-filters">
      <div className="nt-chips" role="group" aria-label="Filter notes">
       <FilterChip on={isAll} onClick={()=>pickFilter({view:"all",notebook:null,tag:null})} count={meta.counts.all}>Everything</FilterChip>
       <FilterChip on={filter.notebook==="none"&&!filter.tag} drop={dropProps(null)} onClick={()=>pickFilter({view:"all",notebook:"none",tag:null})} count={meta.unfiled}>Inbox</FilterChip>
       <FilterChip on={filter.view==="pinned"&&filter.notebook===null&&!filter.tag} onClick={()=>pickFilter({view:"pinned",notebook:null,tag:null})} count={meta.counts.pinned}>Pinned</FilterChip>
       <FilterChip on={tagKey==="secret"} onClick={()=>pickFilter({view:"all",notebook:null,tag:"secret"})} count={tagCount("secret")}>Secrets</FilterChip>
       <FilterChip on={tagKey==="link"} onClick={()=>pickFilter({view:"all",notebook:null,tag:"link"})} count={tagCount("link")}>Links</FilterChip>
       {meta.notebooks.length>0&&<i className="nt-chipsep" aria-hidden="true"/>}
       {meta.notebooks.map(b=><FilterChip key={b.id} on={filter.notebook===b.id} dot={"hsl("+((b.id*67)%360)+" 55% 62%)"} drop={dropProps(b.id)} onClick={()=>pickFilter({view:"all",notebook:b.id,tag:null})} count={b.count}>{b.name}</FilterChip>)}
       <button type="button" className="nt-fchip add" onClick={()=>act.newNotebook(null)} aria-label="New notebook" title="New notebook"><Plus/><span>Notebook</span></button>
      </div>
      <button className="btn icon-btn nt-sort" aria-label={"Sort: "+sortLabel} title={"Sort: "+sortLabel} aria-haspopup="menu" onClick={e=>setSortMenu(e.currentTarget)}><ArrowDownUp/></button>
     </div>

     {!online&&<div className="nt-offline"><CloudOff/>You’re offline. Open notes keep their changes on this device.</div>}
     {tagKey==="secret"&&list.state==="ready"&&<div className="nt-notice"><KeyRound/><span>Values are hidden on screen only. Notes are stored as plain text on this server, so keep anything high-risk in a password manager.</span></div>}

     {list.state==="loading"&&<Skeleton rows={6}/>}
     {list.state==="error"&&<div className="nt-empty"><AlertTriangle/><h3>Couldn’t load notes</h3><p className="muted">{list.error}</p><button className="btn" onClick={()=>load()}><RotateCcw/>Try again</button></div>}
     {list.state==="ready"&&list.items.length===0&&(q?<div className="nt-empty"><Search/><h3>No matches</h3><p className="muted">Nothing found for “{q}”.</p><button className="btn" onClick={()=>setQ("")}>Clear search</button></div>
      :(()=>{const custom=tagKey==="secret"?["No secrets yet","Pick Secret in the box above to keep a key or password.",KeyRound]:tagKey==="link"?["No links yet","Paste a web address in the box above to save it.",Link2]:null;
       const[t,d,I]=custom||(filter.tag||typeof filter.notebook!=="undefined"&&filter.notebook!==null?[filter.tag?"No notes with this tag":(filter.notebook==="none"?"Inbox is clear":"This notebook is empty"),filter.tag?"Add the tag to a note to see it here.":(filter.notebook==="none"?"Everything you dump lands here until you file it.":"Dump something while this notebook is open, or drag a note onto it."),filter.tag?Tag:NotebookPen]:EMPTY[emptyKey]||EMPTY.all);
       return <div className="nt-empty"><I/><h3>{t}</h3><p className="muted">{d}</p>{(filter.view==="all"||filter.view==="recent")&&!custom&&<button className="btn primary" onClick={()=>createNote()}><Plus/>New note</button>}</div>})())}

     <ul className="nt-rows" role="listbox" aria-label="Notes">
      {list.items.map(n=><Row key={n.id} n={n} on={openId===n.id} filter={filter} meta={meta} toast={toast}
       onOpen={()=>openNote(n.id)} onMenu={(a)=>setMenu({kind:"note",item:n,anchor:a})}/>)}
     </ul>
     {list.hasMore&&<div ref={sentinel} className="nt-more"><button className="btn sm" onClick={()=>load({append:true})}>Load more</button></div>}
    </div></div>
   </section>

   {openId&&<main className="nt-pane"><NoteEditor key={openId} id={openId}/></main>}

   {libOpen&&<div className="nt-scrim" onClick={()=>setLibOpen(false)}/>}
   <nav className={"nt-nav drawer"} hidden={!libOpen} aria-label="Library" ref={libNav}>
    <div className="nt-nav-top"><h2>Library</h2><button className="icon" aria-label="Close library" onClick={()=>setLibOpen(false)}><X/></button></div>
    <div className="nt-nav-scroll">
     <div className="nt-group">{VIEWS.map(([id,label,Ic])=><button key={id} className={"nt-navitem"+(filter.view===id&&filter.notebook===null&&!filter.tag?" on":"")} onClick={()=>pickFilter({view:id,notebook:null,tag:null})} aria-current={filter.view===id&&filter.notebook===null&&!filter.tag?"page":undefined}>
      <Ic/><span className="grow">{label}</span>{countFor(id)>0&&<b>{countFor(id)}</b>}</button>)}</div>

     {meta.pinned.length>0&&<div className="nt-group"><h4>Pinned notes</h4>{meta.pinned.slice(0,6).map(p=><button key={p.id} className={"nt-navitem sub"+(openId===p.id?" on":"")} onClick={()=>openNote(p.id)}><Pin/><span className="grow trunc">{p.title||"Untitled"}</span></button>)}</div>}

     <div className="nt-group"><div className="nt-gh"><h4>Notebooks</h4><button className="icon xs" aria-label="New notebook" title="New notebook" onClick={()=>act.newNotebook(null)}><Plus/></button></div>
      {meta.notebooks.map(b=><div key={b.id} className={"nt-navitem has-more"+(filter.notebook===b.id?" on":"")} {...dropProps(b.id)}>
       <button className="nt-navmain" onClick={()=>pickFilter({view:"all",notebook:b.id,tag:null})}><Notebook/><span className="grow trunc">{b.name}</span>{b.count>0&&<b>{b.count}</b>}</button>
       <button className="icon xs more" aria-label={"Notebook actions for "+b.name} onClick={e=>setMenu({kind:"notebook",item:b,anchor:e.currentTarget})}><MoreHorizontal/></button></div>)}
      {meta.notebooks.length>0&&<div className={"nt-navitem"+(filter.notebook==="none"?" on":"")} {...dropProps(null)}><button className="nt-navmain" onClick={()=>pickFilter({view:"all",notebook:"none",tag:null})}><Inbox/><span className="grow">Inbox</span>{meta.unfiled>0&&<b>{meta.unfiled}</b>}</button></div>}
      {meta.notebooks.length===0&&<p className="nt-hint">Group related notes into notebooks. Drag a note onto one to file it.</p>}
     </div>

     <div className="nt-group"><div className="nt-gh"><h4>Tags</h4></div>
      {meta.tags.map(t=><div key={t.id} className={"nt-navitem has-more"+(filter.tag&&filter.tag.toLowerCase()===t.name.toLowerCase()?" on":"")}>
       <button className="nt-navmain" onClick={()=>pickFilter({view:"all",notebook:null,tag:t.name})}><Hash/><span className="grow trunc">{t.name}</span>{t.count>0&&<b>{t.count}</b>}</button>
       <button className="icon xs more" aria-label={"Tag actions for "+t.name} onClick={e=>setMenu({kind:"tag",item:t,anchor:e.currentTarget})}><MoreHorizontal/></button></div>)}
      {meta.tags.length===0&&<p className="nt-hint">Add tags from the line under a note’s title.</p>}
     </div>
    </div>
   </nav>
  </div>

  {newMenu&&<Pop anchor={newMenu} align="end" onClose={()=>setNewMenu(null)}>
   <MI icon={Plus} onClick={()=>{setNewMenu(null);createNote()}} hint="Ctrl N">Blank note</MI><Sep/>
   {tpls===null&&<div className="nt-pop-note">Loading templates…</div>}
   {(tpls||[]).filter(t=>t.id!=="builtin:blank").map(t=><div key={t.id} className="nt-mi-wrap"><MI icon={Files} onClick={()=>{setNewMenu(null);createNote({templateId:t.id})}}>{t.name}</MI>
    {!t.builtin&&<button className="icon xs" aria-label={"Delete template "+t.name} onClick={async()=>{if(await call("/note-templates/"+t.id.slice(5),{method:"DELETE"},"Template deleted"))setTpls(x=>x.filter(y=>y.id!==t.id))}}><X/></button>}</div>)}
  </Pop>}
  {sortMenu&&<Pop anchor={sortMenu} align="end" onClose={()=>setSortMenu(null)}>
   {SORTS.map(([v,l])=><MI key={v} on={sort===v} onClick={()=>{setSortMenu(null);setSort(v);ui.set({sort:v})}}>{l}</MI>)}
  </Pop>}
  {menu&&menu.kind==="note"&&<NoteMenu note={menu.item} anchor={menu.anchor} align="end" onClose={()=>setMenu(null)}/>}
  {menu&&menu.kind==="notebook"&&<Pop anchor={menu.anchor} align="end" onClose={()=>setMenu(null)}>
   <MI icon={Pencil} onClick={()=>{const b=menu.item;setMenu(null);setDlg({type:"nbrename",item:b})}}>Rename…</MI>
   <MI icon={Trash2} danger onClick={()=>{const b=menu.item;setMenu(null);setDlg({type:"nbdelete",item:b})}}>Delete…</MI></Pop>}
  {menu&&menu.kind==="tag"&&<Pop anchor={menu.anchor} align="end" onClose={()=>setMenu(null)}>
   <MI icon={Pencil} onClick={()=>{const t=menu.item;setMenu(null);setDlg({type:"tagrename",item:t})}}>Rename…</MI>
   <MI icon={Trash2} danger onClick={()=>{const t=menu.item;setMenu(null);setDlg({type:"tagdelete",item:t})}}>Delete…</MI></Pop>}

  {dlg&&dlg.type==="share"&&<ShareDialog note={dlg.note} toast={toast} onClose={()=>setDlg(null)} onChanged={()=>{refresh();if(editorApi.current)nfetch("/notes/"+dlg.note.id).then(j=>editorApi.current&&editorApi.current.merge(j.note)).catch(()=>{})}}/>}
  {dlg&&dlg.type==="history"&&<VersionDialog note={dlg.note} toast={toast} onClose={()=>setDlg(null)} onRestored={n=>{if(editorApi.current&&openId===n.id)editorApi.current.replace(n);refresh()}}/>}
  {dlg&&dlg.type==="tags"&&<TagsDialog note={dlg.note} meta={meta} toast={toast} onClose={()=>setDlg(null)} onSaved={j=>applyNote(j)}/>}
  {dlg&&dlg.type==="rename"&&<Prompt title="Rename note" label="Title" initial={dlg.note.title} maxLength={200} submitLabel="Rename" onClose={()=>setDlg(null)}
   onSubmit={async v=>{
    if(editorApi.current&&openId===dlg.note.id){editorApi.current.setTitle(v);return}
    const cur=await nfetch("/notes/"+dlg.note.id);
    await nfetch("/notes/"+dlg.note.id,{method:"PUT",json:{title:v,baseRevision:cur.note.revision}});refresh();
   }}/>}
  {dlg&&dlg.type==="template"&&<Prompt title="Save as template" label="Template name" initial={dlg.note.title} maxLength={80} submitLabel="Save template" onClose={()=>setDlg(null)}
   onSubmit={async v=>{await nfetch("/note-templates",{method:"POST",json:{noteId:dlg.note.id,name:v}});setTpls(null);toast("Template saved. Find it under New note ▾","ok")}}/>}
  {dlg&&dlg.type==="notebook"&&<Prompt title="New notebook" label="Name" maxLength={80} submitLabel="Create" onClose={()=>setDlg(null)}
   onSubmit={async v=>{const j=await nfetch("/notebooks",{method:"POST",json:{name:v}});await loadMeta();if(dlg.cb)dlg.cb(j.notebook)}}/>}
  {dlg&&dlg.type==="nbrename"&&<Prompt title="Rename notebook" label="Name" initial={dlg.item.name} maxLength={80} submitLabel="Rename" onClose={()=>setDlg(null)}
   onSubmit={async v=>{await nfetch("/notebooks/"+dlg.item.id,{method:"PATCH",json:{name:v}});loadMeta()}}/>}
  {dlg&&dlg.type==="tagrename"&&<Prompt title="Rename tag" label="Tag" initial={dlg.item.name} maxLength={40} submitLabel="Rename" onClose={()=>setDlg(null)}
   onSubmit={async v=>{await nfetch("/note-tags/"+dlg.item.id,{method:"PATCH",json:{name:v}});if(filter.tag===dlg.item.name)setFilter(f=>({...f,tag:v}));refresh()}}/>}
  {dlg&&dlg.type==="nbdelete"&&<Confirm c={{title:`Delete “${dlg.item.name}”?`,body:"The notebook is removed. Its notes are kept and move to Inbox.",label:"Delete notebook",danger:true,run:async()=>{const id=dlg.item.id;setDlg(null);if(await call("/notebooks/"+id,{method:"DELETE"},"Notebook deleted")){if(filter.notebook===id)setFilter({view:"all",notebook:null,tag:null});refresh()}}}} onClose={()=>setDlg(null)}/>}
  {dlg&&dlg.type==="tagdelete"&&<Confirm c={{title:`Delete tag “${dlg.item.name}”?`,body:"The tag is removed from every note. The notes themselves are not deleted.",label:"Delete tag",danger:true,run:async()=>{const t=dlg.item;setDlg(null);if(await call("/note-tags/"+t.id,{method:"DELETE"},"Tag deleted")){if(filter.tag===t.name)setFilter({view:"all",notebook:null,tag:null});refresh()}}}} onClose={()=>setDlg(null)}/>}
  {dlg&&dlg.type==="purge"&&<Confirm c={{title:"Delete permanently?",body:"This note, its version history and its share links will be deleted for good. Files attached to it stay in dumpbox.",label:"Delete forever",danger:true,run:async()=>{const n=dlg.note;setDlg(null);if(await call(`/notes/${n.id}?permanent=1`,{method:"DELETE"},"Note deleted")){if(openId===n.id)closeNote();refresh()}}}} onClose={()=>setDlg(null)}/>}
  {dlg&&dlg.type==="empty"&&<Confirm c={{title:"Empty Trash?",body:`${list.total} note${list.total===1?"":"s"} will be deleted permanently, with their history and share links.`,label:"Empty Trash",danger:true,run:async()=>{setDlg(null);if(await call("/notes/trash/empty",{method:"POST"},"Trash emptied")){if(openId&&filter.view==="trash")closeNote();refresh()}}}} onClose={()=>setDlg(null)}/>}
 </NotesCtx.Provider>;
}

function TagsDialog({note,meta,toast,onClose,onSaved}){
 const[tags,setTags]=useState(note.tags||[]),[busy,setBusy]=useState(false);
 const save=async()=>{
  setBusy(true);
  try{onSaved(await nfetch(`/notes/${note.id}/tags`,{method:"PUT",json:{tags}}));onClose()}
  catch(e){toast(e.message,"error");setBusy(false)}
 };
 return <Modal onClose={onClose} cls="sm"><div className="form"><h2>Tags</h2>
  <TagInput tags={tags} allTags={meta.tags.map(t=>t.name)} onChange={setTags} autoFocus/>
  <p className="muted nt-small">Press Enter or comma to add a tag.</p>
  <div className="row gap" style={{width:"100%",justifyContent:"flex-end"}}><button className="btn ghost" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} onClick={save}>Save</button></div></div></Modal>;
}

function FilterChip({on,onClick,children,count,drop,dot}){
 return <button type="button" className={"nt-fchip"+(on?" on":"")} aria-pressed={on} onClick={onClick} {...(drop||{})}>
  {dot&&<i className="nt-dot" style={{background:dot}} aria-hidden="true"/>}<span>{children}</span>{count>0&&<b>{count}</b>}</button>;
}

/* One note in the list. Secret, link and checklist notes get a kind-aware body; everything else shows the preview. */
function Row({n,on,filter,meta,toast,onOpen,onMenu}){
 const kind=kindOf(n),[val,setVal]=useState(null),timer=useRef(null);
 useEffect(()=>()=>clearTimeout(timer.current),[]);
 const KIcon=(KINDS.find(k=>k[0]===kind)||KINDS[0])[2],kLabel=(KINDS.find(k=>k[0]===kind)||KINDS[0])[1];
 const fetchVal=async()=>{
  try{const j=await nfetch("/notes/"+n.id);return secretValue(j.note.body)}
  catch(e){toast(e.message||"Couldn’t load the value","error");return null}
 };
 const reveal=async e=>{
  e.stopPropagation();
  if(val!==null){setVal(null);return}
  const v=await fetchVal();if(v===null)return;
  setVal(v);clearTimeout(timer.current);timer.current=setTimeout(()=>setVal(null),20000);
 };
 const copy=async e=>{
  e.stopPropagation();
  const v=val!==null?val:await fetchVal();if(v===null)return;
  if(await copyText(v))toast("Copied","ok");else toast("Couldn’t copy. Reveal the value and copy it by hand.","error");
 };
 const url=kind==="link"?urlIn(n.preview)||urlIn(n.title):null;
 const tags=(n.tags||[]).filter(t=>!RESERVED.includes(t.toLowerCase()));
 const nb=n.notebookId&&typeof filter.notebook!=="number"?(meta.notebooks.find(b=>b.id===n.notebookId)||{}).name:null;
 return <li><div role="option" aria-selected={on} tabIndex={0} draggable={!n.trashedAt} className={"nt-row k-"+kind+(on?" on":"")}
  onClick={onOpen} onKeyDown={e=>{if(e.target===e.currentTarget&&(e.key==="Enter"||e.key===" ")){e.preventDefault();onOpen()}}}
  onContextMenu={e=>{e.preventDefault();onMenu({left:e.clientX,right:e.clientX,top:e.clientY,bottom:e.clientY})}}
  onDragStart={e=>{e.dataTransfer.setData("application/x-dumpbox-note",String(n.id));e.dataTransfer.effectAllowed="move"}}>
  <div className="nt-row-top">
   {kind!=="note"&&<span className={"nt-kindtag k-"+kind}><KIcon/>{kLabel}</span>}
   <strong className={n.title?"":"untitled"}>{n.title||"Untitled"}</strong>
   <span className="nt-row-flags">{n.pinned&&<Pin aria-label="Pinned"/>}{n.favorite&&<Star aria-label="Favorite"/>}{n.shared&&<Share2 aria-label="Shared"/>}</span>
  </div>
  {kind==="secret"
   ?<div className="nt-secret"><code className={val!==null?"shown":""} aria-live="polite">{val!==null?val:"••••••••••••"}</code>
     <button className="icon xs" aria-label={val!==null?"Hide value":"Reveal value"} title={val!==null?"Hide":"Reveal"} onClick={reveal}>{val!==null?<EyeOff/>:<Eye/>}</button>
     <button className="icon xs" aria-label="Copy value" title="Copy" onClick={copy}><Copy/></button></div>
   :kind==="link"&&url
   ?<p className="nt-linkline"><span className="trunc">{hostOf(url)}</span>
     <button className="icon xs" aria-label={"Open "+hostOf(url)} title="Open link" onClick={e=>{e.stopPropagation();window.open(url,"_blank","noopener,noreferrer")}}><ExternalLink/></button></p>
   :<p>{n.preview||"No additional text"}</p>}
  <div className="nt-row-meta"><span>{when(n.trashedAt||n.updatedAt)}</span>{nb&&<span className="nt-nb"><Notebook/>{nb}</span>}
   {tags.slice(0,2).map(t=><span key={t} className="nt-tag">#{t}</span>)}{tags.length>2&&<span className="nt-tag">+{tags.length-2}</span>}</div>
  <button className="icon xs nt-row-more" aria-label="Note actions" aria-haspopup="menu" onClick={e=>{e.stopPropagation();onMenu(e.currentTarget)}}><MoreHorizontal/></button>
 </div></li>;
}
