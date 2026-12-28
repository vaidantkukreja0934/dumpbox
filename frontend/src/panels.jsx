import React,{useEffect,useLayoutEffect,useRef,useState}from"react";
import{X,Maximize2,PanelRight,Camera,LogOut,Settings as Cog,Users,UserPlus,ShieldCheck,HardDrive,Power,Trash2}from"lucide-react";
import{Modal,Avatar,api,fmt,dt,ACCENTS}from"./ui.jsx";

import AppearancePanel from"./AppearancePanel.jsx";
import {AdminApp} from "./admin.jsx";
import SessionsPanel from"./SessionsPanel.jsx";
import "./server-admin.css";

function shrink(file,size=256){
 return new Promise((ok,no)=>{const u=URL.createObjectURL(file),i=new window.Image();
  i.onload=()=>{const c=document.createElement("canvas");c.width=c.height=size;const s=Math.min(i.width,i.height);
   c.getContext("2d").drawImage(i,(i.width-s)/2,(i.height-s)/2,s,s,0,0,size,size);URL.revokeObjectURL(u);ok(c.toDataURL("image/jpeg",.86))};
  i.onerror=()=>no(new Error("Could not read that image"));i.src=u});
}

export function Profile({profile,onClose,reload,toast,openSettings,logout}){
 const pick=useRef(),[pend,setPend]=useState(null),[busy,setBusy]=useState(false);
 const[un,setUn]=useState(profile.username),[unPw,setUnPw]=useState(""),[cur,setCur]=useState(""),[n1,setN1]=useState(""),[n2,setN2]=useState(""),[err,setErr]=useState({});
 const run=async(key,fn,msg)=>{setErr(e=>({...e,[key]:""}));setBusy(true);try{await fn();toast(msg,"ok");await reload();return true}catch(e){setErr(x=>({...x,[key]:e.message}));return false}finally{setBusy(false)}};
 async function choose(e){const f=e.target.files[0];e.target.value="";if(!f)return;
  if(!f.type.startsWith("image/"))return setErr(x=>({...x,av:"Choose an image file"}));
  try{setErr(x=>({...x,av:""}));setPend(await shrink(f))}catch(er){setErr(x=>({...x,av:er.message}))}}
 return <Modal onClose={onClose} cls="md">
  <div className="mhead"><h2>Profile</h2><button className="icon" aria-label="Close profile" onClick={onClose}><X/></button></div>
  <div className="mbody">
   <div className="pf-top"><Avatar src={pend||profile.avatar} name={profile.username} size={72}/>
    <div><strong className="big">{profile.username}</strong>
     <div className="row gap"><input ref={pick} type="file" accept="image/*" hidden onChange={choose}/>
      <button className="btn sm" onClick={()=>pick.current.click()}><Camera/>Change photo</button>
      {profile.avatar&&!pend&&<button className="btn sm ghost" onClick={()=>run("av",()=>api("/dumpbox/api/profile/avatar",{method:"DELETE"}),"Photo removed")}>Remove</button>}</div></div></div>
   {pend&&<div className="row gap pend"><span className="muted">Preview. Save to apply this photo.</span><span className="sp"/>
    <button className="btn sm" onClick={()=>setPend(null)}>Discard</button>
    <button className="btn sm primary" disabled={busy} onClick={async()=>{if(await run("av",()=>api("/dumpbox/api/profile/avatar",{json:{avatar:pend}}),"Profile photo updated"))setPend(null)}}>Save photo</button></div>}
   {err.av&&<div className="err">{err.av}</div>}
   <section className="sec"><h3>Username</h3>
    <div className="form"><label>New username<input value={un} onChange={e=>setUn(e.target.value)}/></label>
     <label>Current password<input type="password" value={unPw} onChange={e=>setUnPw(e.target.value)} autoComplete="current-password"/></label>
     {err.un&&<div className="err">{err.un}</div>}
     <button className="btn primary" disabled={busy||un.trim()===profile.username||!unPw} onClick={()=>run("un",async()=>{await api("/dumpbox/api/profile/username",{json:{username:un,password:unPw}});setUnPw("")},"Username updated")}>Update username</button></div></section>
   <section className="sec"><h3>Password</h3>
    <div className="form"><label>Current password<input type="password" value={cur} onChange={e=>setCur(e.target.value)} autoComplete="current-password"/></label>
     <label>New password<input type="password" value={n1} onChange={e=>setN1(e.target.value)} autoComplete="new-password"/></label>
     <label>Confirm new password<input type="password" value={n2} onChange={e=>setN2(e.target.value)} autoComplete="new-password"/></label>
     {err.pw&&<div className="err">{err.pw}</div>}
     <button className="btn primary" disabled={busy||!cur||!n1} onClick={async()=>{if(n1!==n2)return setErr(x=>({...x,pw:"New passwords do not match"}));
      if(await run("pw",()=>api("/dumpbox/api/profile/password",{json:{currentPassword:cur,newPassword:n1}}),"Password changed")){setCur("");setN1("");setN2("")}}}>Change password</button></div></section>
   <section className="sec"><h3>Account</h3>
    <dl className="kv">
     <dt>User ID</dt><dd>{profile.id}</dd>
     <dt>Role</dt><dd>{profile.role||"USER"}</dd>
     <dt>Storage quota</dt><dd>{fmt(profile.quota_bytes||0)}</dd>
     <dt>Sign-in</dt><dd>Username and password</dd>
     <dt>Session</dt><dd>Stays signed in for 30 days</dd>
    </dl>
   </section>
  </div>
  <div className="mfoot"><button className="btn" onClick={openSettings}><Cog/>Settings</button><span className="sp"/><button className="btn danger" onClick={logout}><LogOut/>Sign out</button></div>
 </Modal>;
};

