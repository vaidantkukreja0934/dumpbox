/* Device-local custom fonts.
   - "local" fonts are referenced by name and rendered if the device has them installed.
   - "file" fonts are uploaded font files kept in this browser's IndexedDB and registered with the FontFace API.
   Nothing is sent to the server and no external font service is used. */
export const FONT_ACCEPT=".woff2,.woff,.ttf,.otf";
export const MAX_FONT_BYTES=5*1024*1024;
const DB="dumpbox-fonts",ST="files";

const open=()=>new Promise((res,rej)=>{
 if(typeof indexedDB==="undefined"){rej(new Error("This browser can’t store font files"));return}
 const r=indexedDB.open(DB,1);
 r.onupgradeneeded=()=>r.result.createObjectStore(ST);
 r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error||new Error("Couldn’t open font storage"));
});
const run=async(mode,fn)=>{
 const db=await open();
 return new Promise((res,rej)=>{
  const t=db.transaction(ST,mode);let q;
  try{q=fn(t.objectStore(ST))}catch(e){db.close();rej(e);return}
  t.oncomplete=()=>{db.close();res(q&&q.result)};
  t.onerror=()=>{db.close();rej(t.error||new Error("Font storage failed"))};
  t.onabort=()=>{db.close();rej(t.error||new Error("Font storage was blocked (storage may be full)"))};
 });
};
export const putFontFile=(id,rec)=>run("readwrite",s=>s.put(rec,id));
export const getFontFile=id=>run("readonly",s=>s.get(id));
export const delFontFile=id=>run("readwrite",s=>s.delete(id));

const faces=new Map();
async function register(id,name,data){
 if(typeof FontFace==="undefined"||!document.fonts)throw new Error("This browser can’t load font files");
 const face=new FontFace(name,data);
 await face.load();                       /* rejects if the file is not a usable font */
 const old=faces.get(id);if(old)document.fonts.delete(old);
 document.fonts.add(face);faces.set(id,face);
}
export function fontLabelFromFile(filename){
 return String(filename||"").replace(/\.[a-z0-9]+$/i,"").replace(/[_]+/g," ").replace(/[^\p{L}\p{N} ._()\-]/gu,"").replace(/\s+/g," ").trim().slice(0,60);
}
/* Validates, stores and registers an uploaded file. Throws a readable Error on any problem. */
export async function addFontFile(id,name,file){
 if(!file)throw new Error("Choose a font file");
 if(!/\.(woff2?|ttf|otf)$/i.test(file.name))throw new Error("Use a .woff2, .woff, .ttf or .otf file");
 if(file.size>MAX_FONT_BYTES)throw new Error("That file is larger than 5 MB");
 const data=await file.arrayBuffer();
 try{await register(id,name,data.slice(0))}catch{throw new Error("That file isn’t a usable font")}
 try{await putFontFile(id,{name,data,size:file.size,added:Date.now()})}
 catch(e){const f=faces.get(id);if(f){document.fonts.delete(f);faces.delete(id)}throw e}
}
export async function removeFontFile(id){
 const f=faces.get(id);if(f){try{document.fonts.delete(f)}catch{/* ignore */}faces.delete(id)}
 try{await delFontFile(id)}catch{/* nothing stored */}
}
/* Called on start and whenever the list changes: registers every stored file font. */
export async function loadCustomFonts(list){
 for(const f of list||[]){
  if(f.kind!=="file"||faces.has(f.id))continue;
  try{const rec=await getFontFile(f.id);if(rec&&rec.data)await register(f.id,f.name,rec.data.slice(0))}catch{/* missing file: stack falls back */}
 }
}
/* True when the device appears to have the font installed (width differs from the generic fallbacks). */
export function isFontInstalled(name){
 try{
  const c=document.createElement("canvas").getContext("2d"),t="mmmmmmmmmmlliWWW 0123",w=(f)=>{c.font="72px "+f;return c.measureText(t).width};
  return w(`"${name}",monospace`)!==w("monospace")||w(`"${name}",serif`)!==w("serif");
 }catch{return false}
}
