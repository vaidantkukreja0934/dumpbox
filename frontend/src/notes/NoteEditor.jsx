import React,{useCallback,useContext,useEffect,useLayoutEffect,useMemo,useRef,useState}from"react";
import{createPortal}from"react-dom";
import{EditorContent,useEditor,useEditorState}from"@tiptap/react";
import{Bold,Italic,Underline,Strikethrough,Highlighter,Code,SquareCode,List,ListOrdered,ListChecks,TextQuote,Minus,Table as TableIcon,Link2,ImagePlus,Paperclip,Undo2,Redo2,IndentIncrease,IndentDecrease,FileCode2,Maximize2,Minimize2,Info,History,Share2,MoreHorizontal,ChevronLeft,ChevronDown,CloudOff,Loader2,AlertTriangle,Check,Pin,Star,Trash2,RotateCcw,NotebookPen}from"lucide-react";
import{Confirm}from"../ui.jsx";
import{nfetch,drafts,when,BASE}from"./api.js";
import{makeExtensions,getMarkdown,setMarkdown}from"./editorKit.js";
import{NotesCtx}from"./ctx.js";
import{Pop,MI,Sep,LinkDialog,TagInput,Skeleton}from"./parts.jsx";
import{FilePicker}from"./dialogs.jsx";
import{NoteMenu}from"./menus.jsx";
import InfoPanel from"./InfoPanel.jsx";

const RETRY=[3000,8000,20000,45000];
const isImage=m=>/^image\/(png|jpe?g|gif|webp|avif)$/.test(m||"");

const STATUS={
 saved:["Saved",Check],dirty:["Unsaved changes",null],saving:["Saving…",Loader2],
 error:["Save failed",AlertTriangle],offline:["Offline · kept on this device",CloudOff],conflict:["Needs attention",AlertTriangle]
};

