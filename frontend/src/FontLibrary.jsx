import React,{useRef,useState}from"react";
import{Check,Plus,Trash2,Upload,Type}from"lucide-react";
import{cleanCustomFonts,FONT_NAME,MAX_CUSTOM_FONTS}from"./appearance.js";
import{addFontFile,removeFontFile,fontLabelFromFile,isFontInstalled,FONT_ACCEPT}from"./fonts.js";
import{uploadFont,deleteFont}from"./appearance-sync.js";

const newId=()=>Math.random().toString(36).slice(2,10).padEnd(6,"x");
const SAMPLE="The quick brown fox jumps over the lazy dog 0123456789";

/* "My fonts": add a font that is installed on this device by name, or upload a font file.
   Everything stays on this device; the selected font is saved as prefs.font = "c:<id>". */
export default function FontLibrary({prefs,setPrefs}){
 const list=cleanCustomFonts(prefs.customFonts),sel=String(prefs.font||"");
 const[mode,setMode]=useState("installed"),[name,setName]=useState(""),[file,setFile]=useState(null),[busy,setBusy]=useState(false),[err,setErr]=useState(""),[note,setNote]=useState("");
 const fileEl=useRef(null);
 const prefsRef=useRef(prefs);prefsRef.current=prefs;
 const full=list.length>=MAX_CUSTOM_FONTS;
 const nameOk=FONT_NAME.test(name.trim());
 const ready=!busy&&!full&&nameOk&&(mode==="installed"||!!file);
 /* uploads await network + IndexedDB, so commit against the latest prefs */
 const commit=(entry)=>{const cur=prefsRef.current;setPrefs({...cur,customFonts:[...cleanCustomFonts(cur.customFonts),entry],font:"c:"+entry.id})};
 const add=async e=>{
  e&&e.preventDefault();if(!ready)return;
  const n=name.trim(),id=newId();setErr("");setNote("");setBusy(true);
  try{
   if(list.some(f=>f.name.toLowerCase()===n.toLowerCase()&&f.kind===(mode==="file"?"file":"local")))throw new Error("You already added “"+n+"”");
   if(mode==="file"){
    const meta=await uploadFont(n,file);
    await addFontFile(meta.id,n,file);
    commit({id:meta.id,name:n,kind:"file"});
   }else{
    if(!isFontInstalled(n))setNote("“"+n+"” wasn’t found on this device yet. It will be used as soon as it is installed; until then the default font shows.");
    commit({id,name:n,kind:"local"});
   }
   setName("");setFile(null);if(fileEl.current)fileEl.current.value="";
  }catch(x){setErr(x.message||"Couldn’t add that font")}
  setBusy(false);
 };
 const remove=async f=>{
  if(f.kind==="file"){
   try{await deleteFont(f.id)}catch{/* server copy may already be gone */}
   await removeFontFile(f.id);
  }
  const cur=prefsRef.current;
  setPrefs({...cur,customFonts:cleanCustomFonts(cur.customFonts).filter(x=>x.id!==f.id),font:sel==="c:"+f.id?"default":cur.font});
 };
 const pickFile=e=>{
  const f=e.target.files&&e.target.files[0];setErr("");setNote("");setFile(f||null);
  if(f&&!name.trim())setName(fontLabelFromFile(f.name));
 };
 return <div className="fl" role="group" aria-label="My fonts">
  <div className="ap2-sub">My fonts <small>{list.length}/{MAX_CUSTOM_FONTS} · uploads sync to all your devices</small></div>
  {list.length===0&&<p className="fl-empty">No fonts added yet. Add one below, or pick a preset above.</p>}
  {list.length>0&&<ul className="fl-list">{list.map(f=>{const on=sel==="c:"+f.id;
   return <li key={f.id} className={"fl-item"+(on?" on":"")}>
    <button type="button" className="fl-pick" aria-pressed={on} onClick={()=>setPrefs({...prefs,font:"c:"+f.id})}>
     <span className="fl-name" style={{fontFamily:`"${f.name}",system-ui,sans-serif`}}>{f.name}</span>
     <span className="fl-meta">{f.kind==="file"?"Uploaded · all devices":"Installed · this device"}</span>
     <span className="fl-sample" style={{fontFamily:`"${f.name}",system-ui,sans-serif`}} aria-hidden="true">{SAMPLE}</span>
     {on&&<Check className="fl-tick" aria-hidden="true"/>}
    </button>
    <button type="button" className="icon xs fl-del" aria-label={"Remove font "+f.name} title="Remove" onClick={()=>remove(f)}><Trash2/></button>
   </li>})}</ul>}
  <form className="fl-add" onSubmit={add}>
   <div className="ap2-seg" role="group" aria-label="How to add a font">
    <button type="button" className={mode==="installed"?"on":""} aria-pressed={mode==="installed"} onClick={()=>{setMode("installed");setErr("");setNote("")}}><Type/>Installed font</button>
    <button type="button" className={mode==="file"?"on":""} aria-pressed={mode==="file"} onClick={()=>{setMode("file");setErr("");setNote("")}}><Upload/>Upload file</button>
   </div>
   {mode==="file"&&<label className="fl-file"><input ref={fileEl} type="file" accept={FONT_ACCEPT} onChange={pickFile} aria-label="Font file"/><span className="fl-hint">.woff2, .woff, .ttf or .otf, up to 5 MB. Uploaded to your dumpbox account and available on every device.</span></label>}
   <div className="fl-row">
    <input type="text" value={name} maxLength={60} spellCheck={false} autoComplete="off" aria-label="Font name" aria-invalid={!!name&&!nameOk}
     placeholder={mode==="file"?"Name for this font":"Exact font name, like Avenir Next"} onChange={e=>{setName(e.target.value);setErr("");setNote("")}}/>
    <button className="btn sm primary" disabled={!ready}><Plus/>Add font</button>
   </div>
   {mode==="installed"&&<p className="fl-hint">Type the name of a font that is installed on this device. Other devices need the same font installed, or they show the default.</p>}
   {name&&!nameOk&&<p className="fl-msg bad" role="alert">Use letters, numbers, spaces and . _ - ( ) only.</p>}
   {full&&<p className="fl-msg bad" role="alert">You can keep up to {MAX_CUSTOM_FONTS} fonts. Remove one to add another.</p>}
   {err&&<p className="fl-msg bad" role="alert">{err}</p>}
   {note&&<p className="fl-msg" role="status">{note}</p>}
  </form>
 </div>;
}
