/* ==========================================================================
   DUMPBOX appearance engine (v2)
   One design system, three skins. Each skin is a complete design language
   (materials, shapes, folders, controls); every skin supports Dark + Light and
   its own accent colour. User choices become CSS custom properties on <html>
   plus data-skin / data-theme attributes; the skins themselves live in
   src/skins/*.css and are scoped with html[data-skin="…"].
   Everything is validated/clamped so a pasted theme code can never inject CSS.
   ========================================================================== */

export const SKINS=[
  {id:"glass",   label:"Liquid Glass",  blurb:"Frosted glass over a soft colour wash",         accents:{dark:["#86a4ff","#ff7aa8","#37d6c4","#ffb457","#b48cff"],light:["#4f6bff","#e0457b","#0f9d8a","#e08a1e","#8a5cf0"]}},
  {id:"obsidian",label:"Obsidian",      blurb:"Classic and precise — flat surfaces, hairlines",accents:{dark:["#4c8dff","#3fcf8e","#ffb454","#ff6b9d","#b48cff"],light:["#2563eb","#0f9d58","#d97706","#d63384","#7c3aed"]}},
  {id:"tonal",   label:"Temporal",     blurb:"Surfaces generated from your accent",           accents:{dark:["#a8c7fa","#e8b4f5","#7fd8a6","#ffb870","#f2b8b5"],light:["#2d6cdf","#8c4fd8","#1b8a5a","#d7620f","#b3261e"]}},
];
export const skinOf=id=>SKINS.find(s=>s.id===id)||SKINS[0];

const LEGACY_PALETTES={
  aurora:["#6d8cff","#a855f7","#080a12","#eceff8"],ocean:["#22d3ee","#3b82f6","#06111a","#e8f3fa"],
  sunset:["#fb7185","#f59e0b","#140a0d","#fbefec"],forest:["#34d399","#84cc16","#07120d","#e9f5ee"],
  neon:["#22d3ee","#e879f9","#090614","#f1ecfb"],lava:["#f97316","#ef4444","#150b08","#fbeee6"],
  grape:["#a78bfa","#ec4899","#0e0a18","#f3edfb"],mint:["#2dd4bf","#38bdf8","#061413","#e6f6f3"],
  gold:["#fbbf24","#f97316","#120e06","#fbf3e1"],rose:["#f472b6","#fb923c","#150a11","#fcebf2"],
  cyber:["#a3e635","#22d3ee","#070d0a","#eef7e3"],mono:["#e5e7eb","#9ca3af","#0b0b0d","#eeeeef"],
};
const LEGACY_ACCENTS={blue:"#5a9bd5",cyan:"#3cc3d6",green:"#45c48a",lime:"#a3d65c",amber:"#f2b53f",orange:"#f28a4a",rose:"#f0628b",violet:"#9b86f3",slate:"#d6d8de"};
export function migrateAppearancePreferences(value={}){
  const p=value&&typeof value==="object"&&!Array.isArray(value)?{...value}:{};
  if(SKINS.some(s=>s.id===p.skin))return p.btn==="pill"||p.btn==="square"?{...p,btn:"round"}:p;
  const prior=LEGACY_PALETTES[p.look]||null;
  const accent=p.look==="custom"&&isHex(p.ac)?p.ac:p.look==="legacy"?(LEGACY_ACCENTS[p.accent]||LEGACY_ACCENTS.blue):prior?.[0];
  const accent2=p.look==="custom"&&isHex(p.ac2)?p.ac2:prior?.[1];
  const colors={dark:{...(p.colors?.dark||{})},light:{...(p.colors?.light||{})}};
  if(p.look==="custom"){if(isHex(p.bg))colors.dark.bg=p.bg;if(isHex(p.bgL))colors.light.bg=p.bgL}
  const acc={...(p.acc||{})},acc2={...(p.acc2||{})};
  if(isHex(accent))acc.glass={...(acc.glass||{}),dark:accent,light:accent};
  if(isHex(accent2))acc2.glass={...(acc2.glass||{}),dark:accent2,light:accent2};
  return {...p,skin:"glass",btn:p.btn==="pill"?"round":p.btn,acc,acc2,colors};
}

