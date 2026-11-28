import React,{useEffect,useRef,useState}from"react";
import{StickyNote,KeyRound,Link2,ListChecks,Eye,EyeOff,Plus,Loader2}from"lucide-react";
import{localDate}from"./api.js";

/* Quick "dump" capture + small helpers for the note kinds.
   A kind is only a reserved tag on a normal note (secret / link / checklist), so no backend change is needed:
   dumps are created with the existing POST /notes (title, body, tags, notebookId). */

export const KINDS=[["note","Note",StickyNote],["secret","Secret",KeyRound],["link","Link",Link2],["checklist","Checklist",ListChecks]];
export const RESERVED=["secret","link","checklist"];
const URL_ONLY=/^https?:\/\/\S+$/i;

export const kindOf=n=>{
 const t=(n.tags||[]).map(x=>x.toLowerCase());
 return t.includes("secret")?"secret":t.includes("link")?"link":t.includes("checklist")?"checklist":"note";
};
export const urlIn=s=>{const m=/https?:\/\/[^\s<>"')]+/i.exec(s||"");return m?m[0]:null};
export const hostOf=u=>{try{return new URL(u).host.replace(/^www\./,"")}catch{return u}};

/* Secrets are stored as a fenced block so markdown never rewrites the value. */
export function secretBody(value){
 let fence="```";while(value.includes(fence))fence+="`";
 return fence+"\n"+value+"\n"+fence;
}
export function secretValue(body){
 const m=/^\s*(`{3,})[^\n]*\n([\s\S]*?)\n?\1/.exec(body||"");
 return (m?m[2]:String(body||"")).trim();
}

export async function copyText(text){
 try{if(navigator.clipboard&&window.isSecureContext){await navigator.clipboard.writeText(text);return true}}catch{/* fall through */}
 try{ /* plain http on a LAN has no async clipboard, so fall back to a temporary textarea */
  const a=document.createElement("textarea");a.value=text;a.setAttribute("readonly","");
  a.style.cssText="position:fixed;top:0;left:0;opacity:0";document.body.appendChild(a);a.select();
  const ok=document.execCommand("copy");a.remove();return ok;
 }catch{return false}
}

function linkPayload(raw){
 let u=raw.trim();
 if(!/^https?:\/\//i.test(u)){if(/^[^\s/]+\.[^\s/]+/.test(u)&&!/\s/.test(u))u="https://"+u;else throw new Error("Enter a web address")}
 let title=u;
 try{const p=new URL(u);title=p.host.replace(/^www\./,"")+(p.pathname&&p.pathname!=="/"?p.pathname:"")}catch{throw new Error("That web address doesn’t look right")}
 return{title:title.slice(0,80),body:u,tags:["link"]};
}

export function buildDump({kind,text,name,value}){
 const t=text.trim();
 if(kind==="secret"){
  if(!name.trim())throw new Error("Give the secret a name");
  if(!value)throw new Error("Enter the value to keep");
  return{title:name.trim().slice(0,200),body:secretBody(value),tags:["secret"]};
 }
 if(kind==="link"||(kind==="note"&&URL_ONLY.test(t)))return linkPayload(t);
 if(kind==="checklist"){
  const items=t.split(/\n+/).map(s=>s.replace(/^\s*(?:[-*]\s*(?:\[[ xX]\]\s*)?)?/,"").trim()).filter(Boolean);
  if(!items.length)throw new Error("Add at least one item");
  const d=new Date().toLocaleDateString(undefined,{month:"short",day:"numeric"});
  return{title:(name.trim()||"Checklist, "+d).slice(0,200),body:items.map(i=>"- [ ] "+i).join("\n"),tags:["checklist"]};
 }
 const lines=t.split("\n"),first=lines[0].trim();
 if(lines.length===1&&first.length<=80)return{title:first,body:"",tags:[]};
 const cut=first.length>80;
 return{title:(cut?first.slice(0,79).trimEnd()+"…":first),body:cut?t:lines.slice(1).join("\n").trim(),tags:[]};
}

const PLACE={note:"Dump anything: a thought, a link, a list…",link:"Paste a web address",checklist:"One item per line"};

export function DumpBar({save,where,kindHint="note"}){
 const[kind,setKind]=useState(kindHint),[text,setText]=useState(""),[name,setName]=useState(""),[value,setValue]=useState(""),[show,setShow]=useState(false),[busy,setBusy]=useState(false),[err,setErr]=useState("");
 const ta=useRef(null);
 // Filter changes update the default kind without remounting, so typed
 // name/value survive (the old `key={kindHint}` silently discarded them).
 useEffect(()=>{setKind(kindHint||"note")},[kindHint]);
 const ready=kind==="secret"?!!(name.trim()&&value):!!text.trim();
 const grow=el=>{if(!el)return;el.style.height="auto";el.style.height=Math.min(el.scrollHeight,168)+"px"};
 const submit=async e=>{
  e&&e.preventDefault();if(busy||!ready)return;
  let p;try{p=buildDump({kind,text,name,value})}catch(x){setErr(x.message);return}
  setErr("");setBusy(true);
  const ok=await save(p);
  setBusy(false);
  if(ok){setText("");setValue("");setName("");setShow(false);if(kind==="secret"&&kindHint!=="secret")setKind("note");if(ta.current){ta.current.style.height="";ta.current.focus()}}
 };
 const keydown=e=>{
  if(e.key!=="Enter"||e.nativeEvent.isComposing)return;
  if(kind==="checklist"?(e.ctrlKey||e.metaKey):!e.shiftKey){e.preventDefault();submit()}
 };
 const pick=k=>{setKind(k);setErr("");setShow(false)};
 const missing=kind==="secret"?(name.trim()?(value?"":"Enter the value to save this secret"):"Add a name to save this secret"):"";
 const hint=err||missing||(kind==="checklist"?"Ctrl+Enter to save":kind==="secret"?"Hidden on screen. Stored as plain text.":kind==="note"?"Enter to save, Shift+Enter for a new line":"Enter to save");
 return <form className="nt-dump" onSubmit={submit} aria-label="Quick dump">
  <div className="nt-dump-fields">
   {(kind==="secret"||kind==="checklist")&&<input className="nt-dump-name" value={name} maxLength={200} aria-label="Name" onChange={e=>{setName(e.target.value);setErr("")}} onKeyDown={keydown}
    placeholder={kind==="secret"?"Name, like Cloudflare token":"Name, like Packing list"} autoComplete="off"/>}
   {kind==="secret"
    ?<div className="nt-dump-secret"><input type={show?"text":"password"} value={value} aria-label="Secret value" placeholder="Paste the key or password" autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
      onChange={e=>{setValue(e.target.value);setErr("")}} onKeyDown={keydown}/>
      <button type="button" className="icon xs" aria-label={show?"Hide value":"Show value"} aria-pressed={show} onClick={()=>setShow(s=>!s)}>{show?<EyeOff/>:<Eye/>}</button></div>
    :<textarea ref={ta} rows={1} value={text} aria-label="Dump" placeholder={PLACE[kind]} maxLength={20000}
      onChange={e=>{setText(e.target.value);setErr("");grow(e.target)}} onKeyDown={keydown}/>}
  </div>
  <div className="nt-dump-bar">
   <div className="nt-kinds" role="radiogroup" aria-label="What are you dumping?">
    {KINDS.map(([k,l,Ic])=><button type="button" key={k} role="radio" aria-checked={kind===k} className={"nt-kind"+(kind===k?" on":"")} onClick={()=>pick(k)}><Ic/><span>{l}</span></button>)}
   </div>
   <span className="grow"/>
   <span className={"nt-dump-hint"+((err||missing)?" nt-dump-hint--error":"")} role={(err||missing)?"alert":undefined}>{hint}</span>
   <button className="btn primary nt-dump-go" disabled={busy||!ready} title={"Saves to "+where}>{busy?<Loader2 className="spin"/>:<Plus/>}Save</button>
  </div>
 </form>;
}
