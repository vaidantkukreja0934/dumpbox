import React,{useEffect,useState,useMemo,useRef}from"react";
import{Copy,RotateCcw,Check,Palette,Droplets,Shapes,LayoutDashboard,Type,Sparkles,Plus,Sun,Moon,Monitor,Folder,Upload}from"lucide-react";
import{APPEARANCE_DEFAULTS as D,SKINS,skinOf,SKIN_CONTROLS,PALETTES,FONTS,accentFor,isHex,exportTheme,importTheme,cleanCustomFonts}from"./appearance.js";
import ColorPickerPopover from"./ColorPicker.jsx";
import FontLibrary from"./FontLibrary.jsx";

/* effective colour of a CSS variable as #rrggbb (for colour pickers) */
function varHex(name,fallback){
  try{
    const v=getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    if(isHex(v))return v;
    const c=document.createElement("canvas").getContext("2d");c.fillStyle="#000";c.fillStyle=v||fallback;c.fillRect(0,0,1,1);
    const[d0,d1,d2]=c.getImageData(0,0,1,1).data;return"#"+[d0,d1,d2].map(n=>n.toString(16).padStart(2,"0")).join("");
  }catch{return fallback}
}
const Slider=({label,hint,k,prefs,set,min=0,max=100,step=1,unit="%",fmt})=>{
  const v=prefs[k]??D[k];
  return <label className="ap2-slider"><span className="ap2-sl-head"><strong>{label}</strong><em>{fmt?fmt(v):v+unit}</em></span>
    <input type="range" min={min} max={max} step={step} value={v} aria-label={label} style={{"--pct":((v-min)/(max-min)*100)+"%"}} onChange={e=>set({[k]:Number(e.target.value)})}/>
    {hint&&<span className="ap2-hint">{hint}</span>}</label>;
};
const Choice=({label,k,prefs,set,opts})=>{
  const v=prefs[k]??D[k];
  return <div className="ap2-choice"><strong>{label}</strong><div className="ap2-seg" role="group" aria-label={label}>{opts.map(([val,l])=><button key={String(val)} type="button" className={v===val?"on":""} aria-pressed={v===val} onClick={()=>set({[k]:val})}>{l}</button>)}</div></div>;
};
function ColorRow({label,hint,value,onChange,onReset,overridden}){
  const[txt,setTxt]=useState(null),[open,setOpen]=useState(false);
  const anchor=useRef(null);
  const shown=isHex(value)?value:"#000000";
  const swatches=(PALETTES.map(p=>p.dark.bg).concat(PALETTES.map(p=>p.light.bg)))
    .concat(SKINS.flatMap(S=>[...S.accents.dark,...S.accents.light])).concat(["#ffffff","#000000","#808080","#c0c0c0"]);
  return <div className={"ap2-color"+(overridden?" ov":"")}>
    <div className="ap2-cl"><strong>{label}</strong>{hint&&<small>{hint}</small>}</div>
    <button ref={anchor} type="button" className="ap2-swatch" style={{background:shown}} aria-label={label+" picker"} onClick={()=>setOpen(o=>!o)}/>
    {open&&<ColorPickerPopover value={shown} label={label} swatches={swatches} anchorRef={anchor}
      onCommit={v=>{setTxt(null);onChange(v);setOpen(false)}}
      onCancel={()=>setOpen(false)}/>}
    <input type="text" spellCheck={false} maxLength={7} value={txt??shown.toUpperCase()} aria-label={label+" hex"}
      onChange={e=>{const t=e.target.value.trim(),h=t.startsWith("#")?t:"#"+t;setTxt(t);if(isHex(h)){onChange(h.toLowerCase());setTxt(null)}}} onBlur={()=>setTxt(null)}/>
    <button type="button" className="ap2-reset" disabled={!overridden} onClick={onReset} aria-label={"Reset "+label}><RotateCcw/></button>
  </div>;
}
function SkinCard({s,on,onPick}){
  return <button type="button" role="radio" aria-checked={on} className={"ap2-skin"+(on?" on":"")} onClick={onPick}>
    <span className={"skp skp-"+s.id} aria-hidden="true"><i className="s"><b/><b className="a"/><b/><b/></i><i className="m"><b className="h"/><u><b/><b/><b className="sel"/></u><u className="f"><b/><b/><b/></u></i></span>
    <strong>{s.label}</strong><small>{s.blurb}</small>{on&&<Check className="ap2-tick"/>}
  </button>;
}
const CATS=[["colour","Colours",Palette],["material","Material",Droplets],["shape","Shape",Shapes],["layout","Layout",LayoutDashboard],["text","Text",Type],["motion","Motion",Sparkles]];

