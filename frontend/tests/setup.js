/* Test harness: real backend on :3071, cookie-aware fetch, and jsdom polyfills ProseMirror/Notes need. */
const realFetch=globalThis.fetch;let cookie="";
globalThis.__realFetch=realFetch;
globalThis.__net={failWrites:false,log:[]};
globalThis.fetch=async(url,opts={})=>{
 if(typeof url==="string"&&url.startsWith("/"))url="http://127.0.0.1:3072"+url.replace("/dumpbox/api","/api");
 const method=(opts.method||"GET").toUpperCase();
 globalThis.__net.log.push(method+" "+String(url).replace("http://127.0.0.1:3072",""));
 if(globalThis.__net.failWrites&&method!=="GET")throw new TypeError("network down");
 const headers={...(opts.headers||{})};if(cookie)headers.cookie=cookie;
 if(!["GET","HEAD","OPTIONS"].includes(method)&&!headers.Origin&&!headers.origin)headers.Origin="http://127.0.0.1:3072";
 const r=await realFetch(url,{...opts,headers});
 const sc=r.headers.getSetCookie&&r.headers.getSetCookie();if(sc&&sc.length)cookie=sc.map(c=>c.split(";")[0]).join("; ");
 return r;
};
class RO{constructor(cb){this.cb=cb}observe(el){this.cb([{target:el,contentRect:{width:globalThis.__width||1300,height:800}}])}disconnect(){}unobserve(){}}
globalThis.ResizeObserver=RO;
globalThis.IntersectionObserver=class{observe(){}disconnect(){}unobserve(){}};
globalThis.EventSource=class{constructor(){}addEventListener(){}close(){}};
if(!Element.prototype.scrollIntoView)Element.prototype.scrollIntoView=()=>{};
const rect={top:0,left:0,right:0,bottom:0,width:0,height:0,x:0,y:0};
if(!Range.prototype.getBoundingClientRect)Range.prototype.getBoundingClientRect=()=>rect;
if(!Range.prototype.getClientRects)Range.prototype.getClientRects=()=>({length:0,item:()=>null,[Symbol.iterator]:function*(){}});
if(!document.elementFromPoint)document.elementFromPoint=()=>null;
window.matchMedia=window.matchMedia||(()=>({matches:false,addEventListener(){},removeEventListener(){},addListener(){},removeListener(){}}));
