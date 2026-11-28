/* Notes API client + local draft storage. Self-contained so error status/body (409 conflicts) stay available. */
export const BASE="/dumpbox/api";

export class NoteError extends Error{
 constructor(message,status,data){super(message);this.status=status;this.data=data||{}}
 get offline(){return this.status===0}
}

export async function nfetch(path,{method="GET",json,form,keepalive,signal}={}){
 let res;
 try{
  res=await fetch(BASE+path,{method,credentials:"same-origin",keepalive,signal,
   headers:json!==undefined?{"Content-Type":"application/json"}:undefined,
   body:json!==undefined?JSON.stringify(json):form});
 }catch(e){
  if(e&&e.name==="AbortError")throw e;
  throw new NoteError("You appear to be offline",0);
 }
 let data=null;
 try{data=await res.json()}catch{/* empty or non-JSON body */}
 if(!res.ok)throw new NoteError((data&&data.error)||`Request failed (${res.status})`,res.status,data);
 return data;
}

export const qs=o=>{
 const p=new URLSearchParams();
 for(const [k,v] of Object.entries(o))if(v!==undefined&&v!==null&&v!=="")p.set(k,v);
 const s=p.toString();return s?"?"+s:"";
};

/* ---- local drafts: written on every change, removed once the server confirms the save ---- */
const dkey=id=>"dumpbox.notes.draft."+id;
export const drafts={
 get(id){try{return JSON.parse(localStorage.getItem(dkey(id)))}catch{return null}},
 set(id,d){try{localStorage.setItem(dkey(id),JSON.stringify({...d,savedAt:Date.now()}))}catch{/* storage full or blocked */}},
 clear(id){try{localStorage.removeItem(dkey(id))}catch{/* ignore */}},
 ids(){
  const out=[];
  try{for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i);if(k&&k.startsWith("dumpbox.notes.draft."))out.push(Number(k.slice(21)))}}catch{/* ignore */}
  return out;
 }
};

export const ui={
 get(){try{return JSON.parse(localStorage.getItem("dumpbox.notes.ui"))||{}}catch{return {}}},
 set(patch){try{localStorage.setItem("dumpbox.notes.ui",JSON.stringify({...ui.get(),...patch}))}catch{/* ignore */}}
};

export function localDate(d=new Date()){
 const p=n=>String(n).padStart(2,"0");
 return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}`;
}
export function when(iso,long){
 if(!iso)return "";
 const d=new Date(iso),now=new Date();
 if(long)return d.toLocaleString(undefined,{year:"numeric",month:"short",day:"numeric",hour:"numeric",minute:"2-digit"});
 if(d.toDateString()===now.toDateString())return d.toLocaleTimeString(undefined,{hour:"numeric",minute:"2-digit"});
 const y=new Date(now);y.setDate(now.getDate()-1);
 if(d.toDateString()===y.toDateString())return "Yesterday";
 return d.toLocaleDateString(undefined,d.getFullYear()===now.getFullYear()?{month:"short",day:"numeric"}:{year:"numeric",month:"short",day:"numeric"});
}
export const bytes=n=>n<1024?n+" B":n<1048576?(n/1024).toFixed(n<10240?1:0)+" KB":n<1073741824?(n/1048576).toFixed(1)+" MB":(n/1073741824).toFixed(1)+" GB";
