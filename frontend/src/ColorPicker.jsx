import React,{useEffect,useRef,useState,useCallback}from"react";
import{createPortal}from"react-dom";
import{hsvToHex,hexToHsv,isHex}from"./appearance.js";

const clamp01=v=>Math.max(0,Math.min(1,v));
const DIST=Math.hypot;
const GAP=8;               /* space between trigger and popover */
const EDGE=8;              /* min margin from viewport edges */
const Z=2000;              /* above modal scrim (z 90) and settings panes */

/* ------------------------------------------------------------------ */
/* Custom colour picker popover (pointer + keyboard driven).           */
/* Portal-rendered into <body> so scroll containers (.modal, .spane)   */
/* cannot clip it; positioned by measuring the anchor (trigger) and    */
/* the popover, opening below when space allows, else above, clamped   */
/* to the viewport; repositioned on scroll/resize while open.          */
/* Never commits on press: swatch press/hover previews; only Select     */
/* (or Enter) commits. A >8px movement treats press as scroll/drag.    */
/* Drag updates are event-driven — at most one rAF is pending, and     */
/* pointerup applies the final coordinates synchronously.              */
/* ------------------------------------------------------------------ */
export default function ColorPickerPopover({value,onCommit,onCancel,label="Colour",swatches,anchorRef}){
  const[sel,setSel]=useState(()=>hexToHsv(isHex(value)?value:"#000000"));
  const selRef=useRef(sel);selRef.current=sel;
  const svRef=useRef(null),hueRef=useRef(null),popRef=useRef(null);
  const drag=useRef(null),press=useRef(null);
  const pending=useRef(false);
  const[pos,setPos]=useState(null);
  const[ready,setReady]=useState(false);
  const prevFocus=useRef(null);

  /* re-sync when the prop changes (e.g. reset from parent) */
  useEffect(()=>{if(!drag.current)setSel(hexToHsv(isHex(value)?value:"#000000"))},[value]);

  const applyPointer=(kind,x,y,b)=>{
    /* defensive geometry: DOMRect field access can be unreliable in some
       environments; fall back to design-size constants per axis */
    const X=Number.isFinite(Number(b&&b.x))?Number(b.x):0;
    const Y=Number.isFinite(Number(b&&b.y))?Number(b.y):0;
    const W=Number.isFinite(Number(b&&b.width))&&Number(b.width)>0?Number(b.width):(kind==="sv"?180:18);
    const H=Number.isFinite(Number(b&&b.height))&&Number(b.height)>0?Number(b.height):140;
    if(kind==="sv"){
      const s=clamp01((x-X)/W),v=clamp01(1-(y-Y)/H);
      const ns=Math.round(s*100),nv=Math.round(v*100);
      setSel(prev=>(prev.s===ns&&prev.v===nv?prev:{...prev,s:ns,v:nv}));
    }else{
      const nh=Math.round(clamp01(1-(y-Y)/H)*360);
      setSel(prev=>(prev.h===nh?prev:{...prev,h:nh}));
    }
  };

  /* ---- event-driven rAF: at most one pending frame, no idle loop ---- */
  const tick=()=>{
    pending.current=false;
    const d=drag.current;
    if(!d)return;
    applyPointer(d.kind,d.p.x,d.p.y,d.b);
  };
  const schedule=()=>{
    if(pending.current)return;
    pending.current=true;
    requestAnimationFrame(tick);
  };

  /* normalize DOM rect fields (jsdom/partial rects can give non-finite
     values); fall back to design-size constants instead of NaN geometry */
  const normRect=(r,kind)=>{
    const num=v=>{const n=Number(v);return Number.isFinite(n)?n:0};
    const base=kind==="sv"?{x:0,y:0,width:180,height:140}:{x:0,y:0,width:18,height:140};
    const w=num(r&&r.width)||base.width;
    const h=num(r&&r.height)||base.height;
    const x=num(r&&r.x),y=num(r&&r.y);
    return {x,y,width:w,height:h,right:x+w,bottom:y+h};
  };

  const beginDrag=(kind,e)=>{
    if(drag.current)return;
    if(e.button!==undefined&&e.button!==0&&e.pointerType==="mouse")return;
    const el=kind==="sv"?svRef.current:hueRef.current;
    if(!el)return;
    try{el.setPointerCapture(e.pointerId)}catch{}
    let raw=null;
    try{raw=el.getBoundingClientRect()}catch{}
    const b=normRect(raw,kind);                       /* cached once per drag */
    try{el.dataset.norm=JSON.stringify({rawType:typeof raw,rawW:raw&&raw.width,rawH:raw&&raw.height,b})}catch{}
    const d={kind,pointerId:e.pointerId,el,b,p:{x:e.clientX,y:e.clientY}};
    drag.current=d;
    schedule();
  };
  const onPointerMove=e=>{
    try{const s0=svRef.current;if(s0)s0.dataset.mv=JSON.stringify({x:e.clientX,y:e.clientY,id:e.pointerId})}catch{}
    const d=drag.current;
    if(d&&d.pointerId===e.pointerId){
      d.p={x:e.clientX,y:e.clientY};
      schedule();
      return;
    }
    const p=press.current;
    if(p&&p.id===e.pointerId&&!p.moved&&DIST(e.clientX-p.x0,e.clientY-p.y0)>8)p.moved=true;
  };
  const endDrag=e=>{
    const d=drag.current;
    if(!d||d.pointerId!==e.pointerId)return;
    pending.current=false;                             /* cancel pending frame */
    applyPointer(d.kind,d.p.x,d.p.y,d.b);             /* final flush, synchronous */
    try{d.el.releasePointerCapture(e.pointerId)}catch{}
    drag.current=null;
  };
  const onSwatchDown=(c,e)=>{
    if(e.button!==undefined&&e.button!==0&&e.pointerType==="mouse")return;
    press.current={id:e.pointerId,x0:e.clientX,y0:e.clientY,moved:false,c};
  };
  const onSwatchUp=e=>{
    const p=press.current;
    if(!p||p.id!==e.pointerId)return;
    press.current=null;
    if(!p.moved)setSel(hexToHsv(p.c));   /* preview only — commit happens on Select */
  };
  const onSwatchCancel=e=>{
    if(press.current&&press.current.id===e.pointerId)press.current=null;
  };

  /* ---- positioning ---- */
  const place=useCallback(()=>{
    const a=anchorRef&&anchorRef.current,p=popRef.current;
    if(!a||!p)return;
    const ar=a.getBoundingClientRect();
    const pr=p.getBoundingClientRect();
    const vw=window.innerWidth,vh=window.innerHeight;
    let top=ar.bottom+GAP;
    if(top+pr.height>vh-EDGE&&ar.top-pr.height-GAP>=EDGE)top=ar.top-pr.height-GAP;
    let left=Math.min(ar.left,vw-EDGE-pr.width);
    if(left<EDGE)left=EDGE;
    setPos({top,left});
  },[anchorRef]);

  useEffect(()=>{
    place();
    setReady(true);
    window.addEventListener("scroll",place,true);
    window.addEventListener("resize",place);
    return()=>{
      window.removeEventListener("scroll",place,true);
      window.removeEventListener("resize",place);
    };
  },[place]);

  /* ---- focus management ---- */
  useEffect(()=>{
    prevFocus.current=document.activeElement;
    const root=popRef.current;
    const first=root&&(root.querySelector(".cp-swatch")||root.querySelector("button, [tabindex]:not([tabindex='-1'])"));
    if(first&&document.body.contains(first))first.focus();
    return()=>{
      const a=prevFocus.current;
      if(a&&a.isConnected&&typeof a.focus==="function")a.focus();
    };
  },[]);

  const close=(commit)=>{
    /* restore focus to the previously focused element, or the trigger */
    const a=(prevFocus.current&&prevFocus.current!==document.body&&prevFocus.current!==document&&prevFocus.current.isConnected&&typeof prevFocus.current.focus==="function")
      ?prevFocus.current
      :(anchorRef&&anchorRef.current);
    if(a&&a.isConnected&&typeof a.focus==="function")a.focus();
    if(commit)onCommit&&onCommit(hsvToHex(selRef.current.h,selRef.current.s,selRef.current.v));
    else onCancel&&onCancel();
  };

  /* ---- keyboard ---- */
  const onKey=e=>{
    if(e.key==="Escape"){e.preventDefault();close(false)}
    else if(e.key==="Enter"&&e.target!==document.body){e.preventDefault();close(true)}
  };
  const onSwatchKey=(idx,e)=>{
    const list=swatches||[];
    if(!list.length)return;
    let n=idx;
    if(e.key==="ArrowRight"||e.key==="ArrowDown")n=(idx+1)%list.length;
    else if(e.key==="ArrowLeft"||e.key==="ArrowUp")n=(idx-1+list.length)%list.length;
    else if(e.key==="Home")n=0;
    else if(e.key==="End")n=list.length-1;
    else return;
    e.preventDefault();
    const btns=popRef.current.querySelectorAll(".cp-swatch");
    if(btns[n])btns[n].focus();
  };
  const onSliderKey=(kind,e)=>{
    const step=e.shiftKey?10:5;
    e.preventDefault();
    setSel(prev=>{
      if(kind==="sv"){
        if(e.key==="ArrowRight"||e.key==="ArrowUp")return{...prev,s:Math.min(100,prev.s+step)};
        if(e.key==="ArrowLeft"||e.key==="ArrowDown")return{...prev,s:Math.max(0,prev.s-step)};
        if(e.key==="PageUp")return{...prev,v:Math.min(100,prev.v+10)};
        if(e.key==="PageDown")return{...prev,v:Math.max(0,prev.v-10)};
      }else{
        if(e.key==="ArrowUp")return{...prev,h:(prev.h+step)%360};
        if(e.key==="ArrowDown")return{...prev,h:(prev.h-step+360)%360};
        if(e.key==="PageUp")return{...prev,h:(prev.h+12)%360};
        if(e.key==="PageDown")return{...prev,h:(prev.h-12+360)%360};
      }
      return prev;
    });
  };

  const h=sel.h,s=sel.s,v=sel.v;
  const hex=hsvToHex(h,s,v);
  const list=swatches&&swatches.length?swatches:[];
  const shownStyle=pos?{position:"fixed",top:pos.top,left:pos.left,zIndex:Z,visibility:ready?"visible":"hidden"}:{position:"fixed",top:-9999,left:-9999,zIndex:Z,visibility:"hidden"};

  return createPortal(
    <div className="cp-pop" ref={popRef} style={shownStyle} role="dialog" aria-label={label+" picker"} onKeyDown={onKey}>
      <div className="cp-body">
        <div className="cp-sv" ref={svRef} role="slider" aria-label="Saturation and brightness"
          aria-valuemin={0} aria-valuemax={100} aria-valuenow={s} aria-valuetext={`${s}% saturation, ${v}% brightness`}
          tabIndex={0}
          style={{background:`linear-gradient(to top,#000,transparent),linear-gradient(to right,#fff,hsl(${h},100%,50%))`}}
          onPointerDown={e=>beginDrag("sv",e)} onPointerMove={onPointerMove}
          onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag}
          onKeyDown={e=>onSliderKey("sv",e)}>
          <span className="cp-thumb" style={{left:`${s}%`,top:`${100-v}%`,background:hex}} aria-hidden="true"/>
        </div>
        <div className="cp-hue" ref={hueRef} role="slider" aria-label="Hue"
          aria-valuemin={0} aria-valuemax={360} aria-valuenow={h} aria-valuetext={`${h}°`}
          tabIndex={0}
          style={{background:"linear-gradient(to top,#f00 0%,#ff0 17%,#0f0 33%,#0ff 50%,#00f 67%,#f0f 83%,#f00 100%)"}}
          onPointerDown={e=>beginDrag("hue",e)} onPointerMove={onPointerMove}
          onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag}
          onKeyDown={e=>onSliderKey("hue",e)}>
          <span className="cp-thumb cp-hue-thumb" style={{top:`${100-h/360*100}%`,background:hex}} aria-hidden="true"/>
        </div>
      </div>
      <div className="cp-swatches" role="listbox" aria-label="Preset colours">
        {list.map((c,i)=><button key={c} type="button" role="option" aria-selected={c.toLowerCase()===hex.toLowerCase()}
          className={"cp-swatch"+(c.toLowerCase()===hex.toLowerCase()?" on":"")} style={{background:c}} aria-label={c}
          onPointerDown={e=>onSwatchDown(c,e)} onPointerMove={onPointerMove}
          onPointerUp={onSwatchUp} onPointerCancel={onSwatchCancel}
          onKeyDown={e=>onSwatchKey(i,e)}/>)}
      </div>
      <div className="cp-foot">
        <span className="cp-prev" aria-hidden="true"><i style={{background:hex}}/><code>{hex.toUpperCase()}</code></span>
        <span className="cp-btns">
          <button type="button" className="cp-btn" onClick={()=>close(false)}>Cancel</button>
          <button type="button" className="cp-btn cp-select" onClick={()=>close(true)}>Select</button>
        </span>
      </div>
    </div>,
    document.body
  );
}
