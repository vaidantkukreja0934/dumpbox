import{useEffect,useRef,useState}from"react";
import{ChevronLeft,ChevronRight,Download,ZoomIn,ZoomOut,Maximize,Minimize,MoveHorizontal}from"lucide-react";
import{getDocument,GlobalWorkerOptions}from"pdfjs-dist";
import workerUrl from"pdfjs-dist/build/pdf.worker.min.mjs?url";
import{KIcon}from"./ui.jsx";

GlobalWorkerOptions.workerSrc=workerUrl;

// Some browsers do not ship `Uint8Array.prototype.toHex` (ES2026), which newer
// PDF.js versions call inside their worker. For those browsers we polyfill it
// on this thread and force PDF.js to run on the main thread (no worker).
const legacyToHex = typeof Uint8Array !== "undefined" && !Uint8Array.prototype.toHex;
if (legacyToHex) {
  Object.defineProperty(Uint8Array.prototype, "toHex", {
    value() {
      let out = "";
      for (let i = 0; i < this.length; i += 1) {
        out += (this[i] >>> 0).toString(16).padStart(2, "0");
      }
      return out;
    },
    configurable: true,
    writable: true,
  });
}

GlobalWorkerOptions.workerSrc=workerUrl;

/**
 * In-app PDF viewer rendered with locally bundled PDF.js (no external service).
 * Streams via the backend preview endpoint (same-origin session cookie auth,
 * byte-range requests), renders one page at a time — large PDFs are never
 * loaded whole into frontend memory.
 */
