import React,{useEffect,useRef,useState}from"react";
import{ArrowLeft,CheckCircle2,Eye,EyeOff,Link2,RefreshCw,Server,Wifi,X}from"lucide-react";
import{api}from"./ui.jsx";
import{validateNativeServerUrl}from"./native-server-url.js";

const KEY="dumpbox.native.servers";
function savedServers(){try{const value=JSON.parse(localStorage.getItem(KEY)||"[]");return Array.isArray(value)?value.filter(item=>typeof item==="string").slice(0,10):[]}catch{return[]}}
function rememberServer(url){const values=[url,...savedServers().filter(item=>item!==url)].slice(0,10);try{localStorage.setItem(KEY,JSON.stringify(values))}catch{}return values}
function forgetServer(url){const values=savedServers().filter(item=>item!==url);try{localStorage.setItem(KEY,JSON.stringify(values))}catch{}return values}
export{savedServers,rememberServer,forgetServer};

export default function NativeConnection({connection,onConnected,onState}){
 const[servers,setServers]=useState(savedServers),[address,setAddress]=useState(connection?.server||""),[chosen,setChosen]=useState(""),[username,setUsername]=useState(""),[password,setPassword]=useState(""),[showPassword,setShowPassword]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(""),[connected,setConnected]=useState(!!connection?.connected),[server,setServer]=useState(connection?.server||"");
 const autoTried=useRef("");
 useEffect(()=>{setConnected(!!connection?.connected);setServer(connection?.server||"");if(connection?.server)setAddress(connection.server)},[connection?.connected,connection?.server]);
 async function doConnect(rawUrl){setError("");setBusy(true);try{const normalized=validateNativeServerUrl(rawUrl);const result=await api("/dumpbox/api/native/connect",{json:{serverUrl:normalized}});setServers(rememberServer(normalized));const state=await api("/dumpbox/api/native/state");setServer(result.data?.server||normalized);setAddress(result.data?.server||normalized);setConnected(true);onState?.(state.data);if(state.data?.authenticated)onConnected?.()}catch(reason){setError(reason.message||"Could not connect to this server.")}finally{setBusy(false)}}
 async function connect(event){event.preventDefault();return doConnect(address)}
 // Reconnect to the remembered server automatically. This only establishes
 // the connection; the server still decides whether the session is valid.
 useEffect(()=>{
  if(connected||busy)return;
  const remembered=connection?.server||"";
  if(!remembered||autoTried.current===remembered)return;
  autoTried.current=remembered;
  doConnect(remembered);
 },[connected,connection?.server]);
 async function login(event){event.preventDefault();setError("");setBusy(true);try{await api("/dumpbox/api/native/login",{json:{username,password,deviceName:"dumpbox native client"}});setPassword("");onConnected?.()}catch(reason){setPassword("");setError(reason.message||"Sign-in failed. Check your credentials and connection.")}finally{setBusy(false)}}
 async function disconnect(){setError("");setBusy(true);try{await api("/dumpbox/api/native/disconnect",{method:"POST"})}catch(reason){setError(reason.message||"Could not disconnect cleanly.")}finally{setConnected(false);setServer("");setAddress("");autoTried.current="";onState?.({connected:false,authenticated:false,server:null,user:null});setBusy(false)}}
 return <main className="auth native-connect-page"><section className="auth-box native-connect-card">
  <div className="auth-logo"><span className="native-connect-mark"><Server/></span><span>dumpbox</span></div>
  {connected?<>
   <div className="native-connect-status"><CheckCircle2/><span><b>Server verified</b><small>{server}</small></span></div>
   <h1>Sign in</h1><p className="muted">Use your existing dumpbox account. Your password is used only to sign in.</p>
   <form onSubmit={login}>
    <label>Username<input autoComplete="username" autoFocus value={username} onChange={event=>setUsername(event.target.value)}/></label>
    <label>Password<div className="auth-password"><input className="auth-password-input" type={showPassword?"text":"password"} autoComplete="current-password" value={password} onChange={event=>setPassword(event.target.value)}/><button className="auth-password-toggle" type="button" aria-label={showPassword?"Hide password":"Show password"} aria-pressed={showPassword} onClick={()=>setShowPassword(value=>!value)}>{showPassword?<EyeOff aria-hidden="true"/>:<Eye aria-hidden="true"/>}</button></div></label>
    {error&&<div className="err" role="alert">{error}</div>}
    <button className="btn primary wide" disabled={busy||!username||!password}>{busy?"Signing in…":"Sign in"}</button>
   </form>
   <div className="native-connect-actions"><button className="btn" disabled={busy} onClick={disconnect}><ArrowLeft/>Switch server</button><button className="icon" aria-label="Disconnect" title="Disconnect" disabled={busy} onClick={disconnect}><X/></button></div>
  </>:<>
   <h1>Connect to your server</h1><p className="muted">Enter the address of your dumpbox server. Local network HTTP is supported; remote servers must use HTTPS.</p>
   <form onSubmit={connect}>
    <label>Server address<div className="native-address"><Link2/><input autoComplete="url" autoFocus placeholder="https://dumpbox.example.com" value={address} onChange={event=>setAddress(event.target.value)}/></div></label>
    {servers.length>0&&<label>Recent servers<div className="native-address-row"><select value={chosen} onChange={event=>{setChosen(event.target.value);if(event.target.value)setAddress(event.target.value)}}><option value="">Choose a saved address</option>{servers.map(value=><option key={value} value={value}>{value}</option>)}</select><button className="icon" type="button" aria-label="Forget this saved server" title="Forget this saved server" disabled={busy||!chosen} onClick={()=>{setServers(forgetServer(chosen));if(address===chosen)setAddress("");setChosen("")}}><X/></button></div></label>}
    {error&&<div className="err" role="alert">{error}</div>}
    <button className="btn primary wide" disabled={busy||!address.trim()}>{busy?<><RefreshCw className="spin"/>Checking server…</>:<><Wifi/>Connect</>}</button>
   </form>
   <p className="native-connect-foot">Server addresses stay on this device. Passwords and session tokens are never saved in browser storage.</p>
  </>}
 </section></main>;
}
