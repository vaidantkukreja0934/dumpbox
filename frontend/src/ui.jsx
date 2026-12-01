import React,{useEffect,useRef}from"react";
import{Image as ImageI,Film,Music,FileText,Archive,File as FileI,Play,X,CheckCircle2,AlertCircle,Info}from"lucide-react";

export const ACCENTS={blue:['#5a9bd5','#06121d','Blue'],cyan:['#3cc3d6','#03181b','Cyan'],green:['#45c48a','#03170c','Green'],lime:['#a3d65c','#121a03','Lime'],amber:['#f2b53f','#221600','Amber'],orange:['#f28a4a','#240f02','Orange'],rose:['#f0628b','#2a0712','Rose'],violet:['#9b86f3','#120a33','Violet'],slate:['#d6d8de','#0b0b0c','Slate']};
export const fmt=n=>{if(!n)return"0 B";const u=["B","KB","MB","GB","TB"];let i=0,x=n;while(x>=1024&&i<4){x/=1024;i++}return x.toFixed(x>=10||i===0?0:1)+" "+u[i]};
export const kindOf=f=>{const m=f.mime||"",n=(f.original_name||"").toLowerCase();
 if(m.startsWith("image/")||/\.(jpe?g|png|gif|webp|bmp|svg|tiff?|heic|heif|avif|ico)$/.test(n))return"image";
 if(m.startsWith("video/")||/\.(mp4|mkv|webm|mov|avi|wmv|flv|m4v|ogv|ts|3gp)$/.test(n))return"video";
 if(m.startsWith("audio/")||/\.(mp3|wav|flac|ogg|oga|opus|m4a|aac|wma|aiff?|midi?)$/.test(n))return"audio";
 if(m==="application/pdf")return"pdf";
 if(/\.(zip|rar|7z|tar|gz|bz2|xz)$/.test(n)||/zip|compressed|tar|rar/.test(m))return"archive";
 if(m.includes("document")||m.includes("msword")||m.includes("officedocument")||m.startsWith("text/")||/\.(docx?|txt|md|odt|rtf|xlsx?|pptx?|csv)$/.test(n))return"doc";return"file"};
export const KIND_LABEL={image:"Image",video:"Video",audio:"Audio",pdf:"PDF document",doc:"Document",archive:"Archive",file:"File"};
const ICONS={image:ImageI,video:Film,audio:Music,pdf:FileText,doc:FileText,archive:Archive,file:FileI};
export const KIcon=({k,...p})=>{const I=ICONS[k]||FileI;return <I {...p}/>};
export const ext=n=>((n||"").match(/\.([^.]+)$/)?.[1]||"").slice(0,4).toUpperCase();
export const dt=(s,long)=>{if(!s)return"";const d=new Date(s);return long?d.toLocaleString([],{day:"numeric",month:"short",year:"numeric",hour:"2-digit",minute:"2-digit"}):d.toLocaleDateString([],{day:"numeric",month:"short",year:"numeric"})};

// Does `folder` live at or under the current folder `cur` (recursive category
// tabs)? Empty cur = root, which contains every folder.
export const folderInSubtree=(folder,cur)=>{
 const f=folder||"",c=cur||"";
 return !c?true:f===c||f.startsWith(c+"/");
};

export async function api(url,o={}){
 const opt={credentials:"same-origin",...o};
 if(o.json){opt.method=o.method||"POST";opt.headers={"Content-Type":"application/json"};opt.body=JSON.stringify(o.json);delete opt.json}
 const r=await fetch(url,opt);
 const raw=await r.text();let j=null;
 if(raw){try{j=JSON.parse(raw)}catch{
  /* A 200 that is not JSON (usually index.html served for an API path the running server does not have)
     used to resolve as null and crash callers with "Cannot read properties of null". Fail loudly instead. */
  if(r.ok){const e=new Error("The server sent an unexpected response. dumpbox may need to be rebuilt and restarted.");e.status=502;e.unexpected=true;throw e}
 }}
 if(!r.ok){const e=new Error(typeof j?.error==="string"?j.error:j?.error?.message||"Request failed");e.status=r.status;e.body=j;throw e}
 return j;
}