/* quick palettes: coherent background / sidebar / panel colours (dark + light) */
export const PALETTES=[
  {id:"slate",  name:"Slate",  dark:{bg:"#0d1016",side:"#141822",panel:"#181d29"},light:{bg:"#eef1f6",side:"#e3e8f0",panel:"#ffffff"}},
  {id:"ink",    name:"Ink",    dark:{bg:"#07090f",side:"#0d1119",panel:"#121722"},light:{bg:"#f1f2f6",side:"#e6e8ef",panel:"#ffffff"}},
  {id:"forest", name:"Forest", dark:{bg:"#0a120e",side:"#101b15",panel:"#15241b"},light:{bg:"#eef3ee",side:"#e1eae2",panel:"#fbfdfb"}},
  {id:"plum",   name:"Plum",   dark:{bg:"#120a14",side:"#1b101e",panel:"#241528"},light:{bg:"#f4eef6",side:"#ebe1ef",panel:"#fffbff"}},
  {id:"ember",  name:"Ember",  dark:{bg:"#140b09",side:"#1e1210",panel:"#291914"},light:{bg:"#f7efe9",side:"#efe2d9",panel:"#fffaf6"}},
  {id:"sand",   name:"Sand",   dark:{bg:"#14110b",side:"#1d1913",panel:"#27221a"},light:{bg:"#f3eee3",side:"#eae3d3",panel:"#fffdf7"}},
];

export const FONTS={
  default:null,
  system:'-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",sans-serif',
  rounded:'ui-rounded,"SF Pro Rounded","Nunito","Varela Round","Segoe UI",system-ui,sans-serif',
  serif:'"Iowan Old Style","Palatino Linotype",Palatino,Georgia,serif',
  mono:'ui-monospace,"JetBrains Mono","SF Mono",Menlo,Consolas,monospace',
};

/* ---------- custom fonts (device-local; see fonts.js) ---------- */
export const FONT_NAME=/^[\p{L}\p{N}][\p{L}\p{N} ._()\-]{0,59}$/u;
export const MAX_CUSTOM_FONTS=12;
const FONT_ID=/^[a-z0-9]{4,12}$/;
export const cleanCustomFonts=list=>{
  const out=[],seen=new Set();
  if(Array.isArray(list))for(const f of list){
    if(out.length>=MAX_CUSTOM_FONTS)break;
    if(!f||typeof f!=="object")continue;
    const name=typeof f.name==="string"?f.name.trim():"";
    if(!FONT_ID.test(f.id)||seen.has(f.id)||!FONT_NAME.test(name))continue;
    seen.add(f.id);out.push({id:f.id,name,kind:f.kind==="file"?"file":"local"});
  }
  return out;
};
/* "c:<id>" selects a custom font; the family name is validated so it can never break out of the CSS string */
export const customFontOf=prefs=>{
  const m=/^c:([a-z0-9]{4,12})$/.exec(String(prefs&&prefs.font||""));
  return m?cleanCustomFonts(prefs.customFonts).find(f=>f.id===m[1])||null:null;
};
export const fontStackFor=prefs=>{
  const f=customFontOf(prefs);
  return f?`"${f.name}",ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif`:null;
};

export const APPEARANCE_DEFAULTS={
  skin:"glass",
  acc:{},            // accent per skin+mode:  {glass:{dark:"#…",light:"#…"}}
  acc2:{},           // secondary accent, same shape (optional)
  colors:{dark:{},light:{}},   // overrides: bg, side, panel, text, line, per mode
  panel:38,card:50,blur:24,border:50,shadow:55,aurora:55,glow:0,glowSpread:40,
  round:50,btn:"round",gradBtn:true,float:true,anim:true,backdrop:"aurora",font:"default",customFonts:[],sbw:244,
};

