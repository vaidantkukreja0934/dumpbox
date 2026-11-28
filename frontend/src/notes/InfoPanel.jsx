import React,{useCallback,useContext,useEffect,useRef,useState}from"react";
import{X,Upload,ExternalLink,Download,FileText,Link2,CornerDownRight,Trash2,Plus}from"lucide-react";
import{nfetch,when,bytes,BASE}from"./api.js";
import{NotesCtx}from"./ctx.js";

const isImg=m=>/^image\/(png|jpe?g|gif|webp|avif)$/.test(m||"");
const Row=({k,children})=><div className="nt-kv"><dt>{k}</dt><dd>{children}</dd></div>;

/* Details, attachments and links for the open note. */
export default function InfoPanel({note,onClose,onAttach,onUpload,onOpenNote,onInsert,onCount,readOnly,toast}){
 const{meta}=useContext(NotesCtx);
 const[att,setAtt]=useState(null),[links,setLinks]=useState(null),file=useRef(null);
 const loadAtt=useCallback(()=>nfetch(`/notes/${note.id}/attachments`).then(j=>{setAtt(j.attachments);onCount(j.attachments.length)}).catch(()=>setAtt([])),[note.id]);// eslint-disable-line react-hooks/exhaustive-deps
 useEffect(()=>{loadAtt()},[loadAtt,note.attachmentCount,note.revision]);
 useEffect(()=>{
  let live=true;const t=setTimeout(()=>nfetch(`/notes/${note.id}/backlinks`).then(j=>live&&setLinks(j)).catch(()=>live&&setLinks({backlinks:[],outgoing:[]})),400);
  return()=>{live=false;clearTimeout(t)};
 },[note.id,note.title,note.revision]);
 const detach=async f=>{try{const j=await nfetch(`/notes/${note.id}/attachments/${f.id}`,{method:"DELETE"});setAtt(j.attachments);onCount(j.attachments.length)}catch(e){toast(e.message,"error")}};
 const nb=meta.notebooks.find(b=>b.id===note.notebookId);
 return <aside className="nt-info" aria-label="Note info">
  <div className="nt-info-head"><strong>Info</strong><button className="icon" aria-label="Close info" onClick={onClose}><X/></button></div>
  <div className="nt-info-body">
   <dl className="nt-details">
    <Row k="Created">{when(note.createdAt,true)}</Row>
    <Row k="Modified">{when(note.updatedAt,true)}</Row>
    <Row k="Words">{note.wordCount.toLocaleString()}</Row>
    <Row k="Characters">{note.charCount.toLocaleString()}</Row>
    <Row k="Reading time">{note.readingMinutes} min</Row>
    <Row k="Notebook">{nb?nb.name:"None"}</Row>
    <Row k="Versions">{note.versionCount}</Row>
    <Row k="Sharing">{note.shared?"Public link active":"Private"}</Row>
   </dl>

   <section className="nt-isec">
    <div className="nt-ihead"><h3>Attachments</h3>
     {!readOnly&&<span className="row gap"><button className="icon xs" title="Attach a dumpbox file" aria-label="Attach a dumpbox file" onClick={onAttach}><Plus/></button>
      <button className="icon xs" title="Upload a file" aria-label="Upload a file" onClick={()=>file.current.click()}><Upload/></button>
      <input ref={file} type="file" hidden multiple onChange={e=>{const f=[...e.target.files];e.target.value="";if(f.length)onUpload(f)}}/></span>}</div>
    {att===null&&<p className="muted nt-small">Loading…</p>}
    {att&&att.length===0&&<p className="muted nt-small">No attachments. Files you attach stay in dumpbox. Notes only point to them.</p>}
    {att&&att.map(f=><div key={f.id} className={"nt-att"+(f.trashed?" gone":"")}>
     <span className="nt-att-thumb">{isImg(f.mime)&&!f.trashed?<img alt="" loading="lazy" src={`${BASE}/files/${f.id}/preview`}/>:<FileText/>}</span>
     <span className="grow"><strong className="trunc">{f.name}</strong><span className="muted nt-small">{f.trashed?"In dumpbox Trash":bytes(f.size)+(f.source==="inline"?" · in text":"")}</span></span>
     {!f.trashed&&<><a className="icon xs" title="Open" aria-label={"Open "+f.name} href={`${BASE}/files/${f.id}/preview`} target="_blank" rel="noopener noreferrer"><ExternalLink/></a>
      <a className="icon xs" title="Download" aria-label={"Download "+f.name} href={`${BASE}/files/${f.id}/download`}><Download/></a>
      {!readOnly&&f.source!=="inline"&&<button className="icon xs" title="Insert into text" aria-label="Insert into text" onClick={()=>onInsert(f)}><CornerDownRight/></button>}
      {!readOnly&&f.source!=="inline"&&<button className="icon xs" title="Remove attachment" aria-label="Remove attachment" onClick={()=>detach(f)}><Trash2/></button>}</>}
    </div>)}
   </section>

   <section className="nt-isec"><div className="nt-ihead"><h3>Links</h3></div>
    {links===null&&<p className="muted nt-small">Loading…</p>}
    {links&&links.outgoing.length===0&&links.backlinks.length===0&&<p className="muted nt-small">Type <code>[[</code> in a note to link to another note. Notes that link here show up below.</p>}
    {links&&links.outgoing.length>0&&<><h4>Links from this note</h4>{links.outgoing.map(o=>o.note
     ?<button key={o.target} className="nt-linkrow" onClick={()=>onOpenNote(o.note.id)}><Link2/><span className="trunc">{o.note.title}</span></button>
     :<span key={o.target} className="nt-linkrow missing" title="No note has this title yet"><Link2/><span className="trunc">{o.target}</span></span>)}</>}
    {links&&links.backlinks.length>0&&<><h4>Linked from</h4>{links.backlinks.map(b=><button key={b.id} className="nt-linkrow" onClick={()=>onOpenNote(b.id)}><CornerDownRight/><span className="trunc">{b.title||"Untitled"}</span></button>)}</>}
   </section>
  </div>
 </aside>;
}
