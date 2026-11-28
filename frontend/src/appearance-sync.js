import {api} from "./ui.jsx";

/* Server-synced appearance profile and font library.
   The local profile in localStorage stays the paint-time cache; the server is
   authoritative once the session is authenticated. */
export const fetchAppearance=()=>api("/dumpbox/api/appearance");
export const saveAppearance=(profile,version,keepalive=false)=>api("/dumpbox/api/appearance",{method:"PUT",json:{profile,version},keepalive});
export const fetchFonts=()=>api("/dumpbox/api/appearance/fonts");
export const deleteFont=id=>api("/dumpbox/api/appearance/fonts/"+encodeURIComponent(id),{method:"DELETE"});
export const fontUrl=id=>"/dumpbox/api/appearance/fonts/"+encodeURIComponent(id)+"/file";

export async function uploadFont(name,file){
 const r=await fetch("/dumpbox/api/appearance/fonts",{
  method:"POST",credentials:"same-origin",
  headers:{"Content-Type":file.type||"application/octet-stream","X-DumpBox-Font-Name":encodeURIComponent(name)},
  body:file
 });
 let j=null;try{j=await r.json()}catch{}
 if(!r.ok)throw new Error(j?.error||"Couldn’t upload that font");
 return j;
}

/* Downloads the account's fonts into the device font cache so the FontFace can
   be registered before the stack is applied. */
export async function cacheServerFonts(fonts,addFontFile){
 for(const f of fonts||[]){
  try{
   const r=await fetch(fontUrl(f.id),{credentials:"same-origin"});
   if(!r.ok)continue;
   const blob=await r.blob();
   await addFontFile(f.id,f.name,new File([blob],`${f.name}.${f.ext||"woff2"}`,{type:blob.type}));
  }catch{/* one unreadable font must not block the rest */}
 }
}
