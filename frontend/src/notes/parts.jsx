import React,{useEffect,useLayoutEffect,useRef,useState}from"react";
import{createPortal}from"react-dom";
import{X,Hash,Check}from"lucide-react";
import{Modal}from"../ui.jsx";
import{normalizeNoteLink}from"../url-safety.js";

/* ---------- popover menu (anchored to an element or a {left,top,right,bottom} rect) ---------- */
export function Pop({anchor,onClose,align="start",className="",children}){
 const ref=useRef(null),[pos,setPos]=useState(null);
 useLayoutEffect(()=>{
  const a=anchor&&anchor.getBoundingClientRect?anchor.getBoundingClientRect():anchor,el=ref.current;
  if(!a||!el)return;
  const w=el.offsetWidth,h=el.offsetHeight,vw=window.innerWidth,vh=window.innerHeight;
  let left=align==="end"?a.right-w:a.left,top=a.bottom+6;
  left=Math.min(Math.max(8,left),Math.max(8,vw-w-8));
  if(top+h>vh-8)top=Math.max(8,a.top-h-6);
  setPos({left,top});
 },[anchor,align]);
 useEffect(()=>{
  const down=e=>{if(ref.current&&!ref.current.contains(e.target))onClose()};
  const key=e=>{if(e.key==="Escape"){e.stopPropagation();onClose()}};
  document.addEventListener("pointerdown",down,true);document.addEventListener("keydown",key,true);
  window.addEventListener("resize",onClose);
  return()=>{document.removeEventListener("pointerdown",down,true);document.removeEventListener("keydown",key,true);window.removeEventListener("resize",onClose)};
 },[onClose]);
 return createPortal(
  <div ref={ref} className={"nt-pop "+className} role="menu" style={{left:pos?pos.left:-9999,top:pos?pos.top:0,visibility:pos?"visible":"hidden"}}>{children}</div>,
  document.body);
}
export function MI({icon:Ic,children,onClick,danger,on,disabled,hint}){
 return <button role="menuitem" className={"nt-mi"+(danger?" danger":"")+(on?" on":"")} disabled={disabled} onClick={onClick}>
  {Ic?<Ic/>:<span className="nt-mi-gap"/>}<span className="grow">{children}</span>{hint&&<kbd>{hint}</kbd>}{on&&<Check className="nt-mi-check"/>}
 </button>;
}
export const Sep=()=><div className="nt-sep" role="separator"/>;

/* ---------- single text prompt ---------- */
export function Prompt({title,label,initial="",placeholder,submitLabel="Save",maxLength=200,onSubmit,onClose}){
 const[v,setV]=useState(initial),[busy,setBusy]=useState(false),[err,setErr]=useState("");
 const go=async e=>{
  e&&e.preventDefault();if(busy||!v.trim())return;
  setBusy(true);setErr("");
  try{await onSubmit(v.trim());onClose()}catch(x){setErr(x.message||"Something went wrong");setBusy(false)}
 };
 return <Modal onClose={onClose} cls="sm">
  <form className="form" onSubmit={go}>
   <h2>{title}</h2>
   <label>{label}<input autoFocus value={v} maxLength={maxLength} placeholder={placeholder} onChange={e=>setV(e.target.value)} onFocus={e=>e.target.select()}/></label>
   {err&&<div className="err">{err}</div>}
   <div className="row gap end" style={{width:"100%",justifyContent:"flex-end"}}>
    <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
    <button className="btn primary" disabled={busy||!v.trim()}>{busy?"Saving…":submitLabel}</button>
   </div>
  </form>
 </Modal>;
}