export default function PdfViewer({src,name,onDownload}){
 const[doc,setDoc]=useState(null);
 const[pageNum,setPageNum]=useState(1);
 const[numPages,setNumPages]=useState(0);
 const[scale,setScale]=useState(1);
 const[error,setError]=useState("");
 const[fit,setFit]=useState(true);
 const[tick,setTick]=useState(0);
 const[fs,setFs]=useState(false);
 const[expanded,setExpanded]=useState(false);
 const[fsError,setFsError]=useState("");
 const rootRef=useRef(null);
 const containerRef=useRef(null);
 const wrapRef=useRef(null);
 const renderTaskRef=useRef(null);

 // Re-fit when the document area changes size (fullscreen, window, rotation).
 useEffect(()=>{
  const el=containerRef.current;
  if(!el||typeof ResizeObserver==="undefined")return;
  let raf=0;
  const ro=new ResizeObserver(()=>{cancelAnimationFrame(raf);raf=requestAnimationFrame(()=>setTick(t=>t+1))});
  ro.observe(el);
  return()=>{cancelAnimationFrame(raf);ro.disconnect()};
 },[doc]);

 // Track real Fullscreen API state and re-render at the new size.
 useEffect(()=>{
  const sync=()=>{const el=rootRef.current;setFs(!!el&&document.fullscreenElement===el);setTick(t=>t+1)};
  document.addEventListener("fullscreenchange",sync);
  document.addEventListener("webkitfullscreenchange",sync);
  return()=>{document.removeEventListener("fullscreenchange",sync);document.removeEventListener("webkitfullscreenchange",sync)};
 },[]);

 // Escape leaves fullscreen (or the CSS fallback) before the viewer itself closes.
 useEffect(()=>{
  const onKey=e=>{
   if(e.key!=="Escape")return;
   if(document.fullscreenElement){e.stopPropagation();document.exitFullscreen().catch(()=>setFsError("Could not exit fullscreen."));return}
   if(expanded){e.preventDefault();e.stopPropagation();setExpanded(false)}
  };
  window.addEventListener("keydown",onKey,true);
  return()=>window.removeEventListener("keydown",onKey,true);
 },[expanded]);

 const destroyRender=()=>{
  if(renderTaskRef.current){renderTaskRef.current.cancel();renderTaskRef.current=null}
 };

 useEffect(()=>{
  let task;
  (async()=>{
   try{
    const loadingTask=getDocument({url:src,...(legacyToHex?{disableWorker:true}:{})});
    task=loadingTask;
    const d=await loadingTask.promise;
    setDoc(d);setNumPages(d.numPages);setPageNum(1);setError("");
   }catch(e){
    setError(String(e?.message||e));
   }
  })();
  return()=>{destroyRender();if(task)task.destroy()};
 },[src]);

 // Render the active page into the canvas (fit-width by default).
 useEffect(()=>{
  if(!doc||!pageNum)return;
  let cancelled=false;
  (async()=>{
   try{
    const page=await doc.getPage(pageNum);
    if(cancelled)return;
    const base=page.getViewport({scale:1});
    const el=containerRef.current;
    const cs=el?getComputedStyle(el):null;
    const cssWidth=el?el.clientWidth-(cs?parseFloat(cs.paddingLeft)+parseFloat(cs.paddingRight):0):0;
    // Compute locally: the state update above is async, so reading `scale` here would render a stale size.
    const nextScale=cssWidth&&fit?Math.max(0.2,Math.min(5,cssWidth/base.width)):scale;
    if(nextScale!==scale)setScale(nextScale);
    await new Promise(r=>requestAnimationFrame(()=>r()));
    if(cancelled)return;
    const vp=page.getViewport({scale:nextScale});
    const canvas=wrapRef.current?.querySelector("canvas");
    if(!canvas)return;
    const dpr=window.devicePixelRatio||1;
    canvas.width=Math.floor(vp.width*dpr);
    canvas.height=Math.floor(vp.height*dpr);
    canvas.style.width=`${vp.width}px`;
    canvas.style.height=`${vp.height}px`;
    destroyRender();
    renderTaskRef.current=page.render({canvasContext:canvas.getContext("2d"),viewport:vp,transform:dpr!==1?[dpr,0,0,dpr,0,0]:null});
    await renderTaskRef.current.promise;
   }catch(e){
    if(!cancelled&&!String(e?.name||"").includes("RenderingCancelled"))setError(String(e?.message||e));
   }
  })();
  return()=>{cancelled=true;destroyRender()};
 },[doc,pageNum,scale,tick]);

 if(error){
  return <div className="vaudio">
   <KIcon k="pdf"/>
   <p className="muted">Could not preview this PDF ({error})</p>
   <button className="btn primary" onClick={onDownload}><Download/>Download</button>
  </div>;
 }

 if(!doc)return <div className="vaudio"><p className="muted">Loading PDF…</p></div>;

 const step=d=>setPageNum(p=>Math.min(numPages,Math.max(1,p+d)));
 const zoomBy=f=>{setFit(false);setScale(s=>Math.max(0.2,Math.min(5,f(s))))};
 const toggleFullscreen=async()=>{
  setFsError("");
  if(expanded){setExpanded(false);return}
  const el=rootRef.current;
  if(!el)return;
  if(document.fullscreenElement){
   try{await document.exitFullscreen()}catch(e){setFsError("Could not exit fullscreen.")}
   return;
  }
  const request=el.requestFullscreen||el.webkitRequestFullscreen;
  if(!request||document.fullscreenEnabled===false){setFsError("Fullscreen is not available — showing expanded view instead.");setExpanded(true);return}
  try{
   await request.call(el);
  }catch(e){
   // Browser refused (permissions, embedded frame, gesture): keep an in-page
   // expanded view so the document still gets the whole window.
   setFsError("Fullscreen was blocked — showing expanded view instead.");
   setExpanded(true);
  }
 };

 return <div className={"pdf-viewer"+(expanded?" pdf-expanded":"")} ref={rootRef}>
  <div className="pdf-toolbar">
   <button className="icon" disabled={pageNum<=1} onClick={()=>step(-1)} aria-label="Previous page" title="Previous page"><ChevronLeft/></button>
   <span className="pdf-pageno">{pageNum} / {numPages}</span>
   <button className="icon" disabled={pageNum>=numPages} onClick={()=>step(1)} aria-label="Next page" title="Next page"><ChevronRight/></button>
   <span className="sp"/>
   {fsError&&<span className="pdf-fsnote" role="status">{fsError}</span>}
   <button className="icon" onClick={()=>zoomBy(s=>s*1.2)} aria-label="Zoom in" title="Zoom in"><ZoomIn/></button>
   <button className="icon" onClick={()=>zoomBy(s=>s/1.2)} aria-label="Zoom out" title="Zoom out"><ZoomOut/></button>
   <button className="icon" onClick={()=>setFit(true)} aria-label="Fit width" title="Fit width"><MoveHorizontal/></button>
   <button className="icon" onClick={toggleFullscreen} aria-label={fs||expanded?"Exit fullscreen":"Fullscreen"} aria-pressed={fs||expanded} title={fs||expanded?"Exit fullscreen":"Fullscreen"}>{fs||expanded?<Minimize/>:<Maximize/>}</button>
   <button className="icon" onClick={onDownload} aria-label="Download" title="Download"><Download/></button>
  </div>
  <div className="pdf-canvas-wrap" ref={containerRef} onWheel={e=>{
   if(!e.ctrlKey)return;
   e.preventDefault();
   setFit(false);setScale(s=>Math.max(0.2,Math.min(5,s*(e.deltaY<0?1.1:0.9))));
  }}>
   <div ref={wrapRef}><canvas/></div>
  </div>
 </div>;
}