export function Thumb({f,thumbs=true}){
 const k=kindOf(f),src="/dumpbox/api/files/"+f.id+"/preview",live=thumbs;
 if(live&&k==="image")return <img className="th-img" src={src} loading="lazy" decoding="async" alt="" draggable={false}/>;
 if(live&&k==="video")return <div className="th-vid"><video src={src+"#t=0.5"} preload="metadata" muted playsInline/><span className="play"><Play/></span></div>;
 if(k==="pdf"||k==="doc")return <div className="th-doc"><i/><i/><i/><i className="s"/><b>{k==="pdf"?"PDF":ext(f.original_name)||"DOC"}</b></div>;
 return <div className="th-ico"><KIcon k={k}/><b>{ext(f.original_name)}</b></div>;
}

export function Avatar({src,name="?",size=28}){
 return <span className="avatar" style={{width:size,height:size,fontSize:size*.42}}>{src?<img src={src} alt=""/>:(name[0]||"?").toUpperCase()}</span>;
}

export function Modal({children,onClose,cls=""}){
 const ref=useRef(null);
 const onCloseRef=useRef(onClose);onCloseRef.current=onClose;
 useEffect(()=>{
  const panel=ref.current;
  const heading=panel.querySelector("h1,h2");
  if(heading){heading.id||="dlg-"+Math.random().toString(36).slice(2);panel.setAttribute("aria-labelledby",heading.id)}
  const prev=document.activeElement;
  const focusable=()=>[...panel.querySelectorAll('button,[href],input,select,textarea,[tabindex]:not([tabindex="-1"])')].filter(el=>!el.disabled&&el.offsetParent!==null);
  const first=panel.querySelector("[data-autofocus]")||focusable()[0];
  if(first)first.focus();else panel.focus();
  /* dialogs can stack (for example a Server Admin confirmation opened above Settings); only the topmost one reacts to the keyboard */
  const isTop=()=>{const all=document.querySelectorAll('[role="dialog"][aria-modal="true"]');return all[all.length-1]===panel};
  const h=e=>{
   if(!isTop())return;
   if(e.key==="Escape"){e.stopPropagation();onCloseRef.current()}
   else if(e.key==="Tab"){
    const f=focusable();
    if(!f.length)return;
    const i=f.indexOf(document.activeElement);
    if(e.shiftKey&&(i<=0||i<0)){e.preventDefault();f[f.length-1].focus()}
    else if(!e.shiftKey&&(i===f.length-1||i<0)){e.preventDefault();f[0].focus()}
   }
  };
  window.addEventListener("keydown",h,true);
  return()=>{window.removeEventListener("keydown",h,true);if(prev&&prev.focus)prev.focus()};
 },[]);
 return <div className="scrim" onMouseDown={e=>e.target===e.currentTarget&&onCloseRef.current()}><div ref={ref} className={"modal "+cls} role="dialog" aria-modal="true" tabIndex={-1}>{children}</div></div>;
}

export function Confirm({c,onClose}){
 const done=useRef(false);
 return <Modal onClose={onClose} cls="sm"><h2>{c.title}</h2><p className="muted">{c.body}</p>
  <div className="row end"><button type="button" className="btn" data-autofocus onClick={onClose}>Cancel</button><button type="button" className={"btn "+(c.danger?"danger":"primary")} onClick={()=>{if(done.current)return;done.current=true;c.run();onClose()}}>{c.label}</button></div></Modal>;
}

export function Toasts({items,dismiss}){
 return <div className="toasts" role="status" aria-live="polite" aria-label="Notifications">{items.map(t=><div key={t.id} className={"toast "+t.type} {...(t.type==="error"?{role:"alert"}:{})}>
  {t.type==="error"?<AlertCircle/>:t.type==="ok"?<CheckCircle2/>:<Info/>}<span>{t.text}</span><button onClick={()=>dismiss(t.id)}><X/></button></div>)}</div>;
}