export default function NoteEditor({id}){
 const ctx=useContext(NotesCtx),{toast}=ctx;
 const[note,setNote]=useState(null),[loadErr,setLoadErr]=useState(null),[ready,setReady]=useState(false);
 const[title,setTitle]=useState(""),[mode,setMode]=useState("rich"),[source,setSource]=useState("");
 const[status,setStatus]=useState("saved"),[statusMsg,setStatusMsg]=useState("");
 const[recovery,setRecovery]=useState(null),[conflict,setConflict]=useState(null),[external,setExternal]=useState(null);
 const[infoOpen,setInfoOpen]=useState(false),[menu,setMenu]=useState(null),[nbMenu,setNbMenu]=useState(null),[tableMenu,setTableMenu]=useState(null);
 const[linkDlg,setLinkDlg]=useState(null),[picker,setPicker]=useState(null),[createFor,setCreateFor]=useState(null),[uploading,setUploading]=useState(0);
 const[wiki,setWiki]=useState(null);

 const rev=useRef(0),saved=useRef({title:"",body:""}),dirty=useRef(false),inflight=useRef(false),again=useRef(null);
 const titleRef=useRef(""),sourceRef=useRef(""),modeRef=useRef("rich"),noteRef=useRef(null),readyRef=useRef(false);
 const saveT=useRef(null),maxT=useRef(null),draftT=useRef(null),retryT=useRef(null),retryN=useRef(0),suppress=useRef(false);
 const titleEl=useRef(null),sourceEl=useRef(null),uploadRef=useRef(null),wikiReq=useRef(0);
 noteRef.current=note;modeRef.current=mode;
 const readOnly=!!(note&&note.trashedAt);

 /* ---------- editor ---------- */
 const exts=useMemo(()=>makeExtensions({
  onWikiOpen:t=>openWiki(t),
  onLink:()=>openLinkDialog()
 // eslint-disable-next-line react-hooks/exhaustive-deps
 }),[]);
 const editor=useEditor({
  extensions:exts,content:"",contentType:"markdown",
  editorProps:{
   attributes:{class:"nt-prose",spellcheck:"true","aria-label":"Note text",role:"textbox","aria-multiline":"true"},
   handleDrop:(view,e)=>{const f=e.dataTransfer&&e.dataTransfer.files;if(f&&f.length){e.preventDefault();uploadRef.current([...f]);return true}return false},
   handlePaste:(view,e)=>{const f=[...(e.clipboardData&&e.clipboardData.files||[])];if(f.length){e.preventDefault();uploadRef.current(f);return true}return false}
  },
  onUpdate:()=>{if(!suppress.current)markDirty()}
 });
 const readBody=useCallback(()=>{
  if(modeRef.current==="source")return sourceRef.current;
  if(!editor||editor.isDestroyed)return null;
  return getMarkdown(editor);
 },[editor]);

 /* ---------- saving ---------- */
 const clearTimers=()=>{clearTimeout(saveT.current);clearTimeout(maxT.current);maxT.current=null};
 const save=useCallback(async({snapshot=false,force=false,keepalive=false}={})=>{
  clearTimers();clearTimeout(retryT.current);
  if(!readyRef.current||!noteRef.current||noteRef.current.trashedAt)return;
  if(inflight.current){again.current={snapshot:snapshot||(again.current&&again.current.snapshot),force:force||(again.current&&again.current.force)};return}
  const body=readBody();if(body===null)return;
  const payload={title:titleRef.current,body};
  if(!snapshot&&!force&&payload.title===saved.current.title&&payload.body===saved.current.body){dirty.current=false;setStatus(s=>s==="conflict"?s:"saved");return}
  inflight.current=true;dirty.current=false;setStatus("saving");setStatusMsg("");
  try{
   const j=await nfetch(`/notes/${id}`,{method:"PUT",keepalive,json:{...payload,baseRevision:rev.current,snapshot,force}});
   rev.current=j.note.revision;saved.current=payload;retryN.current=0;
   setNote(n=>({...n,...j.note}));setConflict(null);
   ctx.afterChange(j.note);
   const nowBody=readBody();
   if(nowBody===payload.body&&titleRef.current===payload.title){drafts.clear(id);dirty.current=false;setStatus("saved")}
   else{dirty.current=true;setStatus("dirty")}
   if(snapshot)toast("Saved a version","ok");
  }catch(e){
   dirty.current=true;
   if(e.status===409&&e.data&&e.data.code==="conflict"){setConflict(e.data.current);setStatus("conflict");setStatusMsg(e.message)}
   else if(e.status===409){setStatus("error");setStatusMsg(e.message)}
   else if(e.status===401){setStatus("error");setStatusMsg("Your session expired. Sign in again. Your text is kept on this device.");schedule(RETRY[3])}
   else if(e.status===400||e.status===413){setStatus("error");setStatusMsg(e.message)}
   else{setStatus(e.offline?"offline":"error");setStatusMsg(e.offline?"":e.message);if(retryN.current<RETRY.length)schedule(RETRY[retryN.current++]);else if(!e.offline)toast("Could not save. Your text is kept on this device.","error")}
  }finally{
   inflight.current=false;
   if(again.current){const a=again.current;again.current=null;save(a)}
  }
 // eslint-disable-next-line react-hooks/exhaustive-deps
 },[id,readBody]);
 const saveRef=useRef(save);saveRef.current=save;
 function schedule(ms){clearTimeout(retryT.current);retryT.current=setTimeout(()=>saveRef.current(),ms)}

 const writeDraft=useCallback(()=>{
  const body=readBody();if(body===null||!readyRef.current)return;
  if(body===saved.current.body&&titleRef.current===saved.current.title){drafts.clear(id);return}
  drafts.set(id,{title:titleRef.current,body,baseRevision:rev.current});
 },[id,readBody]);
 function markDirty(){
  if(!readyRef.current||readOnly)return;
  dirty.current=true;
  setStatus(s=>s==="conflict"?s:(navigator.onLine===false?"offline":"dirty"));
  clearTimeout(draftT.current);draftT.current=setTimeout(writeDraft,350);
  clearTimeout(saveT.current);saveT.current=setTimeout(()=>saveRef.current(),1400);
  if(!maxT.current)maxT.current=setTimeout(()=>saveRef.current(),9000);
 }

 /* ---------- load ---------- */
 const applyServerNote=useCallback((n,{keepDraft}={})=>{
  suppress.current=true;
  setMarkdown(editor,n.body,false);setSource(n.body);sourceRef.current=n.body;
  const norm=modeRef.current==="source"?n.body:getMarkdown(editor);
  suppress.current=false;
  rev.current=n.revision;saved.current={title:n.title,body:norm};
  titleRef.current=n.title;setTitle(n.title);setNote(n);dirty.current=false;
  if(!keepDraft)drafts.clear(id);
  return norm;
 },[editor,id]);
 useEffect(()=>{
  if(!editor)return;
  let live=true;readyRef.current=false;setReady(false);
  nfetch(`/notes/${id}`).then(j=>{
   if(!live)return;
   const n=j.note,norm=applyServerNote(n,{keepDraft:true});
   editor.setEditable(!n.trashedAt);
   const d=drafts.get(id);
   if(d&&(d.title!==n.title||d.body!==norm)&&!n.trashedAt)setRecovery({draft:d,kind:d.baseRevision===n.revision?"same":"diverged"});
   else drafts.clear(id);
   readyRef.current=true;setReady(true);
   if(!n.title&&!n.body&&!n.trashedAt&&ctx.consumeFocusTitle(id))setTimeout(()=>titleEl.current&&titleEl.current.focus(),30);
  }).catch(e=>{if(live)setLoadErr(e)});
  return()=>{live=false};
 // eslint-disable-next-line react-hooks/exhaustive-deps
 },[editor,id]);

 /* ---------- flush on leave ---------- */
 useLayoutEffect(()=>()=>{
  clearTimers();clearTimeout(draftT.current);clearTimeout(retryT.current);
  if(!readyRef.current||!dirty.current)return;
  const body=readBody();if(body===null)return;
  const t=titleRef.current;
  drafts.set(id,{title:t,body,baseRevision:rev.current});
  nfetch(`/notes/${id}`,{method:"PUT",keepalive:true,json:{title:t,body,baseRevision:rev.current}})
   .then(j=>{drafts.clear(id);ctx.afterChange(j.note)}).catch(()=>{/* the local draft stays for recovery */});
 // eslint-disable-next-line react-hooks/exhaustive-deps
 },[id]);
 useEffect(()=>{
  const flush=()=>{if(dirty.current&&readyRef.current){writeDraft();saveRef.current({keepalive:true})}};
  const vis=()=>{if(document.visibilityState==="hidden")flush()};
  const online=()=>{if(dirty.current)saveRef.current()};
  const offline=()=>{if(dirty.current)setStatus("offline")};
  const key=e=>{if((e.ctrlKey||e.metaKey)&&!e.shiftKey&&!e.altKey&&e.key.toLowerCase()==="s"){e.preventDefault();saveRef.current({snapshot:true,force:false})}};
  const before=e=>{if(dirty.current){writeDraft();e.preventDefault();e.returnValue=""}};
  window.addEventListener("pagehide",flush);document.addEventListener("visibilitychange",vis);
  window.addEventListener("online",online);window.addEventListener("offline",offline);
  window.addEventListener("keydown",key);window.addEventListener("beforeunload",before);
  return()=>{window.removeEventListener("pagehide",flush);document.removeEventListener("visibilitychange",vis);window.removeEventListener("online",online);window.removeEventListener("offline",offline);window.removeEventListener("keydown",key);window.removeEventListener("beforeunload",before)};
 },[writeDraft]);

 /* ---------- changes made in another window / tab ---------- */
 useEffect(()=>{
  if(!ready||!ctx.tick||dirty.current||inflight.current)return;
  let live=true;
  nfetch(`/notes/${id}`).then(j=>{
   if(!live||dirty.current||inflight.current||j.note.revision<=rev.current)return;
   const focused=(editor&&editor.isFocused)||document.activeElement===titleEl.current||document.activeElement===sourceEl.current;
   if(focused)setExternal(j.note);else{applyServerNote(j.note);editor&&editor.setEditable(!j.note.trashedAt)}
  }).catch(()=>{});
  return()=>{live=false};
 // eslint-disable-next-line react-hooks/exhaustive-deps
 },[ctx.tick]);
 useEffect(()=>{ctx.registerEditor({
  merge:n=>setNote(c=>c&&c.id===n.id?{...c,pinned:n.pinned,favorite:n.favorite,archived:n.archived,notebookId:n.notebookId,tags:n.tags,shared:n.shared,trashedAt:n.trashedAt,attachmentCount:n.attachmentCount,versionCount:n.versionCount}:c),
  replace:n=>{applyServerNote(n);editor&&editor.setEditable(!n.trashedAt);setRecovery(null);setConflict(null);setStatus("saved")},
  setTitle:v=>{titleRef.current=v;setTitle(v);markDirty()},
  flush:()=>saveRef.current()
 // eslint-disable-next-line react-hooks/exhaustive-deps
 });return()=>ctx.registerEditor(null)},[editor,applyServerNote]);

 useEffect(()=>{if(editor&&ready)editor.setEditable(!readOnly)},[editor,ready,readOnly]);

 /* ---------- editing helpers ---------- */
 const onTitle=e=>{const v=e.target.value.replace(/[\r\n]+/g," ");titleRef.current=v;setTitle(v);markDirty()};
 const switchMode=m=>{
  if(m===mode||!editor)return;
  if(m==="source"){const md=getMarkdown(editor);sourceRef.current=md;setSource(md);modeRef.current="source";setMode("source")}
  else{suppress.current=true;setMarkdown(editor,sourceRef.current,false);suppress.current=false;modeRef.current="rich";setMode("rich");setTimeout(()=>editor.commands.focus(),0)}
 };
 const onSource=e=>{sourceRef.current=e.target.value;setSource(e.target.value);markDirty()};
 function openLinkDialog(){
  const ed=editorRef.current;if(!ed)return;
  setLinkDlg({href:ed.getAttributes("link").href||""});
 }
 const editorRef=useRef(null);editorRef.current=editor;
 const applyLink=url=>{
  if(!editor)return;
  const c=editor.chain().focus();
  if(!url)c.extendMarkRange("link").unsetLink().run();
  else if(editor.state.selection.empty&&!editor.isActive("link"))c.insertContent({type:"text",text:url,marks:[{type:"link",attrs:{href:url}}]}).run();
  else c.extendMarkRange("link").setLink({href:url}).run();
 };
 async function openWiki(t){
  try{const j=await nfetch("/notes/resolve?title="+encodeURIComponent(t));ctx.openNote(j.note.id)}
  catch(e){if(e.status===404)setCreateFor(t);else toast(e.message,"error")}
 }

 /* ---------- files: upload / attach / insert ---------- */
 function insertAtCursor(md){
  if(modeRef.current==="source"){
   const el=sourceEl.current,v=sourceRef.current,a=el?el.selectionStart:v.length,b=el?el.selectionEnd:v.length;
   const next=v.slice(0,a)+md+v.slice(b);sourceRef.current=next;setSource(next);markDirty();return;
  }
  return false;
 }
 function insertImage(name,fid){
  if(insertAtCursor(`![${name.replace(/[\[\]]/g,"")}](${BASE.replace("/api","")}/api/files/${fid}/preview)`)!==false)return;
  editor.chain().focus().setImage({src:`${BASE}/files/${fid}/preview`,alt:name}).run();
 }
 function insertFileLink(name,fid){
  const href=`${BASE}/files/${fid}/download`;
  if(insertAtCursor(`[${name.replace(/[\[\]]/g,"")}](${href})`)!==false)return;
  editor.chain().focus().insertContent({type:"text",text:name,marks:[{type:"link",attrs:{href}}]}).insertContent(" ").run();
 }
 const uploadFiles=useCallback(async files=>{
  if(!files.length||readOnly)return;
  setUploading(n=>n+files.length);
  for(const f of files){
   try{
    const fd=new FormData();fd.append("files",f,f.name||"pasted-image.png");
    const j=await nfetch(`/notes/${id}/upload`,{method:"POST",form:fd});
    const up=j.files[0];
    if(isImage(up.mime))insertImage(up.name,up.id);else insertFileLink(up.name,up.id);
   }catch(e){toast(`Could not upload ${f.name||"file"}: ${e.message}`,"error")}
   finally{setUploading(n=>n-1)}
  }
  ctx.afterChange(null);setNote(n=>n?{...n,attachmentCount:(n.attachmentCount||0)+files.length}:n);
 // eslint-disable-next-line react-hooks/exhaustive-deps
 },[id,editor,readOnly]);
 uploadRef.current=uploadFiles;
 const attachExisting=async f=>{
  try{const j=await nfetch(`/notes/${id}/attachments`,{method:"POST",json:{fileId:f.id}});setNote(n=>({...n,attachmentCount:j.attachments.length}));setInfoOpen(true);toast("File attached","ok")}
  catch(e){toast(e.message,"error")}
 };

 /* ---------- [[ note link suggestions ---------- */
 useEffect(()=>{
  if(!editor)return;
  const check=()=>{
   const{$from,empty}=editor.state.selection;
   if(!empty||!editor.isEditable||$from.parent.type.name==="codeBlock"){setWiki(null);return}
   const text=$from.parent.textBetween(Math.max(0,$from.parentOffset-80),$from.parentOffset,null,"\ufffc");
   const m=/\[\[([^\[\]\n]*)$/.exec(text);
   if(!m){setWiki(null);return}
   const c=editor.view.coordsAtPos($from.pos);
   setWiki(w=>({query:m[1],left:c.left,top:c.bottom+6,idx:w&&w.query===m[1]?w.idx:0,items:w?w.items:[]}));
  };
  editor.on("update",check);editor.on("selectionUpdate",check);
  return()=>{editor.off("update",check);editor.off("selectionUpdate",check)};
 },[editor]);
 const wikiQuery=wiki&&wiki.query;
 useEffect(()=>{
  if(wikiQuery===null||wikiQuery===undefined)return;
  const n=++wikiReq.current;
  const t=setTimeout(()=>nfetch("/notes/titles?q="+encodeURIComponent(wikiQuery)).then(j=>{if(n===wikiReq.current)setWiki(w=>w?{...w,items:j.notes.filter(x=>x.id!==id)}:w)}).catch(()=>{}),130);
  return()=>clearTimeout(t);
 },[wikiQuery,id]);
 const pickWiki=useCallback(title=>{
  if(!editor||!wiki)return;
  const to=editor.state.selection.from,from=to-(wiki.query.length+2);
  editor.chain().focus().deleteRange({from,to}).insertContent(`[[${title}]]`).run();setWiki(null);
 },[editor,wiki]);
 useEffect(()=>{
  if(!editor||!wiki)return;
  const el=editor.view.dom,opts=(wiki.query.trim()&&!wiki.items.some(i=>i.title.toLowerCase()===wiki.query.trim().toLowerCase())?[...wiki.items.map(i=>i.title),wiki.query.trim()]:wiki.items.map(i=>i.title));
  const key=e=>{
   if(e.key==="Escape"){setWiki(null);return}
   if(!opts.length)return;
   if(e.key==="ArrowDown"||e.key==="ArrowUp"){e.preventDefault();e.stopPropagation();setWiki(w=>({...w,idx:(w.idx+(e.key==="ArrowDown"?1:-1)+opts.length)%opts.length}))}
   else if(e.key==="Enter"||e.key==="Tab"){e.preventDefault();e.stopPropagation();pickWiki(opts[Math.min(wiki.idx,opts.length-1)])}
  };
  el.addEventListener("keydown",key,true);return()=>el.removeEventListener("keydown",key,true);
 },[editor,wiki,pickWiki]);

 /* ---------- recovery / conflict actions ---------- */
 const restoreDraft=()=>{
  const d=recovery.draft;
  suppress.current=true;setMarkdown(editor,d.body,false);setSource(d.body);sourceRef.current=d.body;suppress.current=false;
  titleRef.current=d.title;setTitle(d.title);setRecovery(null);markDirty();
 };
 const discardDraft=()=>{drafts.clear(id);setRecovery(null)};
 const draftAsCopy=async(d,thenLoad)=>{
  try{
   await nfetch("/notes",{method:"POST",json:{title:((d.title||"Untitled")+" (recovered)").slice(0,200),body:d.body,notebookId:note&&note.notebookId||undefined}});
   toast("Saved your text as a new note","ok");ctx.afterChange(null);return true;
  }catch(e){toast(e.message,"error");return false}
 };
 const keepMine=()=>{setConflict(null);setStatus("dirty");saveRef.current({force:true})};
 const loadTheirs=async(asCopy)=>{
  const mine={title:titleRef.current,body:readBody()};
  if(asCopy&&!(await draftAsCopy(mine)))return;
  applyServerNote(conflict);setConflict(null);setStatus("saved");
 };

 /* ---------- render ---------- */
 const st=useEditorState({editor,selector:s=>{
  const e=s.editor;if(!e)return{};
  return{b:e.isActive("bold"),i:e.isActive("italic"),u:e.isActive("underline"),s:e.isActive("strike"),h:e.isActive("highlight"),c:e.isActive("code"),
   ul:e.isActive("bulletList"),ol:e.isActive("orderedList"),tl:e.isActive("taskList"),q:e.isActive("blockquote"),cb:e.isActive("codeBlock"),lk:e.isActive("link"),
   tbl:e.isActive("table"),head:[1,2,3,4].find(l=>e.isActive("heading",{level:l}))||0,
   undo:e.can().undo(),redo:e.can().redo()};
 }})||{};

 if(loadErr)return <div className="nt-editor-state">
  <AlertTriangle/><h3>{loadErr.status===404?"This note doesn’t exist":"Couldn’t open this note"}</h3>
  <p className="muted">{loadErr.status===404?"It may have been permanently deleted.":loadErr.message}</p>
  <button className="btn" onClick={()=>ctx.closeNote()}>Back to notes</button>
 </div>;
 if(!note||!ready)return <div className="nt-editor-state"><div className="nt-load"><Skeleton rows={4}/></div></div>;

 const[stLabel,StIcon]=STATUS[status]||STATUS.saved;
 const nbName=note.notebookId?(ctx.meta.notebooks.find(b=>b.id===note.notebookId)||{}).name:null;
 const cmd=(fn)=>()=>{if(readOnly||!editor)return;fn(editor.chain().focus()).run()};
 const T=({icon:Ic,label,on,onClick,disabled,hint})=><button type="button" className={"nt-tb"+(on?" on":"")} aria-label={label} aria-pressed={on?"true":"false"} title={hint?`${label} (${hint})`:label} disabled={disabled||readOnly||mode==="source"} onMouseDown={e=>e.preventDefault()} onClick={onClick}><Ic/></button>;
 const wikiOpts=wiki?(wiki.query.trim()&&!wiki.items.some(i=>i.title.toLowerCase()===wiki.query.trim().toLowerCase())?[...wiki.items.map(i=>i.title),wiki.query.trim()]:wiki.items.map(i=>i.title)):[];
 const mod=/Mac|iPhone|iPad/.test(navigator.platform)?"⌘":"Ctrl+";

 return <div className={"nt-editor"+(infoOpen?" with-info":"")}>
  <header className="nt-ehead">
   <button className="btn ghost nt-back" aria-label="Back to notes" onClick={()=>ctx.closeNote()}><ChevronLeft/><span>Notes</span></button>
   <button className="nt-nbchip" onClick={e=>setNbMenu(e.currentTarget)} disabled={readOnly} title="Move to notebook"><NotebookPen/><span className="trunc">{nbName||"Inbox"}</span>{!readOnly&&<ChevronDown/>}</button>
   <span className="grow"/>
   <span className={"nt-status "+status} role="status" aria-live="polite" title={statusMsg}>{StIcon&&<StIcon className={status==="saving"?"spin":""}/>}<span>{stLabel}</span>
    {(status==="error"||status==="offline")&&dirty.current&&<button className="nt-linkbtn" onClick={()=>{retryN.current=0;saveRef.current()}}>Retry</button>}</span>
   <button className={"icon"+(note.pinned?" lit":"")} aria-label={note.pinned?"Unpin":"Pin"} aria-pressed={note.pinned} title={note.pinned?"Unpin":"Pin"} disabled={readOnly} onClick={()=>ctx.act.pin(note)}><Pin/></button>
   <button className={"icon"+(note.favorite?" lit":"")} aria-label={note.favorite?"Remove from favorites":"Favorite"} aria-pressed={note.favorite} title="Favorite" disabled={readOnly} onClick={()=>ctx.act.favorite(note)}><Star/></button>
   <button className={"icon"+(note.shared?" lit":"")} aria-label="Share" title={note.shared?"Shared · manage link":"Share"} onClick={()=>ctx.act.share(note)}><Share2/></button>
   <button className="icon nt-hide-sm" aria-label="Version history" title="Version history" onClick={()=>ctx.act.history(note)}><History/></button>
   <button className={"icon"+(infoOpen?" lit":"")} aria-label="Note info" aria-pressed={infoOpen} title="Info, attachments and links" onClick={()=>setInfoOpen(v=>!v)}><Info/></button>
   <button className="icon nt-hide-sm" aria-label={ctx.focus?"Leave focus mode":"Focus mode"} title={ctx.focus?"Leave focus mode (Esc)":"Focus mode"} onClick={ctx.toggleFocus}>{ctx.focus?<Minimize2/>:<Maximize2/>}</button>
   <button className="icon" aria-label="More actions" aria-haspopup="menu" onClick={e=>setMenu(e.currentTarget)}><MoreHorizontal/></button>
  </header>

  {readOnly&&<div className="nt-banner warn"><Trash2/><span className="grow">This note is in Trash. Restore it to edit.</span>
   <button className="btn sm" onClick={()=>ctx.restoreNote(note.id)}><RotateCcw/>Restore</button>
   <button className="btn sm danger" onClick={()=>ctx.act.purge(note)}>Delete forever</button></div>}
  {recovery&&<div className="nt-banner" role="alert"><AlertTriangle/><span className="grow">{recovery.kind==="same"
   ?`Unsaved changes from ${when(new Date(recovery.draft.savedAt).toISOString(),true)} were found on this device.`
   :"A local draft exists, but this note has changed since it was written. Your saved version was left untouched."}</span>
   {recovery.kind==="same"?<button className="btn sm primary" onClick={restoreDraft}>Restore changes</button>
    :<button className="btn sm" onClick={async()=>{if(await draftAsCopy(recovery.draft)){discardDraft()}}}>Keep draft as new note</button>}
   <button className="btn sm ghost" onClick={discardDraft}>Discard draft</button></div>}
  {conflict&&<div className="nt-banner warn" role="alert"><AlertTriangle/><span className="grow">This note was changed in another window since you opened it. Nothing has been overwritten.</span>
   <button className="btn sm" onClick={()=>loadTheirs(false)}>Use latest</button>
   <button className="btn sm" onClick={()=>loadTheirs(true)}>Save mine as copy</button>
   <button className="btn sm primary" onClick={keepMine}>Keep mine</button></div>}
  {external&&!conflict&&<div className="nt-banner"><Info/><span className="grow">This note was updated in another window.</span>
   <button className="btn sm primary" onClick={()=>{applyServerNote(external);setExternal(null)}}>Load latest</button>
   <button className="btn sm ghost" onClick={()=>setExternal(null)}>Dismiss</button></div>}
  {status==="error"&&statusMsg&&!conflict&&<div className="nt-banner warn" role="alert"><AlertTriangle/><span className="grow">{statusMsg}</span></div>}

  <div className="nt-scroll">
   <div className="nt-page">
    <input ref={titleEl} className="nt-title" value={title} placeholder="Untitled" aria-label="Note title" maxLength={200} readOnly={readOnly}
     onChange={onTitle} onKeyDown={e=>{if(e.key==="Enter"){e.preventDefault();mode==="rich"?editor.commands.focus("start"):sourceEl.current&&sourceEl.current.focus()}}}/>
    <div className="nt-tagrow"><TagInput tags={note.tags||[]} allTags={ctx.meta.tags.map(t=>t.name)} disabled={readOnly} compact
     onChange={async tags=>{try{const j=await nfetch(`/notes/${id}/tags`,{method:"PUT",json:{tags}});setNote(n=>({...n,tags:j.note.tags}));ctx.afterChange(j.note)}catch(e){toast(e.message,"error")}}}/></div>

    {uploading>0&&<div className="nt-uploading"><Loader2 className="spin"/>Uploading {uploading} file{uploading>1?"s":""}…</div>}
    <div className={"nt-body"+(mode==="source"?" hidden":"")}><EditorContent editor={editor}/></div>
    {mode==="source"&&<textarea ref={sourceEl} className="nt-source" value={source} onChange={onSource} readOnly={readOnly} spellCheck={false} aria-label="Markdown source" autoFocus/>}
    <div className="nt-toolbar" role="toolbar" aria-label="Formatting">
     <T icon={Undo2} label="Undo" hint={mod+"Z"} disabled={!st.undo} onClick={cmd(c=>c.undo())}/>
     <T icon={Redo2} label="Redo" hint={mod+"⇧Z"} disabled={!st.redo} onClick={cmd(c=>c.redo())}/>
     <i className="nt-tsep"/>
     <select className="nt-headsel" aria-label="Text style" value={st.head||0} disabled={readOnly||mode==="source"}
      onChange={e=>{const l=Number(e.target.value);editor.chain().focus()[l?"setHeading":"setParagraph"](l?{level:l}:undefined).run()}}>
      <option value={0}>Paragraph</option><option value={1}>Heading 1</option><option value={2}>Heading 2</option><option value={3}>Heading 3</option><option value={4}>Heading 4</option>
     </select>
     <i className="nt-tsep"/>
     <T icon={Bold} label="Bold" hint={mod+"B"} on={st.b} onClick={cmd(c=>c.toggleBold())}/>
     <T icon={Italic} label="Italic" hint={mod+"I"} on={st.i} onClick={cmd(c=>c.toggleItalic())}/>
     <T icon={Underline} label="Underline" hint={mod+"U"} on={st.u} onClick={cmd(c=>c.toggleUnderline())}/>
     <T icon={Strikethrough} label="Strikethrough" on={st.s} onClick={cmd(c=>c.toggleStrike())}/>
     <T icon={Highlighter} label="Highlight" on={st.h} onClick={cmd(c=>c.toggleHighlight())}/>
     <T icon={Code} label="Inline code" on={st.c} onClick={cmd(c=>c.toggleCode())}/>
     <i className="nt-tsep"/>
     <T icon={List} label="Bullet list" on={st.ul} onClick={cmd(c=>c.toggleBulletList())}/>
     <T icon={ListOrdered} label="Numbered list" on={st.ol} onClick={cmd(c=>c.toggleOrderedList())}/>
     <T icon={ListChecks} label="Checklist" on={st.tl} onClick={cmd(c=>c.toggleTaskList())}/>
     <T icon={IndentDecrease} label="Outdent" hint="Shift+Tab" onClick={()=>{if(!readOnly)(editor.can().liftListItem("taskItem")?editor.chain().focus().liftListItem("taskItem"):editor.chain().focus().liftListItem("listItem")).run()}}/>
     <T icon={IndentIncrease} label="Indent" hint="Tab" onClick={()=>{if(!readOnly)(editor.can().sinkListItem("taskItem")?editor.chain().focus().sinkListItem("taskItem"):editor.chain().focus().sinkListItem("listItem")).run()}}/>
     <i className="nt-tsep"/>
     <T icon={TextQuote} label="Quote" on={st.q} onClick={cmd(c=>c.toggleBlockquote())}/>
     <T icon={SquareCode} label="Code block" on={st.cb} onClick={cmd(c=>c.toggleCodeBlock())}/>
     <T icon={Minus} label="Divider" onClick={cmd(c=>c.setHorizontalRule())}/>
     <T icon={TableIcon} label="Table" on={st.tbl} onClick={e=>setTableMenu(e.currentTarget)}/>
     <i className="nt-tsep"/>
     <T icon={Link2} label="Link" hint={mod+"K"} on={st.lk} onClick={openLinkDialog}/>
     <T icon={ImagePlus} label="Insert image" onClick={()=>setPicker("image")}/>
     <T icon={Paperclip} label="Attach file" onClick={()=>setPicker("any")}/>
     <span className="grow"/>
     <button type="button" className={"nt-tb wide"+(mode==="source"?" on":"")} aria-pressed={mode==="source"} title="Edit as Markdown" onClick={()=>switchMode(mode==="source"?"rich":"source")}><FileCode2/><span>Markdown</span></button>
    </div>

   </div>
  </div>

  {infoOpen&&<InfoPanel note={note} onClose={()=>setInfoOpen(false)} onAttach={()=>setPicker("any")} onUpload={uploadRef.current} onOpenNote={ctx.openNote} onInsert={(f)=>isImage(f.mime)?insertImage(f.name,f.id):insertFileLink(f.name,f.id)}
    onCount={n=>setNote(c=>({...c,attachmentCount:n}))} readOnly={readOnly} toast={toast}/>}

  {menu&&<NoteMenu note={note} anchor={menu} align="end" inEditor onClose={()=>setMenu(null)}/>}
  {nbMenu&&<Pop anchor={nbMenu} onClose={()=>setNbMenu(null)}>
   <MI on={!note.notebookId} onClick={()=>{setNbMenu(null);ctx.act.move(note,null)}}>Inbox</MI>
   {ctx.meta.notebooks.length>0&&<Sep/>}
   {ctx.meta.notebooks.map(b=><MI key={b.id} on={note.notebookId===b.id} onClick={()=>{setNbMenu(null);ctx.act.move(note,b.id)}}>{b.name}</MI>)}
   <Sep/><MI onClick={()=>{setNbMenu(null);ctx.act.newNotebook(nb=>ctx.act.move(note,nb.id))}}>New notebook…</MI>
  </Pop>}
  {tableMenu&&<Pop anchor={tableMenu} onClose={()=>setTableMenu(null)}>
   <MI onClick={()=>{setTableMenu(null);editor.chain().focus().insertTable({rows:3,cols:3,withHeaderRow:true}).run()}}>Insert table (3 × 3)</MI>
   {st.tbl&&<><Sep/>
    <MI onClick={()=>{setTableMenu(null);editor.chain().focus().addRowAfter().run()}}>Add row below</MI>
    <MI onClick={()=>{setTableMenu(null);editor.chain().focus().addColumnAfter().run()}}>Add column right</MI>
    <MI onClick={()=>{setTableMenu(null);editor.chain().focus().deleteRow().run()}}>Delete row</MI>
    <MI onClick={()=>{setTableMenu(null);editor.chain().focus().deleteColumn().run()}}>Delete column</MI>
    <MI onClick={()=>{setTableMenu(null);editor.chain().focus().toggleHeaderRow().run()}}>Toggle header row</MI>
    <MI danger onClick={()=>{setTableMenu(null);editor.chain().focus().deleteTable().run()}}>Delete table</MI></>}
  </Pop>}
  {linkDlg&&<LinkDialog initial={linkDlg.href} onApply={applyLink} onClose={()=>{setLinkDlg(null);editor&&editor.commands.focus()}}/>}
  {picker&&<FilePicker mode={picker} onUpload={uploadFiles} onClose={()=>setPicker(null)}
   onPick={f=>picker==="image"?insertImage(f.original_name,f.id):attachExisting(f)}/>}
  {createFor&&<Confirm c={{title:`Create “${createFor}”?`,body:"No note with that title exists yet. Create it now?",label:"Create note",run:()=>{const t=createFor;setCreateFor(null);ctx.createNote({title:t})}}} onClose={()=>setCreateFor(null)}/>}
  {wiki&&wikiOpts.length>0&&createPortal(<div className="nt-pop nt-wikipop" style={{left:Math.min(wiki.left,window.innerWidth-260),top:wiki.top}} role="listbox" aria-label="Link to a note">
   {wikiOpts.map((t,i)=><button key={t+i} role="option" aria-selected={i===Math.min(wiki.idx,wikiOpts.length-1)} className={"nt-mi"+(i===Math.min(wiki.idx,wikiOpts.length-1)?" on":"")} onMouseDown={e=>{e.preventDefault();pickWiki(t)}} onClick={e=>{if(e.detail===0)pickWiki(t)}}>
    <span className="grow trunc">{t}</span>{i>=wiki.items.length&&<kbd>new link</kbd>}</button>)}
  </div>,document.body)}
 </div>;
}
