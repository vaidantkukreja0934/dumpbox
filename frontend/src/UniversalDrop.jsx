import React,{useCallback,useEffect,useRef,useState} from "react";
import {QRCodeSVG} from "qrcode.react";
import {Ban,Check,ChevronDown,Clock,Copy,ExternalLink,Inbox,Lock,Plus,QrCode,RefreshCw,ShieldCheck,Trash2,WifiOff} from "lucide-react";
import {api,fmt,dt,kindOf,KIcon,Modal,Confirm} from "./ui.jsx";
import "./universal-drop.css";

const GB=1024**3;
const EXPIRY=[["1","1 hour"],["6","6 hours"],["24","24 hours"],["168","7 days"],["720","30 days"]];
const STATUS_LABEL={active:"Active",expired:"Expired",revoked:"Revoked",closed:"Closed"};
const sessionName=s=>s.label||`Receiving link ${s.id}`;
const gbOf=bytes=>Math.round((Number(bytes)/GB)*10)/10;
const FILE_STATUS={pending:["ac","Needs review"],accepted:["ok","Saved"],rejected:["mute","Deleted"]};
const clamp01=n=>Math.max(0,Math.min(1,Number.isFinite(n)?n:0));

/* Time left on a link, split for the ring: a large figure and a small remainder. */
function timeLeft(iso){
  const ms=Date.parse(iso)-Date.now();
  if(!(ms>0))return["0m",""];
  const m=Math.floor(ms/6e4),h=Math.floor(m/60),d=Math.floor(h/24);
  if(d>=1)return[d+"d",(h%24)+"h left"];
  if(h>=1)return[h+"h",(m%60)+"m left"];
  return[Math.max(1,m)+"m","left"];
}
const timeLeftText=iso=>{const[a,b]=timeLeft(iso);return(a+" "+b.replace(" left","")).trim()};
const expiryShare=s=>{
  if(s.status!=="active")return 0;
  const a=Date.parse(s.createdAt),b=Date.parse(s.expiresAt);
  return b>a?clamp01((b-Date.now())/(b-a)):1;
};

function Ring({value,label,sub,title}){
  const r=46,c=2*Math.PI*r,v=clamp01(value);
  return <div className="ud-ring" role="img" aria-label={title+": "+label+(sub?", "+sub:"")}>
    <svg viewBox="0 0 108 108" aria-hidden="true">
      <circle className="trk" cx="54" cy="54" r={r}/>
      {v>0&&<circle className="val" cx="54" cy="54" r={r} strokeDasharray={c*v+" "+c} transform="rotate(-90 54 54)"/>}
    </svg>
    <div className="ud-ring-txt"><b>{label}</b>{sub&&<small>{sub}</small>}</div>
  </div>;
}

/* Distinguish a missing API route from a disabled feature, a network failure or an expired login. */
const errorKind=e=>{
  if(e?.status===404||e?.unexpected)return"missing";
  if(e?.status===401||e?.status===403)return"auth";
  if(!e?.status)return"network";
  return"other";
};