/* which controls make sense for which skin (so the studio never shows dead sliders) */
export const SKIN_CONTROLS={
  glass:   {material:["panel","card","blur","border","shadow"],glow:true,backdrop:true,shape:["round"],layout:["float","sbw"]},
  obsidian:{material:["border","shadow"],glow:false,backdrop:false,shape:["round"],layout:["sbw"]},
  tonal:   {material:[],glow:false,backdrop:false,shape:["round"],layout:["sbw"]},
};

/* ---------- colour helpers ---------- */
const HEX=/^#[0-9a-f]{6}$/i;
export const isHex=v=>typeof v==="string"&&HEX.test(v);
const rgb=h=>[1,3,5].map(i=>parseInt(h.slice(i,i+2),16));
const toHex=a=>"#"+a.map(v=>Math.max(0,Math.min(255,Math.round(v))).toString(16).padStart(2,"0")).join("");
export const mix=(a,b,t)=>{const x=rgb(a),y=rgb(b);return toHex(x.map((v,i)=>v+(y[i]-v)*t))};
const lum=h=>{const[r,g,b]=rgb(h).map(v=>{v/=255;return v<=.03928?v/12.92:Math.pow((v+.055)/1.055,2.4)});return .2126*r+.7152*g+.0722*b};
export const readable=h=>lum(h)>.42?"#101114":"#ffffff";

/* ---------- HSL/HSV helpers (custom picker, m12300) ---------- */
const clamp01 = v => Math.max(0, Math.min(1, v));
export function hsvToHex(h, s, v) {
  h = ((h % 360) + 360) % 360;
  s = clamp01(s / 100); v = clamp01(v / 100);
  const c = v * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = v - c;
  let r = 0, g = 0, b = 0;
  if (h < 60) { r = c; g = x; }
  else if (h < 120) { r = x; g = c; }
  else if (h < 180) { g = c; b = x; }
  else if (h < 240) { g = x; b = c; }
  else if (h < 300) { r = x; b = c; }
  else { r = c; b = x; }
  return toHex([Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)]);
}
export function hexToHsv(hex) {
  const [r0, g0, b0] = rgb(hex);
  const r = r0 / 255, g = g0 / 255, b = b0 / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  if (h < 0) h += 360;
  return { h: Math.round(h), s: Math.round(max === 0 ? 0 : (d / max) * 100), v: Math.round(max * 100) };
}
const clamp=(v,a,b,d)=>{v=Number(v);return Number.isFinite(v)?Math.max(a,Math.min(b,v)):d};
const px=n=>(Math.round(n*10)/10)+"px";

export function accentFor(prefs,skin,mode){
  const s=skinOf(skin);const v=prefs.acc&&prefs.acc[skin]&&prefs.acc[skin][mode];
  return isHex(v)?v:s.accents[mode][0];
}
export function accent2For(prefs,skin,mode,ac){
  const v=prefs.acc2&&prefs.acc2[skin]&&prefs.acc2[skin][mode];
  if(isHex(v))return v;
  return skin==="glass"?mix(ac,"#a855f7",.45):skin==="tonal"?mix(ac,"#ffffff",.15):ac;
}

const OWNED=["--ac","--on","--ac2","--grad","--aur1","--aur2","--aur3","--aur-a","--aur-b","--aur-c","--glass","--glass-2","--glass-bd","--panel-bg",
  "--blur","--glass-blur","--lift","--glow","--rs","--r-xs","--r-sm","--r-md","--r-lg","--r-xl","--pill","--font","--sb-w","--bw-fx","--sh-fx",
  "--bg","--s1","--s2","--s3","--sb-bg","--line","--line2","--hair","--hair2","--tx","--mu","--dim"];

