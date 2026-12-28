import React,{useCallback,useEffect,useRef,useState}from"react";
import{RefreshCw,Clock,UserCheck,ShieldAlert,LogOut,Trash2,X,CheckCircle2,AlertCircle,Info,Loader2,MoreHorizontal}from"lucide-react";
import{Modal,Confirm,api,fmt,dt}from"./ui.jsx";

const prefix = typeof location !== 'undefined' && (location.pathname.startsWith('/dumpbox/') || location.pathname === '/dumpbox') ? '/dumpbox' : '';

export function SessionsPanel({onClose,profile,toast}){
  const[sessions,setSessions]=useState([]);
  const[loading,setLoading]=useState(true);
  const[error,setError]=useState(null);
  const[revoking,setRevoking]=useState(new Set());
  const[confirm,setConfirm]=useState(null);
  const currentSidRef=useRef(null);

  const load=useCallback(async()=>{
    setLoading(true);setError(null);
    try{
      const data=await api(prefix+"/api/sessions");
      setSessions(data.sessions||[]);
      setError(null);
    }catch(e){
      setError(e.message||"Could not load sessions");
      setSessions([]);
    }finally{setLoading(false);}
  },[]);

  useEffect(()=>{load()},[load]);

  const revoke=useCallback(async(id,isCurrent)=>{
    if(revoking.has(id))return;
    setRevoking(s=>new Set(s).add(id));
    try{
      await api(prefix+"/api/sessions/"+id,{method:"DELETE"});
      setSessions(s=>s.filter(s=>s.id!==id));
      toast(isCurrent?"Signed out of this session.":"Session revoked.","ok");
      if(isCurrent){setTimeout(()=>{window.location.reload();},500);}
    }catch(e){
      setError(e.message||"Could not revoke session");
    }finally{setRevoking(s=>{const n=new Set(s);n.delete(id);return n;});}
  },[]);

  const revokeOthers=useCallback(async()=>{
    const others=sessions.filter(s=>!s.current);
    if(!others.length){toast("No other sessions to revoke.","ok");return;}
    if(!confirm(`Revoke ${others.length} other session${others.length===1?"":"s"}? You will stay signed in on this device.`))return;
    setRevoking(new Set(others.map(s=>s.id)));
    let failed=0;
    for(const s of others){
      try{await api(prefix+"/api/sessions/"+s.id,{method:"DELETE"});}catch{failed++;}
    }
    setSessions(s=>s.filter(x=>x.current));
    toast(failed?`Revoked ${others.length-failed} of ${others.length} session(s). ${failed} failed.`:"All other sessions revoked.","ok");
    setRevoking(new Set());
  },[sessions]);

  const formatSession=s=>{
    const now=Date.now();
    const expires=s.expiresAt?new Date(s.expiresAt).getTime():null;
    const expired=expires!==null&&expires<=now;
    const remaining=expires!==null?Math.max(0,expires-now):null;
    const days=remaining!==null?Math.floor(remaining/86400000):null;
    return{...s,expired,days};
  };

  return <Modal onClose={onClose} cls="lg">
   <div className="mhead">
    <div><h2>Active sessions</h2><div className="muted">Devices and browsers signed into your dumpbox account.</div></div>
    <button className="icon" aria-label="Close" onClick={onClose}><X/></button>
   </div>

   <div className="sbody">
    {error&&<div className="err">{error}</div>}
    {loading&&<div style={{padding:24,textAlign:"center"}}><Loader2 size={20} className="spin"/><p className="muted">Loading sessions…</p></div>}
    {!loading&&!error&&sessions.length===0&&<div className="sa-empty"><span className="sa-empty-icon" aria-hidden="true"><UserCheck size={20}/></span><b>No active sessions</b><p>You are not currently signed in on any device.</p></div>}
    {!loading&&!error&&sessions.length>0&&<div style={{display:"grid",gap:10}}>
     {sessions.map(s=>{
      const x=formatSession(s);
      return <div key={s.id} className="share-file-card" style={{display:"block"}}>
       <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:8}}>
        <div className="avatar" style={{width:34,height:34,fontSize:14}}>{s.current?(s.profile?s.profile[0]:"Y"):"D"}</div>
        <div style={{minWidth:0,flex:1}}>
         <div style={{display:"flex",alignItems:"baseline",gap:8}}>
          <strong>{s.current?"This browser":"Session "+(s.id.slice(-6))}</strong>
          {s.current&&<span className="pill ok">Current session</span>}
         </div>
         <div className="muted" style={{fontSize:12}}>
          {x.expired?"Expired — will be cleared on next activity.":`Expires ${x.days!==null?x.days+" day"+(x.days===1?"":"s"):"never specified"}.`}
         </div>
        </div>
       </div>
       <div className="row gap" style={{marginTop:10,flexWrap:"wrap"}}>
        <span className="muted" style={{fontSize:11,textTransform:"uppercase",letterSpacing:"0.05em"}}>Signed in</span>
        <span className="mono" style={{fontSize:12}}>{s.expiresAt?dt(s.expiresAt,true):"Not recorded"}</span>
        <span className="muted" style={{fontSize:11,textTransform:"uppercase",letterSpacing:"0.05em",marginLeft:"auto"}}>Device info</span>
        <span className="muted" style={{fontSize:12}}>Not tracked by server</span>
       </div>
       <div className="row end" style={{marginTop:12}}>
        {!s.current&&<button className="btn sm danger" disabled={revoking.has(s.id)} onClick={()=>{setConfirm({id:s.id,label:"Revoke this session?",body:"This will sign out that device. They will need to sign in again to access files."});}}>{revoking.has(s.id)?<Loader2 size={13} className="spin"/>:"Revoke"}</button>}
        {s.current&&<button className="btn sm ghost" disabled={revoking.has(s.id)} onClick={()=>revoke(s.id,true)}>{revoking.has(s.id)?<Loader2 size={13} className="spin"/>:"Sign out"}</button>}
       </div>
      </div>}
     )}
     <div style={{marginTop:14,paddingTop:14,borderTop:"1px solid var(--border)}}"}>
      <button className="btn sm danger" disabled={revoking.size>0||sessions.filter(s=>!s.current).length===0} onClick={revokeOthers}>
       {revoking.size>0?<Loader2 size={13} className="spin"/>:"Revoke all other sessions"}
      </button>
      <p className="muted" style={{fontSize:12,marginTop:6}}>This signs out every other device and browser. Your current session stays active. Revoked sessions cannot access files until the user signs in again.</p>
     </div>
    </div>}
   </div>

   <div className="mfoot">
    <button className="btn" onClick={load}>Refresh</button>
    <span className="sp"/>
    <button className="btn" onClick={onClose}>Done</button>
   </div>

   {confirm&&<Confirm c={{
    title:confirm.label,
    body:confirm.body+" Revoking the current session will sign you out immediately.",
    danger:true,
    label:"Revoke",
    run:()=>{setConfirm(null);revoke(confirm.id,false);}
   }}onClose={()=>setConfirm(null)}/>
  </Modal>;
};