export function Admin({onClose,toast,openProfile}){
 const[tab,setTab]=useState("overview");
 const[overview,setOverview]=useState(null);
 const[users,setUsers]=useState([]);
 const[busy,setBusy]=useState(false);
 const[showCreate,setShowCreate]=useState(false);
 const[form,setForm]=useState({username:"",password:"",role:"USER",quotaGb:"50"});
 const[err,setErr]=useState("");

 const load=async()=>{
  try{
   const[a,b]=await Promise.all([api("/dumpbox/api/admin/overview"),api("/dumpbox/api/admin/users")]);
   setOverview(a);setUsers(b.users||[]);
  }catch(e){setErr(e.message||"Could not load admin data")}
 };

 useEffect(()=>{load()},[]);

 const update=async(id,patch)=>{
  setBusy(true);setErr("");
  try{
   const j=await api(`/dumpbox/api/admin/users/${id}`,{method:"PATCH",json:patch});
   setUsers(x=>x.map(u=>u.id===id?j.user:u));
   await load();
   toast("User updated","ok");
  }catch(e){setErr(e.message||"Could not update user")}
  finally{setBusy(false)}
 };

 const create=async()=>{
  setBusy(true);setErr("");
  try{
   const j=await api("/dumpbox/api/admin/users",{method:"POST",json:{
    username:form.username.trim(),
    password:form.password,
    role:form.role,
    quotaGb:Number(form.quotaGb)
   }});
   setUsers(x=>[...x,j.user]);
   setForm({username:"",password:"",role:"USER",quotaGb:"50"});
   setShowCreate(false);
   await load();
   toast("User created","ok");
  }catch(e){setErr(e.message||"Could not create user")}
  finally{setBusy(false)}
 };

 const remove=async(u)=>{
  if(!confirm(`Delete user "${u.username}"? This removes the account. Files already stored in dumpbox are not deleted.`))return;
  setBusy(true);setErr("");
  try{
   await api(`/dumpbox/api/admin/users/${u.id}`,{method:"DELETE"});
   setUsers(x=>x.filter(v=>v.id!==u.id));
   await load();
   toast("User deleted","ok");
  }catch(e){setErr(e.message||"Could not delete user")}
  finally{setBusy(false)}
 };

 return <Modal onClose={onClose} cls="lg">
  <div className="mhead">
   <div><h2>Admin</h2><div className="muted">Manage dumpbox accounts and server usage</div></div>
   <button className="icon" aria-label="Close admin" onClick={onClose}><X/></button>
  </div>

  <div className="sbody">
   <nav className="snav">
    <button className={tab==="overview"?"on":""} onClick={()=>setTab("overview")}>Overview</button>
    <button className={tab==="users"?"on":""} onClick={()=>setTab("users")}>Users</button>
   </nav>

   <div className="spane">
    {err&&<div className="err">{err}</div>}

    {tab==="overview"&&overview&&<>
     <div style={{display:"grid",gridTemplateColumns:"repeat(2,minmax(0,1fr))",gap:12}}>
      <div className="share-file-card"><Users/><div><strong>{overview.users} users</strong><span>{overview.enabled} enabled · {overview.admins} active admins</span></div></div>
      <div className="share-file-card"><HardDrive/><div><strong>{fmt(overview.activeFiles.bytes)} active storage</strong><span>{overview.activeFiles.count} active files</span></div></div>
      <div className="share-file-card"><Trash2/><div><strong>{fmt(overview.trash.bytes)} in Trash</strong><span>{overview.trash.count} trashed files</span></div></div>
      <div className="share-file-card"><ShieldCheck/><div><strong>{overview.activeShares} active shares</strong><span>Currently usable share links</span></div></div>
     </div>
     <section className="sec">
      <h3>Administration</h3>
      <div className="srow"><div><strong>User accounts</strong><span>Create, disable, delete and change roles or quotas.</span></div><button className="btn sm" onClick={()=>setTab("users")}><Users/>Manage users</button></div>
      <div className="srow"><div><strong>Full Server Console</strong><span>Storage, Services, Activity, Maintenance, SMB, WebDAV, backups and diagnostics.</span></div><button className="btn sm" onClick={()=>{onClose();setTimeout(()=>window.dispatchEvent(new Event("dumpbox:open-server-admin")),0)}}>Open Server Console</button></div>
     </section>
    </>}

    {tab==="users"&&<>
     <div className="row" style={{marginBottom:14}}>
      <div><strong>Users</strong><div className="muted">{users.length} account{users.length===1?"":"s"}</div></div>
      <span className="sp"/>
      <button className="btn primary" onClick={()=>{setShowCreate(true);setErr("")}}><UserPlus/>Create user</button>
     </div>

     {showCreate&&<div className="share-file-card" style={{display:"block",marginBottom:14}}>
      <div className="form">
       <label>Username<input className="field" value={form.username} onChange={e=>setForm({...form,username:e.target.value})} placeholder="newuser"/></label>
       <label>Password<input className="field" type="password" value={form.password} onChange={e=>setForm({...form,password:e.target.value})} placeholder="Minimum 6 characters"/></label>
       <div className="row gap">
        <label style={{flex:1}}>Role<select className="field" value={form.role} onChange={e=>setForm({...form,role:e.target.value})}><option value="USER">USER</option><option value="ADMIN">ADMIN</option></select></label>
        <label style={{flex:1}}>Quota (GB)<input className="field" type="number" min="1" max="10000" value={form.quotaGb} onChange={e=>setForm({...form,quotaGb:e.target.value})}/></label>
       </div>
       <div className="row end"><button className="btn" onClick={()=>setShowCreate(false)}>Cancel</button><button className="btn primary" disabled={busy} onClick={create}>{busy?"Creating…":"Create user"}</button></div>
      </div>
     </div>}

     <div style={{display:"grid",gap:10}}>
      {users.map(u=><div className="share-file-card" key={u.id} style={{display:"block"}}>
       <div style={{display:"flex",alignItems:"center",gap:10}}>
        <Avatar src={u.avatar} name={u.username} size={38}/>
        <div style={{minWidth:0,flex:1}}>
         <strong>{u.username}</strong>
         <span>{u.role} · {u.enabled?"Enabled":"Disabled"} · {fmt(u.quotaBytes||0)} quota</span>
        </div>
        {u.role==="ADMIN"&&<ShieldCheck/>}
       </div>

       <div className="row gap" style={{marginTop:10,flexWrap:"wrap"}}>
        <button className="btn sm" disabled={busy} onClick={()=>update(u.id,{enabled:!u.enabled})}><Power/>{u.enabled?"Disable":"Enable"}</button>
        <button className="btn sm" disabled={busy} onClick={()=>update(u.id,{role:u.role==="ADMIN"?"USER":"ADMIN"})}>{u.role==="ADMIN"?"Make USER":"Make ADMIN"}</button>
        <label className="row gap" style={{marginLeft:"auto"}}><span className="muted">Quota GB</span><input className="field" style={{width:90}} type="number" min="1" max="10000" defaultValue={Math.round((u.quotaBytes||0)/1073741824)} onBlur={e=>{const v=Number(e.target.value);if(v>=1)update(u.id,{quotaGb:v})}}/></label>
        <button className="btn sm danger" disabled={busy} onClick={()=>remove(u)}><Trash2/>Delete</button>
       </div>
      </div>)}
     </div>
    </>}
   </div>
  </div>

  <div className="mfoot">
   <button className="btn" onClick={openProfile}><Cog/>Profile</button>
   <span className="sp"/>
   <button className="btn" onClick={load}>Refresh</button>
   <button className="btn" onClick={onClose}>Done</button>
  </div>
 </Modal>;
}

