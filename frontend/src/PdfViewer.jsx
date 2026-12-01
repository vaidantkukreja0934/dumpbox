import{useEffect,useRef,useState}from"react";
import{ChevronLeft,ChevronRight,Download,ZoomIn,ZoomOut,Maximize}from"lucide-react";
import{getDocument,GlobalWorkerOptions}from"pdfjs-dist";
import workerUrl from"pdfjs-dist/build/pdf.worker.min.mjs?url";
import{KIcon}from"./ui.jsx";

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
 const containerRef=useRef(null);
 const wrapRef=useRef(null);
 const renderTaskRef=useRef(null);

 const destroyRender=()=>{
  if(renderTaskRef.current){renderTaskRef.current.cancel();renderTaskRef.current=null}
 };

 useEffect(()=>{
  let task;
  (async()=>{
   try{
    const loadingTask=getDocument({url:src});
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
    const cssWidth=containerRef.current?.clientWidth||0;
    if(cssWidth&&fit)setScale(Math.max(0.2,Math.min(5,cssWidth/base.width)));
    // wait one frame so the new scale state is applied before rendering
    await new Promise(r=>requestAnimationFrame(()=>r()));
    if(cancelled)return;
    const vp=page.getViewport({scale});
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
 },[doc,pageNum,scale]);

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

 return <div className="pdf-viewer">
  <div className="pdf-toolbar">
   <button className="icon" disabled={pageNum<=1} onClick={()=>step(-1)} aria-label="Previous page"><ChevronLeft/></button>
   <span className="pdf-pageno">{pageNum} / {numPages}</span>
   <button className="icon" disabled={pageNum>=numPages} onClick={()=>step(1)} aria-label="Next page"><ChevronRight/></button>
   <span className="sp"/>
   <button className="icon" onClick={()=>zoomBy(s=>s*1.2)} aria-label="Zoom in"><ZoomIn/></button>
   <button className="icon" onClick={()=>zoomBy(s=>s/1.2)} aria-label="Zoom out"><ZoomOut/></button>
   <button className="icon" onClick={()=>setFit(true)} aria-label="Fit width"><Maximize/></button>
   <button className="icon" onClick={onDownload} aria-label="Download"><Download/></button>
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