export function applyAppearance(prefs,resolvedTheme,rawTheme){
  const r=document.documentElement,set=(k,v)=>r.style.setProperty(k,v);
  const p={...APPEARANCE_DEFAULTS,...prefs};
  const light=resolvedTheme==="light",mode=light?"light":"dark";
  const skin=SKINS.some(s=>s.id===p.skin)?p.skin:"glass";
  r.dataset.skin=skin;

  /* accent */
  const ac=accentFor(p,skin,mode),ac2=accent2For(p,skin,mode,ac);
  set("--ac",ac);set("--on",readable(ac));set("--ac2",ac2);
  set("--grad",p.gradBtn&&skin==="glass"?`linear-gradient(135deg,${ac},${ac2})`:`linear-gradient(${ac},${ac})`);
  set("--aur1",ac);set("--aur2",ac2);set("--aur3",mix(ac,"#22d3ee",.5));

  /* colour overrides (per mode) */
  const c=(p.colors&&p.colors[mode])||{};
  const OV=["--bg","--s1","--s2","--s3","--sb-bg","--line","--line2","--hair","--hair2","--tx","--mu","--dim"];
  OV.forEach(k=>r.style.removeProperty(k));
  const bg=isHex(c.bg)?c.bg:null,side=isHex(c.side)?c.side:null,panel=isHex(c.panel)?c.panel:null,text=isHex(c.text)?c.text:null,line=isHex(c.line)?c.line:null;
  if(bg){set("--bg",bg);
    if(!panel){if(light){set("--s1","#ffffff");set("--s2",mix(bg,"#ffffff",.55));set("--s3",mix(bg,"#000000",.045))}
      else{set("--s1",mix(bg,"#ffffff",.05));set("--s2",mix(bg,"#ffffff",.085));set("--s3",mix(bg,"#ffffff",.135))}}
    if(!side)set("--sb-bg",light?mix(bg,"#000000",.03):mix(bg,"#ffffff",.04));
    if(!line){set("--line",mix(bg,light?"#000000":"#ffffff",.11));set("--line2",mix(bg,light?"#000000":"#ffffff",.18))}
  }
  if(panel){set("--s1",panel);set("--s2",mix(panel,light?"#000000":"#ffffff",.045));set("--s3",mix(panel,light?"#000000":"#ffffff",.09))}
  if(side)set("--sb-bg",side);
  if(line){set("--line",line);set("--line2",mix(line,light?"#000000":"#ffffff",.15));set("--hair",line);set("--hair2",line)}
  if(text){const b=bg||(light?"#ffffff":"#0d1016");set("--tx",text);set("--mu",mix(text,b,.35));set("--dim",mix(text,b,.55))}

  /* glass + depth */
  const card=clamp(p.card,0,100,50)/100,bd=clamp(p.border,0,100,50)/100,sh=clamp(p.shadow,0,100,55)/100;
  if(light){
    set("--glass",`rgba(255,255,255,${(.35+card*.55).toFixed(3)})`);set("--glass-2",`rgba(255,255,255,${Math.min(1,.5+card*.5).toFixed(3)})`);
    set("--glass-bd",`rgba(25,32,70,${(.03+bd*.2).toFixed(3)})`);
    set("--lift",sh<.02?"0 0 0 0 transparent":`0 22px 40px -24px rgba(30,40,90,${(.08+sh*.4).toFixed(3)})`);
  }else{
    set("--glass",`rgba(255,255,255,${(.01+card*.15).toFixed(3)})`);set("--glass-2",`rgba(255,255,255,${(.055+card*.15).toFixed(3)})`);
    set("--glass-bd",`rgba(255,255,255,${(.03+bd*.22).toFixed(3)})`);
    set("--lift",sh<.02?"0 0 0 0 transparent":`0 22px 44px -22px rgba(0,0,0,${(.15+sh*.7).toFixed(3)})`);
  }
  set("--bw-fx",px(.5+bd*2.5));set("--sh-fx",String(Math.round(sh*8)));
  const pa=clamp(p.panel,0,100,38);set("--panel-bg",`color-mix(in srgb,var(--s1) ${pa}%,transparent)`);
  const blur=clamp(p.blur,0,60,24);set("--blur",px(blur));set("--glass-blur",px(blur));
  const au=clamp(p.aurora,0,100,55)/100,k=light?.55:1;
  set("--aur-a",Math.round(au*60*k)+"%");set("--aur-b",Math.round(au*42*k)+"%");set("--aur-c",Math.round(au*28*k)+"%");
  const g=clamp(p.glow,0,100,0)/100,gs=clamp(p.glowSpread,0,100,40)/100;
  set("--glow",g<.02?"0 0 0 0 transparent":`0 10px ${Math.round(14+gs*40)}px -6px color-mix(in srgb,var(--ac) ${Math.round(30+g*60)}%,transparent)`);

  /* shape */
  const ro=clamp(p.round,0,100,50),rs=ro<=50?ro/50:1+(ro-50)/50*.8;
  set("--rs",String(rs.toFixed(3)));
  [["--r-xs",7],["--r-sm",10],["--r-md",13],["--r-lg",17],["--r-xl",22]].forEach(([n,b])=>set(n,px(b*rs)));
  set("--pill",px(14*rs));

  /* layout / type */
  set("--sb-w",clamp(p.sbw,200,320,244)+"px");
  const f=FONTS[p.font]||fontStackFor(p);if(f)set("--font",f);else r.style.removeProperty("--font");
  r.dataset.float=p.float?"on":"off";r.dataset.anim=p.anim?"on":"off";
  r.dataset.backdrop=["aurora","mesh","grid","solid"].includes(p.backdrop)?p.backdrop:"aurora";
}