export default function AppearancePanel({prefs,setPrefs}){
  const[cat,setCat]=useState("colour"),[code,setCode]=useState(""),[msg,setMsg]=useState(""),[accOpen,setAccOpen]=useState(false);
  const accAnchor=useRef(null);
  const[styleEpoch,setStyleEpoch]=useState(0);
  const skin=SKINS.some(s=>s.id===prefs.skin)?prefs.skin:"glass",S=skinOf(skin),ctl=SKIN_CONTROLS[skin];
  const sys=typeof window!=="undefined"&&window.matchMedia&&window.matchMedia("(prefers-color-scheme: light)").matches;
  const modeSel=prefs.theme==="light"||prefs.theme==="dark"?prefs.theme:prefs.theme==="system"?"system":"dark";
  const mode=modeSel==="system"?(sys?"light":"dark"):modeSel;
  const set=patch=>setPrefs({...prefs,...patch});
  const flash=m=>{setMsg(m);setTimeout(()=>setMsg(""),2200)};
  const colors=(prefs.colors&&prefs.colors[mode])||{};
  const setColor=(key,val)=>setPrefs({...prefs,colors:{...D.colors,...prefs.colors,[mode]:{...colors,[key]:val}}});
  const clearColor=key=>{const n={...colors};delete n[key];setPrefs({...prefs,colors:{...D.colors,...prefs.colors,[mode]:n}})};
  const ac=accentFor(prefs,skin,mode);
  const setAcc=(field,val)=>setPrefs({...prefs,[field]:{...(prefs[field]||{}),[skin]:{...((prefs[field]||{})[skin]||{}),[mode]:val}}});
  const palette=p=>{const c2=p[mode];setPrefs({...prefs,colors:{...D.colors,...prefs.colors,[mode]:{...colors,bg:c2.bg,side:c2.side,panel:c2.panel}}})};
  const paletteOn=p=>["bg","side","panel"].every(k=>colors[k]===p[mode][k]);
  const reset=()=>{const keep={};Object.keys(prefs).forEach(k=>{if(!(k in D)&&k!=="theme")keep[k]=prefs[k]});setPrefs({...keep,...D,customFonts:cleanCustomFonts(prefs.customFonts),theme:"dark"});flash("Appearance reset")};
  const copy=async()=>{const c=exportTheme(prefs);try{await navigator.clipboard.writeText(c);flash("Theme code copied")}catch{setCode(c);flash("Copy the code below")}};
  const apply=()=>{const o=importTheme(code);if(!o)return flash("That code isn’t valid");const mine=cleanCustomFonts(prefs.customFonts),extra=(o.customFonts||[]).filter(f=>!mine.some(m=>m.name.toLowerCase()===f.name.toLowerCase())),merged=cleanCustomFonts([...mine,...extra]);
    const fontOk=typeof o.font!=="string"||o.font in FONTS||merged.some(f=>o.font==="c:"+f.id);
    setPrefs({...prefs,...o,customFonts:merged,font:fontOk?o.font??prefs.font:"default"});setCode("");flash("Theme applied")};
  const cats=CATS.filter(([id])=>id==="material"?(ctl.material.length||ctl.glow||ctl.backdrop):id==="shape"?ctl.shape.length:true);
  const cur=cats.some(c=>c[0]===cat)?cat:"colour";
  useEffect(()=>{let frame;const tick=()=>setStyleEpoch(n=>n+1);if(typeof requestAnimationFrame==="function")frame=requestAnimationFrame(tick);else frame=setTimeout(tick,0);return()=>{if(typeof cancelAnimationFrame==="function")cancelAnimationFrame(frame);else clearTimeout(frame)}},[prefs,mode,skin]);
  const eff=useMemo(()=>({bg:varHex("--bg","#0d1016"),side:varHex("--sb-bg","#141822"),panel:varHex("--s1","#181d29"),text:varHex("--tx","#e8ecf2"),line:varHex("--line","#2a2f3a")}),[prefs,mode,skin,styleEpoch]);

  const colourPane=<>
    <div className="ap2-sub">Quick palettes <small>background · sidebar · panels</small></div>
    <div className="ap2-pals">{PALETTES.map(p=><button key={p.id} type="button" className={"ap2-pal"+(paletteOn(p)?" on":"")} onClick={()=>palette(p)} aria-label={p.name+" palette"} aria-pressed={paletteOn(p)}><span style={{background:p[mode].bg}}><i style={{background:p[mode].side}}/><i style={{background:p[mode].panel}}/></span><em>{p.name}</em></button>)}</div>
    <div className="ap2-sub">Surfaces <small>{mode==="dark"?"Dark":"Light"} mode — overrides apply to this mode only</small></div>
    <ColorRow label="Background" hint="The page behind everything" value={colors.bg||eff.bg} overridden={!!colors.bg} onChange={v=>setColor("bg",v)} onReset={()=>clearColor("bg")}/>
    <ColorRow label="Sidebar & tabs" hint="Navigation surfaces" value={colors.side||eff.side} overridden={!!colors.side} onChange={v=>setColor("side",v)} onReset={()=>clearColor("side")}/>
    <ColorRow label="Panels & cards" hint="Files, folders, menus" value={colors.panel||eff.panel} overridden={!!colors.panel} onChange={v=>setColor("panel",v)} onReset={()=>clearColor("panel")}/>
    <ColorRow label="Text" value={colors.text||eff.text} overridden={!!colors.text} onChange={v=>setColor("text",v)} onReset={()=>clearColor("text")}/>
    <ColorRow label="Borders" value={colors.line||eff.line} overridden={!!colors.line} onChange={v=>setColor("line",v)} onReset={()=>clearColor("line")}/>
    <div className="ap2-sub">Accent</div>
    <ColorRow label="Accent" hint="Buttons, selection, highlights" value={ac} overridden={isHex(prefs.acc?.[skin]?.[mode])} onChange={v=>setAcc("acc",v)} onReset={()=>{const a={...(prefs.acc||{})};if(a[skin]){a[skin]={...a[skin]};delete a[skin][mode]}setPrefs({...prefs,acc:a})}}/>
    {skin==="glass"&&<ColorRow label="Gradient end" hint="Second colour of the glass gradient" value={isHex(prefs.acc2?.[skin]?.[mode])?prefs.acc2[skin][mode]:varHex("--ac2","#a28bff")} overridden={isHex(prefs.acc2?.[skin]?.[mode])} onChange={v=>setAcc("acc2",v)} onReset={()=>{const a={...(prefs.acc2||{})};if(a[skin]){a[skin]={...a[skin]};delete a[skin][mode]}setPrefs({...prefs,acc2:a})}}/>}
  </>;
  const matPane=<>
    {ctl.material.includes("panel")&&<Slider label="Panel transparency" hint="Sidebar and main panels — lower is clearer" k="panel" prefs={prefs} set={set} fmt={v=>(100-v)+"% clear"}/>}
    {ctl.material.includes("card")&&<Slider label="Card transparency" hint="File tiles and folders" k="card" prefs={prefs} set={set} fmt={v=>(100-v)+"% clear"}/>}
    {ctl.material.includes("blur")&&<Slider label="Blur" k="blur" prefs={prefs} set={set} min={0} max={60} unit="px"/>}
    {ctl.material.includes("border")&&<Slider label="Border strength" k="border" prefs={prefs} set={set}/>}
    {ctl.material.includes("shadow")&&<Slider label="Shadow depth" k="shadow" prefs={prefs} set={set}/>}
    {ctl.glow&&<><div className="ap2-sub">Glow <small>off by default</small></div><Slider label="Glow intensity" k="glow" prefs={prefs} set={set}/><Slider label="Glow spread" k="glowSpread" prefs={prefs} set={set}/></>}
    {ctl.backdrop&&<><div className="ap2-sub">Backdrop</div><Choice label="Style" k="backdrop" prefs={prefs} set={set} opts={[["aurora","Aurora"],["mesh","Mesh"],["grid","Grid"],["solid","Solid"]]}/><Slider label="Intensity" k="aurora" prefs={prefs} set={set}/></>}
  </>;
  const shapePane=<>
    {ctl.shape.includes("round")&&<Slider label="Corner roundness" k="round" prefs={prefs} set={set} fmt={v=>v<8?"Sharp":v>85?"Very round":v+"%"}/>}
  </>;
  const layoutPane=<>
    {ctl.layout.includes("float")&&<Choice label="Panels" k="float" prefs={prefs} set={set} opts={[[true,"Floating"],[false,"Docked"]]}/>}
    <Slider label="Sidebar width" k="sbw" prefs={prefs} set={set} min={200} max={320} step={4} unit="px"/>
    <Choice label="Density" k="density" prefs={prefs} set={setPrefs&&(p=>setPrefs({...prefs,...p}))} opts={[["comfortable","Comfortable"],["compact","Compact"]]}/>
    <Choice label="Thumbnail size" k="tile" prefs={prefs} set={p=>setPrefs({...prefs,...p})} opts={[["s","Small"],["m","Medium"],["l","Large"]]}/>
  </>;
  const textPane=<>
    <Choice label="Font" k="font" prefs={prefs} set={set} opts={[["default","Default"],["system","System"],["rounded","Rounded"],["serif","Serif"],["mono","Mono"]]}/>
    <FontLibrary prefs={prefs} setPrefs={setPrefs}/>
    <Choice label="Text size" k="text" prefs={prefs} set={p=>setPrefs({...prefs,...p})} opts={[["s","Small"],["m","Default"],["l","Large"]]}/>
  </>;
  const motionPane=<Choice label="Animations" k="anim" prefs={prefs} set={set} opts={[[true,"On"],[false,"Off"]]}/>;
  const panes={colour:colourPane,material:matPane,shape:shapePane,layout:layoutPane,text:textPane,motion:motionPane};

  return <div className="ap2">
    <div className="ap2-preview" aria-hidden="true"><div className="pv-s"><i className="on"/><i/><i/><i/></div><div className="pv-m"><div className="pv-h"><b>All Files</b><span className="pv-b"><Upload/>Upload</span></div><div className="pv-f"><span><Folder/></span><span><Folder/></span><span className="sel"><Folder/></span></div><div className="pv-c"><i/><i className="sel"/><i/><i/></div></div></div>

    <section className="ap2-sec"><h3>Theme</h3><div className="ap2-skins" role="radiogroup" aria-label="Theme">{SKINS.map(s=><SkinCard key={s.id} s={s} on={s.id===skin} onPick={()=>set({skin:s.id})}/>)}</div></section>

    <section className="ap2-sec"><h3>Mode & accent</h3>
      <div className="ap2-row"><div className="ap2-seg wide" role="group" aria-label="Mode">{[["system","System",Monitor],["dark","Dark",Moon],["light","Light",Sun]].map(([v,l,Ic])=><button key={v} type="button" className={modeSel===v?"on":""} aria-pressed={modeSel===v} onClick={()=>set({theme:v})}><Ic/>{l}</button>)}</div></div>
      <div className="ap2-acc" role="group" aria-label="Accent colour">{S.accents[mode].map(c=><button key={c} type="button" className={c.toLowerCase()===ac.toLowerCase()?"on":""} style={{background:c}} aria-label={"Accent "+c} onClick={()=>setAcc("acc",c)}/>)}
        <label className="ap2-addc" title="Custom accent"><Plus/><button ref={accAnchor} type="button" className="ap2-addc-btn" aria-label="Custom accent colour" onClick={()=>setAccOpen(true)}/></label>
        {accOpen&&<ColorPickerPopover value={ac} label="Accent" swatches={SKINS.flatMap(S=>[...S.accents.dark,...S.accents.light])} anchorRef={accAnchor}
          onCommit={v=>{setAcc("acc",v);setAccOpen(false)}}
          onCancel={()=>setAccOpen(false)}/>}</div>
    </section>

    <section className="ap2-split"><nav className="ap2-cats" aria-label="Appearance categories">{cats.map(([id,l,Ic])=><button key={id} type="button" className={cur===id?"on":""} onClick={()=>setCat(id)}><Ic/><span>{l}</span></button>)}</nav>
      <div className="ap2-pane" role="group" aria-label={cur}><div className="ap2-pt">{(cats.find(c=>c[0]===cur)||[])[1]}</div>{panes[cur]}</div></section>

    <section className="ap2-foot"><div className="ap2-actions"><button type="button" className="btn sm" onClick={copy}><Copy/>Copy theme code</button><button type="button" className="btn sm danger" onClick={reset}><RotateCcw/>Reset appearance</button>{msg&&<span className="ap2-msg" role="status">{msg}</span>}</div>
      <div className="ap2-paste"><input type="text" spellCheck={false} placeholder="Paste a theme code (DBX2:…)" value={code} onChange={e=>setCode(e.target.value)} aria-label="Theme code"/><button type="button" className="btn sm" disabled={!code.trim()} onClick={apply}>Apply</button></div></section>
  </div>;
}
