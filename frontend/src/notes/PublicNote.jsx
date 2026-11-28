import React,{useCallback,useEffect,useState}from"react";
import{X,Lock,StickyNote,Download}from"lucide-react";
import{nfetch,when}from"./api.js";
import"./notes.css";

/* Public page for /n/:token. The HTML is rendered and sanitised on the server. */
export default function PublicNote({token,Mark}){
 const[data,setData]=useState(null),[pw,setPw]=useState(""),[err,setErr]=useState(""),[busy,setBusy]=useState(false),[opened,setOpened]=useState(null);
 const load=useCallback(async()=>{
  try{setErr("");const j=await nfetch("/public/note/"+encodeURIComponent(token));setData(j);if(!j.passwordRequired)open()}
  catch(e){setErr(e.message||"This note share is unavailable.")}
 // eslint-disable-next-line react-hooks/exhaustive-deps
 },[token]);
 useEffect(()=>{load()},[load]);
 async function open(){
  setBusy(true);setErr("");
  try{setOpened(await nfetch("/public/note/"+encodeURIComponent(token)+"/open",{method:"POST",json:{password:pw}}))}
  catch(e){setErr(e.message||"Could not open note")}finally{setBusy(false)}
 }
 const Logo=<div className="public-logo"><Mark/><span>dumpbox</span></div>;
 if(err&&!data&&!opened)return <div className="public-page"><div className="public-card note-public">{Logo}<div className="public-error"><X/><h1>Note unavailable</h1><p>{err}</p></div></div></div>;
 if(opened)return <div className="public-page"><article className="public-card note-public">{Logo}
  <div className="note-public-kicker">SHARED NOTE</div>
  <h1>{opened.note.title||"Untitled note"}</h1>
  <p className="muted nt-small">Updated {when(opened.note.updatedAt,true)}</p>
  <div className="nt-prose nt-public-body" dangerouslySetInnerHTML={{__html:opened.note.html}}/>
  {opened.exports&&<div className="nt-public-dl"><Download/>{[["md","Markdown"],["txt","Text"],["html","HTML"],["docx","Word"]].map(([f,l])=><a key={f} className="btn sm" href={opened.exports[f]}>{l}</a>)}</div>}
 </article></div>;
 return <div className="public-page"><article className="public-card note-public">{Logo}
  {data?<><div className="public-icon"><StickyNote/></div><h1>Protected note</h1><p className="muted">Enter the password to open this shared note.</p>
   <div className="public-password"><Lock/><input type="password" autoFocus value={pw} onChange={e=>setPw(e.target.value)} onKeyDown={e=>e.key==="Enter"&&pw&&open()} placeholder="Password"/></div>
   {err&&<div className="err">{err}</div>}
   <button className="btn primary public-download" disabled={busy||!pw} onClick={open}>{busy?"Opening…":"Open note"}</button></>:<p className="muted">Loading…</p>}
 </article></div>;
}