/* ---------- link dialog (Ctrl/Cmd+K) ---------- */
export function LinkDialog({initial,onApply,onClose}){
 const[url,setUrl]=useState(initial||""),[err,setErr]=useState("");
 const apply=e=>{
  e.preventDefault();
  let u=normalizeNoteLink(url);
  if(u===null){onApply(null);onClose();return}
  if(u==="__INVALID__"){setErr("That kind of link is not allowed");return}
  onApply(u);onClose();
 };
 return <Modal onClose={onClose} cls="sm">
  <form className="form" onSubmit={apply}>
   <h2>{initial?"Edit link":"Add link"}</h2>
   <label>Address<input autoFocus value={url} placeholder="https://example.com" onChange={e=>{setUrl(e.target.value);setErr("")}} inputMode="url" autoCapitalize="off" autoCorrect="off"/></label>
   {err&&<div className="err">{err}</div>}
   <div className="row gap" style={{width:"100%",justifyContent:"space-between"}}>
    <span>{initial&&<button type="button" className="btn ghost danger" onClick={()=>{onApply(null);onClose()}}>Remove link</button>}</span>
    <span className="row gap"><button type="button" className="btn ghost" onClick={onClose}>Cancel</button><button className="btn primary">Apply</button></span>
   </div>
  </form>
 </Modal>;
}

/* ---------- tag chips + input with suggestions ---------- */
export function TagInput({tags,allTags=[],onChange,disabled,compact,autoFocus}){
 const[v,setV]=useState(""),[open,setOpen]=useState(false),[hi,setHi]=useState(0),inp=useRef(null);
 const lower=new Set(tags.map(t=>t.toLowerCase()));
 const sugg=allTags.filter(t=>!lower.has(t.toLowerCase())&&(!v||t.toLowerCase().includes(v.toLowerCase().replace(/^#/,"")))).slice(0,6);
 const add=raw=>{
  const t=String(raw).replace(/^#+/,"").replace(/[,\n]/g," ").replace(/\s+/g," ").trim().slice(0,40);
  if(!t)return;
  if(!lower.has(t.toLowerCase()))onChange([...tags,t]);
  setV("");setHi(0);
 };
 const key=e=>{
  if(e.key==="Enter"||e.key===","){e.preventDefault();add(open&&sugg[hi]&&!v.includes(",")?(v?sugg[hi]:v):v)}
  else if(e.key==="Backspace"&&!v&&tags.length)onChange(tags.slice(0,-1));
  else if(e.key==="ArrowDown"&&sugg.length){e.preventDefault();setHi(h=>(h+1)%sugg.length)}
  else if(e.key==="ArrowUp"&&sugg.length){e.preventDefault();setHi(h=>(h-1+sugg.length)%sugg.length)}
  else if(e.key==="Escape"){setOpen(false);e.stopPropagation()}
 };
 return <div className={"nt-taginput"+(compact?" compact":"")} onClick={()=>inp.current&&inp.current.focus()}>
  {tags.map(t=><span key={t} className="nt-chip"><Hash/>{t}{!disabled&&<button type="button" aria-label={"Remove tag "+t} onClick={e=>{e.stopPropagation();onChange(tags.filter(x=>x!==t))}}><X/></button>}</span>)}
  {!disabled&&<span className="nt-tagfield">
   <input ref={inp} autoFocus={autoFocus} value={v} placeholder={tags.length?"":"Add tag…"} maxLength={40} aria-label="Add tag"
    onChange={e=>{setV(e.target.value);setOpen(true);setHi(0)}} onKeyDown={key} onFocus={()=>setOpen(true)} onBlur={()=>{setTimeout(()=>setOpen(false),120);if(v.trim())add(v)}}/>
   {open&&sugg.length>0&&<div className="nt-suggest" role="listbox">{sugg.map((s,i)=><button type="button" key={s} role="option" aria-selected={i===hi} className={i===hi?"on":""} onMouseDown={e=>{e.preventDefault();add(s)}}><Hash/>{s}</button>)}</div>}
  </span>}
 </div>;
}

export const Skeleton=({rows=6})=><div className="nt-skel" aria-hidden="true">{Array.from({length:rows},(_,i)=><div key={i} className="nt-skel-row"><i style={{width:(48+((i*17)%38))+"%"}}/><i style={{width:(70+((i*23)%26))+"%"}}/><i style={{width:"28%"}}/></div>)}</div>;