const SECS=["Appearance","Files","Storage","Security","About"];
export function Settings({prefs,setPrefs,storage,onClose,openProfile,logout,profile,toast}){
 const[s,setS]=useState("Appearance"),[sys,setSys]=useState(null);
 const paneRef=useRef(null);
 const[sessionPanel,setSessionPanel]=useState(false);
 /* "center" = one steady window; "side" = a panel docked to the right so changes show live behind it. The choice applies to every section. */
 const[dock,setDock]=useState(()=>{try{return localStorage.getItem("dumpbox.settingsDock")==="side"?"side":"center"}catch{return"center"}});
 const toggleDock=()=>setDock(d=>{const n=d==="side"?"center":"side";try{localStorage.setItem("dumpbox.settingsDock",n)}catch{}return n});
 useEffect(()=>{document.body.dataset.window=dock;return()=>{delete document.body.dataset.window}},[dock]);
 const sections=profile?.role==="ADMIN"?[...SECS,"Server Admin"]:SECS;
 useEffect(()=>{api("/dumpbox/api/system").then(setSys).catch(()=>{})},[]);
 useEffect(()=>{const h=()=>setS("Server Admin");window.addEventListener("dumpbox:native-open-server-admin",h);return()=>window.removeEventListener("dumpbox:native-open-server-admin",h)},[]);
  useLayoutEffect(()=>{if(paneRef.current)paneRef.current.scrollTop=0},[s]);
 const Seg=({k,opts})=><div className="seg">{opts.map(([v,l])=><button key={v} className={prefs[k]===v?"on":""} onClick={()=>setPrefs({...prefs,[k]:v})}>{l}</button>)}</div>;
 const Row=({t,d,children})=><div className="srow"><div><strong>{t}</strong><span>{d}</span></div>{children}</div>;
 const up=sys?Math.floor(sys.uptime/3600)+"h "+Math.floor(sys.uptime%3600/60)+"m":"";
 return <Modal onClose={onClose} cls={"lg settings"+(s==="Server Admin"?" sa-wide":"")}>
  <div className="mhead"><h2>Settings</h2><div className="mhead-actions">
   <button className="icon" aria-label={dock==="side"?"Show settings in the centre":"Dock settings to the side"} aria-pressed={dock==="side"} title={dock==="side"?"Centre window":"Dock to side"} onClick={toggleDock}>{dock==="side"?<Maximize2/>:<PanelRight/>}</button>
   <button className="icon" aria-label="Close settings" onClick={onClose}><X/></button></div></div>
  <div className="sbody"><nav className="snav">{sections.map(x=><button key={x} className={s===x?"on":""} data-autofocus={x==="Appearance"?"":undefined} aria-current={s===x?"page":undefined} onClick={()=>setS(x)}>{x}</button>)}</nav>
  <div className={"spane"+(s==="Server Admin"?" spane-admin":"")} ref={paneRef}>
   {s==="Appearance"&&<AppearancePanel prefs={prefs} setPrefs={setPrefs} Row={Row} Seg={Seg}/>}
   {s==="Files"&&<>
    <Row t="Default view" d="Layout used for file listings"><Seg k="view" opts={[["grid","Grid"],["list","List"]]}/></Row>
    <Row t="Default sort" d="Order files are listed in"><Seg k="sort" opts={[["new","Newest"],["old","Oldest"],["name","A–Z"],["zname","Z–A"],["size","Largest"],["small","Smallest"],["type","Type"]]}/></Row>
    <Row t="Show thumbnails" d="Load image and video previews in listings. Turn off to save bandwidth."><Seg k="thumbs" opts={[[true,"On"],[false,"Off"]]}/></Row></>}
   {s==="Storage"&&<dl className="kv">
    <dt>Active files</dt><dd>{storage.active.c} files, {fmt(storage.active.n)}</dd>
    <dt>Trash</dt><dd>{storage.trash.c} files, {fmt(storage.trash.n)}</dd>
    <dt>Total used</dt><dd>{fmt(storage.active.n+storage.trash.n)}</dd>
    <dt>Location</dt><dd className="mono">{sys?.storagePath||"..."}</dd>
    {sys?.disk&&<><dt>Disk free</dt><dd>{fmt(sys.disk.free)} of {fmt(sys.disk.total)}</dd></>}</dl>}
   {s==="Security"&&<>
    <Row t="Account" d="Change your username, password or photo"><button className="btn sm" onClick={openProfile}>Open profile</button></Row>
    <Row t="Session" d="This browser stays signed in for 30 days"><button className="btn sm danger" onClick={logout}>Sign out</button></Row>
    <Row t="Manage sessions" d="View and revoke active sessions on other devices"><button className="btn sm" onClick={()=>setSessionPanel(true)}>Manage sessions</button></Row>
    {window.__DUMPBOX_NATIVE__&&<Row t="Server connection" d="Switch to another dumpbox server or disconnect this device"><button className="btn sm" onClick={()=>{onClose();window.dispatchEvent(new Event("dumpbox:native-switch"))}}>Switch server</button></Row>}
   </>}
   {s==="About"&&<dl className="kv"><dt>dumpbox</dt><dd>Version {sys?.version||"..."}</dd><dt>Node.js</dt><dd>{sys?.node}</dd><dt>System</dt><dd>{sys?.platform}</dd><dt>Server uptime</dt><dd>{up}</dd></dl>}
   {s==="Server Admin"&&profile?.role==="ADMIN"&&<AdminApp embedded user={profile}/> }
   {sessionPanel&&<SessionsPanel onClose={()=>setSessionPanel(false)} profile={profile} toast={toast}/>}
  </div></div></Modal>;
}