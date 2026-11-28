import React,{useCallback,useEffect,useMemo,useRef,useState}from"react";
import{EditorContent,useEditor}from"@tiptap/react";
import{X,Copy,Link2,Lock,Download,History,RotateCcw,Search,Upload,FileText}from"lucide-react";
import{Modal,Confirm}from"../ui.jsx";
import{nfetch,when,bytes,BASE}from"./api.js";
import{makeExtensions,setMarkdown}from"./editorKit.js";
import{Skeleton}from"./parts.jsx";
import{nativeServerPublicUrl}from"../native-server-url.js";

/* Read-only rendering of Markdown with the same schema as the editor. */
export function MarkdownView({markdown}){
 const editor=useEditor({extensions:makeExtensions(),editable:false,content:markdown||"",contentType:"markdown"});
 useEffect(()=>{if(editor)setMarkdown(editor,markdown||"")},[editor,markdown]);
 return <EditorContent editor={editor} className="nt-prose nt-readonly"/>;
}

const EXPIRY=[["3600","1 hour"],["86400","24 hours"],["604800","7 days"],["2592000","30 days"],["never","Never"]];
const shareUrl=t=>nativeServerPublicUrl("n/"+t);

export function ShareDialog({note,toast,onClose,onChanged}){
 const[shares,setShares]=useState(null),[busy,setBusy]=useState(false),[err,setErr]=useState("");
 const[pw,setPw]=useState(""),[exp,setExp]=useState("604800"),[limit,setLimit]=useState(""),[dl,setDl]=useState(true);
 const load=useCallback(()=>nfetch(`/notes/${note.id}/shares`).then(j=>setShares(j.shares)).catch(e=>{setShares([]);setErr(e.message)}),[note.id]);
 useEffect(()=>{load()},[load]);
 const create=async()=>{
  setBusy(true);setErr("");
  try{
   await nfetch(`/notes/${note.id}/share`,{method:"POST",json:{password:pw||undefined,expiresIn:exp==="never"?undefined:Number(exp),maxViews:limit?Number(limit):undefined,allowDownload:dl}});
   setPw("");setLimit("");toast("Share link created","ok");await load();onChanged&&onChanged();
  }catch(e){setErr(e.message)}finally{setBusy(false)}
 };
 const act=async(fn,msg)=>{try{await fn();if(msg)toast(msg,"ok");await load();onChanged&&onChanged()}catch(e){toast(e.message,"error")}};
 const copy=async t=>{try{await navigator.clipboard.writeText(shareUrl(t));toast("Link copied","ok")}catch{toast("Could not copy. Select the link and copy it manually.","error")}};
 const active=(shares||[]).filter(s=>s.state==="active"),past=(shares||[]).filter(s=>s.state!=="active");
 return <Modal onClose={onClose} cls="md">
  <div className="mhead"><h2>Share “{note.title||"Untitled"}”</h2><button className="icon" aria-label="Close" onClick={onClose}><X/></button></div>
  <div className="mbody nt-share">
   <p className="muted nt-lede">Anyone with the link can read this note. It stays private to you until you create a link, and a link stops working when the note is moved to Trash.</p>
   <div className="form">
    <label>Password <span className="dim">(optional)</span><input type="password" autoComplete="new-password" value={pw} onChange={e=>setPw(e.target.value)} placeholder="Leave blank for no password"/></label>
    <div className="nt-two">
     <label>Expires<select className="field" value={exp} onChange={e=>setExp(e.target.value)}>{EXPIRY.map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></label>
     <label>View limit<input type="number" min="1" max="100000" value={limit} onChange={e=>setLimit(e.target.value)} placeholder="Unlimited"/></label>
    </div>
    <label className="nt-check"><input type="checkbox" checked={dl} onChange={e=>setDl(e.target.checked)}/>Allow viewers to download (Markdown, text, HTML, Word)</label>
    {err&&<div className="err">{err}</div>}
    <button className="btn primary" disabled={busy} onClick={create}><Link2/>{busy?"Creating…":"Create link"}</button>
   </div>
   {shares===null&&<Skeleton rows={2}/>}
   {active.length>0&&<section className="nt-sec"><h3>Active links</h3>
    {active.map(s=><div key={s.token} className="nt-share-row">
     <div className="grow">
      <div className="mono trunc">{shareUrl(s.token)}</div>
      <span className="muted nt-meta">{s.passwordRequired?<><Lock/>Password</>:"Open link"} · {s.expiresAt?"Expires "+when(s.expiresAt,true):"No expiry"} · {s.viewCount}{s.maxViews?" / "+s.maxViews:""} view{s.viewCount===1?"":"s"} · {s.allowDownload?"Downloads on":"Downloads off"}</span>
     </div>
     <div className="row gap">
      <button className="icon" title="Copy link" aria-label="Copy link" onClick={()=>copy(s.token)}><Copy/></button>
      <button className="icon" title={s.allowDownload?"Turn downloads off":"Turn downloads on"} aria-label="Toggle downloads" onClick={()=>act(()=>nfetch("/note-shares/"+s.token,{method:"PATCH",json:{allowDownload:!s.allowDownload}}))}><Download style={{opacity:s.allowDownload?1:.4}}/></button>
      <button className="icon" title="Revoke link" aria-label="Revoke link" onClick={()=>act(()=>nfetch("/note-shares/"+s.token,{method:"DELETE"}),"Link revoked")}><X/></button>
     </div>
    </div>)}
   </section>}
   {past.length>0&&<section className="nt-sec"><h3>Ended</h3>{past.map(s=><div key={s.token} className="nt-share-row ended"><span className="mono trunc grow">…{s.token.slice(-8)}</span><span className="muted nt-meta">{s.state}</span></div>)}</section>}
  </div>
 </Modal>;
}

const REASON={auto:"Auto snapshot",manual:"Manual save","pre-restore":"Before restore"};
export function VersionDialog({note,toast,onClose,onRestored}){
 const[list,setList]=useState(null),[sel,setSel]=useState(null),[ver,setVer]=useState(null),[err,setErr]=useState(""),[confirm,setConfirm]=useState(false),[busy,setBusy]=useState(false);
 useEffect(()=>{nfetch(`/notes/${note.id}/versions`).then(j=>{setList(j.versions);if(j.versions[0])setSel(j.versions[0].id)}).catch(e=>{setList([]);setErr(e.message)})},[note.id]);
 useEffect(()=>{
  if(!sel)return;let live=true;setVer(null);
  nfetch(`/notes/${note.id}/versions/${sel}`).then(j=>live&&setVer(j.version)).catch(e=>live&&setErr(e.message));
  return()=>{live=false};
 },[note.id,sel]);
 const restore=async()=>{
  setConfirm(false);setBusy(true);
  try{const j=await nfetch(`/notes/${note.id}/versions/${sel}/restore`,{method:"POST"});toast("Version restored. Your previous text is kept in history.","ok");onRestored(j.note);onClose()}
  catch(e){toast(e.message,"error");setBusy(false)}
 };
 return <Modal onClose={onClose} cls="lg nt-versions">
  <div className="mhead"><h2>Version history</h2><button className="icon" aria-label="Close" onClick={onClose}><X/></button></div>
  <div className="nt-vbody">
   <div className="nt-vlist" role="listbox" aria-label="Versions">
    {list===null&&<Skeleton rows={4}/>}
    {list&&list.length===0&&<div className="nt-vempty"><History/><p>No earlier versions yet.</p><span className="muted">Snapshots are saved while you write, and every time you press Ctrl/Cmd+S.</span></div>}
    {list&&list.map(v=><button key={v.id} role="option" aria-selected={v.id===sel} className={"nt-vitem"+(v.id===sel?" on":"")} onClick={()=>setSel(v.id)}>
     <strong>{when(v.createdAt,true)}</strong><span>{REASON[v.reason]||v.reason} · {v.wordCount} words</span>
    </button>)}
   </div>
   <div className="nt-vview">
    {err&&<div className="err">{err}</div>}
    {sel&&!ver&&!err&&<Skeleton rows={3}/>}
    {ver&&<><div className="nt-vhead"><div className="grow"><strong>{ver.title||"Untitled"}</strong><span className="muted">{when(ver.createdAt,true)} · {REASON[ver.reason]||ver.reason}</span></div>
     <button className="btn primary" disabled={busy} onClick={()=>setConfirm(true)}><RotateCcw/>Restore</button></div>
     <div className="nt-vprose"><MarkdownView markdown={ver.body}/></div></>}
   </div>
  </div>
  {confirm&&<Confirm c={{title:"Restore this version?",body:"The note will go back to this version. What you have now is saved to history first, so nothing is lost.",label:"Restore",run:restore}} onClose={()=>setConfirm(false)}/>}
 </Modal>;
}

/* Pick an existing dumpbox file (nothing is copied; notes only reference files). */
export function FilePicker({mode="any",onPick,onUpload,onClose}){
 const[files,setFiles]=useState(null),[q,setQ]=useState(""),[err,setErr]=useState(""),fileInput=useRef(null);
 useEffect(()=>{nfetch("/files").then(r=>setFiles(Array.isArray(r)?r:[])).catch(e=>{setFiles([]);setErr(e.message)})},[]);
 const shown=useMemo(()=>{
  if(!files)return[];
  const s=q.trim().toLowerCase();
  return files.filter(f=>(mode!=="image"||/^image\/(png|jpe?g|gif|webp|avif)$/.test(f.mime||""))&&(!s||f.original_name.toLowerCase().includes(s))).slice(0,150);
 },[files,q,mode]);
 return <Modal onClose={onClose} cls="md">
  <div className="mhead"><h2>{mode==="image"?"Insert image":"Attach a file"}</h2><button className="icon" aria-label="Close" onClick={onClose}><X/></button></div>
  <div className="mbody nt-picker">
   <div className="row gap">
    <div className="search grow"><Search/><input autoFocus placeholder="Search your files" value={q} onChange={e=>setQ(e.target.value)}/></div>
    {onUpload&&<><button className="btn" onClick={()=>fileInput.current.click()}><Upload/>Upload</button>
     <input ref={fileInput} type="file" hidden multiple accept={mode==="image"?"image/*":undefined} onChange={e=>{const f=[...e.target.files];e.target.value="";if(f.length){onUpload(f);onClose()}}}/></>}
   </div>
   {err&&<div className="err">{err}</div>}
   {files===null&&<Skeleton rows={5}/>}
   {files&&shown.length===0&&!err&&<p className="muted nt-empty-line">{q?"No files match your search.":mode==="image"?"No images in dumpbox yet.":"No files in dumpbox yet."}</p>}
   <div className="nt-pick-list">
    {shown.map(f=><button key={f.id} className="nt-pick" onClick={()=>{onPick(f);onClose()}}>
     <span className="nt-pick-thumb">{/^image\//.test(f.mime||"")?<img loading="lazy" alt="" src={`${BASE}/files/${f.id}/preview`}/>:<FileText/>}</span>
     <span className="grow"><strong className="trunc">{f.original_name}</strong><span className="muted">{bytes(f.size)} · {f.folder==="@dump"?"DUMP":f.folder||"All files"}</span></span>
    </button>)}
   </div>
   {files&&files.length>150&&<p className="muted nt-empty-line">Showing the first 150 matches. Search to narrow down.</p>}
  </div>
 </Modal>;
}