export default function UniversalDrop({toast=()=>{}}){
  const[data,setData]=useState(null);
  const[detail,setDetail]=useState(null);
  const[selected,setSelected]=useState(null);
  const[picker,setPicker]=useState(false);
  const[loading,setLoading]=useState(true);
  const[error,setError]=useState(null);
  const[creating,setCreating]=useState(false);
  const[formError,setFormError]=useState("");
  const[busy,setBusy]=useState("");
  const[copied,setCopied]=useState(false);
  const[revokeFor,setRevokeFor]=useState(null);
  const[form,setForm]=useState({label:"",expiry:"24",allowMultiple:true,fileGb:"",totalGb:""});
  const selectedRef=useRef(null);
  selectedRef.current=selected;

  const loadData=useCallback(async()=>{
    const next=await api("/dumpbox/api/universal-drop");
    setData(next);
    return next;
  },[]);

  const loadDetail=useCallback(async id=>{
    if(!id){setDetail(null);return null}
    selectedRef.current=id;
    try{
      const next=await api("/dumpbox/api/universal-drop/sessions/"+id);
      if(selectedRef.current===id)setDetail(next);
      return next;
    }catch(e){
      if(e.status===404){setSelected(null);setDetail(null);return null}
      throw e;
    }
  },[]);

  const openSession=useCallback(async id=>{
    setSelected(id);
    setDetail(null);
    setCopied(false);
    setPicker(false);
    try{await loadDetail(id)}catch(e){toast(e.message||"Could not load receiving link","error")}
  },[loadDetail,toast]);

  const retry=useCallback(async()=>{
    setError(null);setLoading(true);
    try{
      const first=await loadData();
      const pick=first.sessions.find(s=>s.status==="active")||first.sessions[0];
      setSelected(pick?.id??null);setDetail(null);
      if(pick)await loadDetail(pick.id);
    }catch(e){
      setError(e);
    }finally{
      setLoading(false);
    }
  },[loadData,loadDetail]);

  useEffect(()=>{
    let alive=true;
    (async()=>{
      try{
        const first=await loadData();
        if(!alive)return;
        const pick=first.sessions.find(s=>s.status==="active")||first.sessions[0];
        if(pick){setSelected(pick.id);await loadDetail(pick.id)}
      }catch(e){
        if(alive)setError(e);
      }finally{
        if(alive)setLoading(false);
      }
    })();
    return()=>{alive=false};
  },[loadData,loadDetail]);

  useEffect(()=>{
    if(error)return;
    const timer=setInterval(async()=>{
      try{
        const next=await loadData();
        const id=selectedRef.current;
        if(id&&next.sessions.some(s=>s.id===id))await loadDetail(id);
        else if(id){setSelected(null);setDetail(null)}
      }catch{/* the next poll retries */}
    },15000);
    return()=>clearInterval(timer);
  },[error,loadData,loadDetail]);

  const refresh=async id=>{
    await loadData();
    await loadDetail(id??selected);
  };

  const openCreate=()=>{
    setForm({
      label:"",
      expiry:"24",
      allowMultiple:true,
      fileGb:String(gbOf(data?.limits.maxFileBytes||2*GB)),
      totalGb:String(gbOf(data?.limits.maxTotalBytes||10*GB))
    });
    setFormError("");
    setCreating(true);
  };

  const create=async()=>{
    const file=Number(form.fileGb),total=Number(form.totalGb);
    if(!Number.isFinite(file)||file<=0||!Number.isFinite(total)||total<=0){
      setFormError("Enter a file size and a total size greater than zero");return;
    }
    if(total<file){setFormError("Total size must be at least the per-file limit");return}
    if(data&&(file>data.limits.maxFileBytes/GB+1e-9||total>data.limits.maxTotalBytes/GB+1e-9)){
      setFormError("These limits are above the administrator maximum");return;
    }
    setBusy("create");setFormError("");
    try{
      const created=await api("/dumpbox/api/universal-drop/sessions",{
        json:{label:form.label.trim()||undefined,expiresInHours:Number(form.expiry),allowMultiple:form.allowMultiple,maxFileGb:file,maxTotalGb:total}
      });
      setCreating(false);
      await loadData();
      await openSession(created.session.id);
      toast(created.publicConfigured?"Receiving link created":"Link created. Configure a public endpoint to share it.","ok");
    }catch(e){
      setFormError(e.message||"Could not create receiving link");
    }finally{
      setBusy("");
    }
  };

  const revoke=async id=>{
    setBusy("revoke");
    try{
      await api("/dumpbox/api/universal-drop/sessions/"+id,{method:"DELETE"});
      toast("Receiving link revoked","ok");
      await refresh(id);
    }catch(e){
      toast(e.message||"Could not revoke link","error");
    }finally{
      setBusy("");
    }
  };

  const accept=async(sessionId,fileId)=>{
    setBusy("file-"+fileId);
    try{
      await api(`/dumpbox/api/universal-drop/sessions/${sessionId}/files/${fileId}/accept`,{json:{folder:"@dump"}});
      toast("Saved to DUMP","ok");
      await refresh(sessionId);
    }catch(e){
      toast(e.message||"Could not accept file","error");
    }finally{
      setBusy("");
    }
  };

  const reject=async(sessionId,fileId)=>{
    setBusy("file-"+fileId);
    try{
      await api(`/dumpbox/api/universal-drop/sessions/${sessionId}/files/${fileId}/reject`,{json:{}});
      toast("Incoming file deleted","ok");
      await refresh(sessionId);
    }catch(e){
      toast(e.message||"Could not delete file","error");
    }finally{
      setBusy("");
    }
  };

  const rejectAll=async sessionId=>{
    setBusy("reject-all");
    try{
      await api(`/dumpbox/api/universal-drop/sessions/${sessionId}/reject-all`,{json:{}});
      toast("Incoming files deleted","ok");
      await refresh(sessionId);
    }catch(e){
      toast(e.message||"Could not delete incoming files","error");
    }finally{
      setBusy("");
    }
  };

  const copy=async link=>{
    try{
      await navigator.clipboard.writeText(link);
      setCopied(true);setTimeout(()=>setCopied(false),1500);
      toast("Receiving link copied","ok");
    }catch{
      toast("Could not copy. Select the link and copy it manually.","error");
    }
  };

  const kind=error&&errorKind(error);
  const enabled=!!data?.enabled;
  const tunnelState=data?.tunnel?.status?.state||"disabled";
  const session=detail?.session||data?.sessions.find(s=>s.id===selected)||null;
  const files=detail?.files||[];
  const pending=files.filter(f=>f.status==="pending");

  const status=(()=>{
    if(kind==="missing")return{
      icon:WifiOff,tone:"bad",title:"Universal Drop is not available on this server",
      body:"The running dumpbox backend does not have the Universal Drop API. Rebuild dumpbox and restart the backend, then retry."
    };
    if(kind==="auth")return{
      icon:Lock,tone:"bad",title:"Your session has expired",
      body:"Sign in again to manage receiving links."
    };
    if(kind==="network")return{
      icon:WifiOff,tone:"bad",title:"Could not reach dumpbox",
      body:"The server did not respond. Check the connection and retry."
    };
    if(error)return{
      icon:WifiOff,tone:"bad",title:"Could not load Universal Drop",
      body:error.message||"Something went wrong while loading receiving links."
    };
    if(loading)return{icon:RefreshCw,tone:"quiet",title:"Checking receiving status",body:"Loading receiving links…"};
    if(!enabled)return{
      icon:ShieldCheck,tone:"quiet",title:"Universal Drop is turned off.",
      body:"An administrator can enable it in Server Admin → Services. Existing links stay inactive until it is turned back on."
    };
    if(tunnelState==="online")return{
      icon:ShieldCheck,tone:"good",title:"Public receiving is online",
      body:"Anyone with an active link can send files, within its limits."
    };
    if(!data?.publicConfigured)return{
      icon:Lock,tone:"quiet",title:"Receiving on this network only",
      body:"Set a public base URL in Server Admin → Services to share links with devices outside this network."
    };
    return{
      icon:WifiOff,tone:"warn",title:"The public endpoint is unreachable",
      body:"The configured address did not respond. Check the tunnel configuration and retry."
    };
  })();
  const StatusIcon=status.icon;

  const sessions=data?.sessions||[];
  const live=session?.status==="active";
  const newBtnLabel="New receiving link";
  const [leftBig,leftSmall]=session?timeLeft(session.expiresAt):["",""];
  const receivedShare=session&&session.maxTotalBytes?session.receivedBytes/session.maxTotalBytes:0;
  const tabState=s=>s.pendingCount>0
    ?<span className="ud-count" title={s.pendingCount+" to review"}>{s.pendingCount}</span>
    :s.status!=="active"?<span className="ud-tab-state">{STATUS_LABEL[s.status]||s.status}</span>:null;

  return <section className="sc udrop-page ud">
    <div className="ud-scroll">
    <div className="ud-head">
      <div className="ud-title">
        <h1>Universal Drop</h1>
        <p>Receive files from any device with a browser. Senders need no account and no dumpbox install.</p>
      </div>
      <div className="ud-actions">
        <button className="btn" onClick={()=>retry()} aria-label="Refresh" title="Refresh"><RefreshCw/></button>
        <button className="btn primary" onClick={openCreate} aria-label={newBtnLabel} disabled={!enabled||busy==="create"||!!error} title={enabled?"":"Universal Drop is disabled by the administrator"}><Plus/><span className="ud-long">New receiving link</span><span className="ud-short">New link</span></button>
      </div>
    </div>

    <div className={"ud-status "+status.tone} role={error?"alert":"status"}>
      <StatusIcon className="ud-status-ico"/>
      <div className="ud-status-body"><strong>{status.title}</strong><span>{status.body}</span></div>
      <div className="ud-status-side">
        {error
          ?<button className="btn sm" onClick={()=>retry()}><RefreshCw/>Retry</button>
          :data?<span>{fmt(data.storage.usedBytes)} of {fmt(data.storage.quotaBytes)} used</span>:null}
      </div>
    </div>

      {sessions.length>0&&<>
        <div className="ud-tabs" role="group" aria-label="Receiving links">
          {sessions.map(s=><button key={s.id} type="button" className={"ud-tab"+(s.id===selected?" on":"")+(s.status!=="active"?" closed":"")} aria-pressed={s.id===selected} onClick={()=>openSession(s.id)}>
            <span className="ud-tab-name" title={sessionName(s)}>{sessionName(s)}</span>{tabState(s)}
          </button>)}
        </div>
        <button type="button" className="ud-select ud-panel" onClick={()=>setPicker(true)} aria-haspopup="dialog">
          <span className="ud-tab-name">{session?sessionName(session):"Select a receiving link"}</span>
          {session&&session.pendingCount>0&&<span className="ud-count">{session.pendingCount}</span>}
          <ChevronDown/>
        </button>
      </>}

      {loading&&!data&&<div className="ud-panel ud-empty"><div className="muted">Loading receiving links…</div></div>}
      {!loading&&data&&sessions.length===0&&<div className="ud-panel ud-empty">
        <div className="eicon"><QrCode/></div>
        <h2>No receiving links</h2>
        <p>Create one to give a phone, tablet or computer somewhere to send files.</p>
        {enabled&&<button className="btn primary" onClick={openCreate}><Plus/>New receiving link</button>}
      </div>}
      {sessions.length>0&&!session&&<div className="ud-panel ud-empty">
        <div className="eicon"><QrCode/></div>
        <h2>Select a receiving link</h2>
        <p>Each link is a separate inbox with its own expiry, size limits and transfer history.</p>
      </div>}

      {session&&<>
        <div className="ud-stage">
          <div className="ud-panel ud-hero">
            <div className="ud-hero-main">
              <span className={"ud-badge "+(live?"ok":session.status==="revoked"?"bad":"mute")}>{STATUS_LABEL[session.status]||session.status}</span>
              <h2 title={sessionName(session)}>{sessionName(session)}</h2>
              <p className="ud-meta"><Clock/>{live?"Expires ":"Expired "}{dt(session.expiresAt,true)} · {session.allowMultiple?"Multiple transfers":"One transfer"}</p>

              {live&&session.link&&<div className="ud-linkbox">
                <label htmlFor={"ud-link-"+session.id}>Public receiving link</label>
                <div className="ud-field">
                  <input id={"ud-link-"+session.id} readOnly value={session.link} onFocus={e=>e.target.select()} aria-label="Public receiving link"/>
                  <button type="button" className="btn sm" onClick={()=>copy(session.link)} aria-label="Copy" title="Copy link">{copied?<Check/>:<Copy/>}</button>
                </div>
                <p className="ud-note">Anyone with this link can upload until it expires or is revoked. It does not open your library.</p>
              </div>}
              {live&&!session.link&&<div className="ud-note block" role="status">
                <Lock/>
                <div><strong>No public address is configured.</strong><span>Set the public base URL in Server Admin → Services and point your tunnel at the Universal Drop receiver. Until then this link cannot be opened by other devices.</span></div>
              </div>}
              {!live&&<p className="ud-note">This link no longer accepts files.</p>}

              <div className="ud-actions-row">
                {live&&session.link&&<>
                  <button className="btn primary" onClick={()=>copy(session.link)}>{copied?<Check/>:<Copy/>}{copied?"Copied":"Copy link"}</button>
                  <a className="btn" href={session.link} target="_blank" rel="noopener noreferrer"><ExternalLink/>Open</a>
                </>}
                {live&&<button className="btn danger" onClick={()=>setRevokeFor(session.id)} disabled={busy==="revoke"}><Ban/>Revoke link</button>}
              </div>
            </div>
            {live&&session.link&&<div className="ud-hero-qr">
              <div className="qr-box"><QRCodeSVG value={session.link} size={176} level="M" bgColor="#ffffff" fgColor="#111111" marginSize={2}/></div>
              <div className="qr-hint">Scan with a phone camera to send files</div>
            </div>}
          </div>

          <div className="ud-side">
            <div className="ud-panel ud-card">
              <Ring title="Time remaining" value={expiryShare(session)} label={live?leftBig:"—"} sub={live?leftSmall:""}/>
              <div className="ud-card-cap"><small>{live?"Expires":"Closed"}</small><strong>{live?dt(session.expiresAt,true):STATUS_LABEL[session.status]}</strong></div>
            </div>
            <div className="ud-panel ud-card">
              <Ring title="Received" value={receivedShare} label={fmt(session.receivedBytes)} sub={"of "+fmt(session.maxTotalBytes)}/>
              <div className="ud-card-cap"><small>Received</small><strong>{session.receivedCount} file{session.receivedCount===1?"":"s"}</strong></div>
            </div>
            <div className="ud-panel ud-limits">
              <div><small>Per file</small><strong>{fmt(session.maxFileBytes)}</strong></div>
              <div><small>Session total</small><strong>{fmt(session.maxTotalBytes)}</strong></div>
              <div><small>Transfers</small><strong>{session.allowMultiple?"Multiple":"Single"}</strong></div>
            </div>
          </div>
        </div>

        <div className="ud-panel ud-files">
          <div className="ud-files-head">
            <h3>Incoming files</h3><span className="ud-total">{files.length}</span>
            {pending.length>0&&<button className="btn sm danger-text" onClick={()=>rejectAll(session.id)} disabled={busy==="reject-all"}><Trash2/>Delete all pending</button>}
          </div>
          {files.length===0?<div className="ud-files-empty">
            <div className="eicon"><Inbox/></div>
            <p>No files yet. Anything sent to this link appears here before it reaches your library.</p>
          </div>:<div className="ud-list">
            {files.map(f=>{
              const st=FILE_STATUS[f.status]||["bad","Failed"];
              return <div key={f.id} className="ud-file">
                <span className="ud-file-ico"><KIcon k={kindOf({mime:f.mime,original_name:f.name})}/></span>
                <span className="ud-file-main">
                  <span className="ud-file-name" title={f.name}>{f.name}</span>
                  <span className="ud-file-meta">{f.senderName||"Unknown sender"} · {dt(f.createdAt,true)}</span>
                </span>
                <span className="ud-file-size">{fmt(f.size)}</span>
                <span className={"ud-badge "+st[0]}>{st[1]}</span>
                <span className="ud-file-actions">
                  {f.status==="pending"?<>
                    <button className="btn sm primary" onClick={()=>accept(session.id,f.id)} disabled={busy==="file-"+f.id}><Check/>Accept</button>
                    <button className="btn sm danger-text" onClick={()=>reject(session.id,f.id)} disabled={busy==="file-"+f.id}><Trash2/>Delete</button>
                  </>:f.status==="accepted"?<span className="ud-file-meta">In DUMP</span>:null}
                </span>
              </div>;
            })}
          </div>}
        </div>
      </>}
    </div>

    {picker&&<Modal onClose={()=>setPicker(false)} cls="sc-modal ud-sheet">
      <div className="mhead"><div><h2>Receiving links</h2></div></div>
      <div className="mbody">
        <div className="ud-sheet-list">
          {sessions.map(s=><button key={s.id} type="button" className={"ud-sheet-row"+(s.id===selected?" on":"")+(s.status!=="active"?" closed":"")} aria-pressed={s.id===selected} onClick={()=>openSession(s.id)}>
            <span className="ud-tab-name">{sessionName(s)}</span>
            {s.pendingCount>0?<span className="ud-badge ac">{s.pendingCount} to review</span>:<span className="ud-badge mute">{s.status==="active"?timeLeftText(s.expiresAt):STATUS_LABEL[s.status]||s.status}</span>}
          </button>)}
        </div>
      </div>
    </Modal>}

    {creating&&<Modal onClose={()=>setCreating(false)} cls="sc-modal">
      <div className="mhead">
        <div>
          <h2>New receiving link</h2>
          <p className="muted sc-modal-sub">Anyone with the link can send files until it expires, is revoked, or reaches its limit.</p>
        </div>
      </div>
      <div className="mbody">
      <div className="sc-form">
        <div className="share-section">
          <label htmlFor="ud-label">Name <span className="muted">Optional</span></label>
          <input id="ud-label" className="field" value={form.label} maxLength={80} placeholder="e.g. Photos from Alex" onChange={e=>setForm({...form,label:e.target.value})}/>
        </div>
        <div className="share-section">
          <label htmlFor="ud-expiry">Link expires</label>
          <select id="ud-expiry" className="field" value={form.expiry} onChange={e=>setForm({...form,expiry:e.target.value})}>
            {EXPIRY.map(([v,l])=><option key={v} value={v}>{l}</option>)}
          </select>
        </div>
        <label className="share-toggle">
          <input type="checkbox" checked={form.allowMultiple} onChange={e=>setForm({...form,allowMultiple:e.target.checked})}/>
          <span><strong>Accept multiple transfers</strong><small>When off, the link closes after the first upload.</small></span>
        </label>
        <div className="udrop-limits">
          <div className="share-section">
            <label htmlFor="ud-file">Max file size (GB)</label>
            <input id="ud-file" className="field" type="number" min="0.1" step="0.1" value={form.fileGb} onChange={e=>setForm({...form,fileGb:e.target.value})}/>
            <small className="udrop-hint">Administrator maximum {gbOf(data?.limits.maxFileBytes||0)} GB</small>
          </div>
          <div className="share-section">
            <label htmlFor="ud-total">Max total size (GB)</label>
            <input id="ud-total" className="field" type="number" min="0.1" step="0.1" value={form.totalGb} onChange={e=>setForm({...form,totalGb:e.target.value})}/>
            <small className="udrop-hint">Administrator maximum {gbOf(data?.limits.maxTotalBytes||0)} GB</small>
          </div>
        </div>
      </div>
      {formError&&<div className="udrop-error" role="alert">{formError}</div>}
      </div>
      <div className="mfoot">
        <div className="row end">
          <button className="btn" onClick={()=>setCreating(false)}>Cancel</button>
          <button className="btn primary" onClick={create} disabled={busy==="create"}>{busy==="create"?"Creating…":"Create link"}</button>
        </div>
      </div>
    </Modal>}

    {revokeFor&&<Confirm
      c={{title:"Revoke this link?",body:"Anyone with the link loses access immediately. Pending uploads are rejected; files you already accepted are kept.",label:"Revoke",danger:true,run:()=>revoke(revokeFor)}}
      onClose={()=>setRevokeFor(null)}/>}
  </section>;
}