export function clearAppearance(){const r=document.documentElement;OWNED.forEach(k=>r.style.removeProperty(k));delete r.dataset.skin}

/* ---------- share codes ---------- */
const NUM={panel:[0,100],card:[0,100],blur:[0,60],border:[0,100],shadow:[0,100],aurora:[0,100],glow:[0,100],glowSpread:[0,100],round:[0,100],sbw:[200,320]};
export function exportTheme(prefs){
  const o={};Object.keys(APPEARANCE_DEFAULTS).forEach(k=>{o[k]=prefs[k]!==undefined?prefs[k]:APPEARANCE_DEFAULTS[k]});o.theme=prefs.theme||"dark";
  return"DBX2:"+btoa(unescape(encodeURIComponent(JSON.stringify(o))));
}
const cleanMap=m=>{const out={};if(m&&typeof m==="object")for(const sk of SKINS.map(s=>s.id)){const e=m[sk];if(e&&typeof e==="object"){const t={};for(const md of["dark","light"])if(isHex(e[md]))t[md]=e[md];if(Object.keys(t).length)out[sk]=t}}return out};
export function importTheme(code){
  try{
    const text=String(code).trim(),old=text.startsWith("DBX1:");
    const raw=text.replace(/^DBX[12]:/,"");
    const o=JSON.parse(decodeURIComponent(escape(atob(raw)))),out={};
    if(old){
      Object.assign(out,migrateAppearancePreferences(o));
      if(["dark","light","system","midnight","graphite"].includes(o.theme))out.theme=o.theme;
      return out;
    }
    if(SKINS.some(s=>s.id===o.skin))out.skin=o.skin;
    if(["dark","light","system"].includes(o.theme))out.theme=o.theme;
    for(const k in NUM)if(o[k]!==undefined)out[k]=clamp(o[k],NUM[k][0],NUM[k][1],APPEARANCE_DEFAULTS[k]);
    if(["round","square"].includes(o.btn))out.btn="round";
    if(["aurora","mesh","grid","solid"].includes(o.backdrop))out.backdrop=o.backdrop;
    const cf=cleanCustomFonts(o.customFonts).map(f=>({...f,kind:"local"}));  /* font files never travel in a theme code */
    if(cf.length)out.customFonts=cf;
    if(typeof o.font==="string"&&(o.font in FONTS||cf.some(f=>o.font==="c:"+f.id)))out.font=o.font;
    for(const k of["gradBtn","float","anim"])if(o[k]!==undefined)out[k]=!!o[k];
    out.acc=cleanMap(o.acc);out.acc2=cleanMap(o.acc2);
    if(o.colors&&typeof o.colors==="object"){out.colors={dark:{},light:{}};for(const md of["dark","light"])for(const key of["bg","side","panel","text","line"])if(isHex(o.colors[md]&&o.colors[md][key]))out.colors[md][key]=o.colors[md][key]}
    return out;
  }catch{return null}
}
