import React,{useEffect,useRef,useState} from "react";
import {QRCodeCanvas} from "qrcode.react";
import {Upload,Copy,Check,Wifi,Link2,Users,X,Send,MonitorUp,Download,CheckCircle,XCircle,History,Trash2} from "lucide-react";
import {nativeServerPublicUrl} from "./native-server-url.js";

const CHUNK=64*1024;
const MAX_BUFFER=4*1024*1024;
const SESSION_KEY="dumpbox-localdrop-session";
const peerAuthorization=token=>token?`LocalDrop ${token}`:"";

function makeId(){
  return crypto.randomUUID?.()||Math.random().toString(36).slice(2)+Date.now();
}

function waitDrain(dc){
  if(dc.bufferedAmount<=MAX_BUFFER)return Promise.resolve();
  return new Promise(resolve=>{
    const check=()=>{
      if(dc.readyState!=="open"){
        dc.removeEventListener("bufferedamountlow",check);
        resolve();
        return;
      }
      if(dc.bufferedAmount<=1024*1024){
        dc.removeEventListener("bufferedamountlow",check);
        resolve();
      }
    };
    dc.bufferedAmountLowThreshold=1024*1024;
    dc.addEventListener("bufferedamountlow",check);
    setTimeout(check,100);
  });
}

function loadHistory(){
  try{return JSON.parse(localStorage.getItem("dumpbox-localdrop-history")||"[]")}catch{return []}
}

function saveHistoryItem(item){
  try{
    const old=loadHistory();
    localStorage.setItem(
      "dumpbox-localdrop-history",
      JSON.stringify([item,...old].slice(0,100))
    );
  }catch{}
}

export default function LocalDrop({embedded=false}){
  const [mode,setMode]=useState(null);
  const [code,setCode]=useState("");
  const [joinCode,setJoinCode]=useState("");
  const [status,setStatus]=useState("idle");
  const [error,setError]=useState("");
  const [files,setFiles]=useState([]);
  const [progress,setProgress]=useState({});
  const [copied,setCopied]=useState(false);
  const [peerName,setPeerName]=useState("");
  const [incoming,setIncoming]=useState(null);
  const [received,setReceived]=useState([]);
  const [history,setHistory]=useState(loadHistory);

  const roomRef=useRef(null);
  const peerIdRef=useRef(makeId());
  const peerTokenRef=useRef(null);
  const savedSessionRef=useRef(null);
  const pcRef=useRef(null);
  const dcRef=useRef(null);
  const timerRef=useRef(null);
  const cursorRef=useRef(0);
  const receiveRef=useRef({});
  const pendingIceRef=useRef([]);
  const remotePeerRef=useRef(null);
  const mountedRef=useRef(true);
  const sendingRef=useRef(false);
  const selectedFilesRef=useRef([]);
  const activeTransferRef=useRef(null);

  useEffect(()=>{
    selectedFilesRef.current=files;
  },[files]);

  useEffect(()=>{
    try{savedSessionRef.current=JSON.parse(sessionStorage.getItem(SESSION_KEY)||"null")}catch{savedSessionRef.current=null}
    const saved=savedSessionRef.current;
    if(!saved?.code||!saved?.peerToken||!saved?.role)return;
    let cancelled=false;
    (async()=>{
      try{
        const response=await fetch("/dumpbox/api/local/join",{
          method:"POST",
          headers:{"Content-Type":"application/json",Authorization:peerAuthorization(saved.peerToken)},
          credentials:"same-origin",
          body:JSON.stringify({code:saved.code,peerId:saved.peerId||peerIdRef.current})
        });
        const result=await response.json();
        if(!response.ok||cancelled)return;
        peerTokenRef.current=result.peerToken;
        peerIdRef.current=result.peerId;
        roomRef.current=result.code;
        cursorRef.current=0;
        setCode(result.code);
        setJoinCode(result.code);
        setMode(result.role);
        setStatus(result.role==="host"?"waiting":"connecting");
        sessionStorage.setItem(SESSION_KEY,JSON.stringify({code:result.code,peerToken:result.peerToken,role:result.role,peerId:result.peerId}));
        if(result.role==="guest")await setupPC(false,result.hostPeerId);
      }catch{}
    })();
    return()=>{cancelled=true};
  },[]);

  useEffect(()=>()=>{mountedRef.current=false;stop()},[]);

  function addHistory(item){
    const entry={
      id:makeId(),
      timestamp:new Date().toISOString(),
      ...item
    };
    setHistory(h=>[entry,...h].slice(0,100));
    saveHistoryItem(entry);
  }

  function clearHistory(){
    localStorage.removeItem("dumpbox-localdrop-history");
    setHistory([]);
  }

  function stop(){
    clearInterval(timerRef.current);
    timerRef.current=null;
    try{dcRef.current?.close()}catch{}
    try{pcRef.current?.close()}catch{}
    dcRef.current=null;
    pcRef.current=null;
    roomRef.current=null;
    remotePeerRef.current=null;
    pendingIceRef.current=[];
    sendingRef.current=false;
    activeTransferRef.current=null;
    selectedFilesRef.current=[];
  }

  async function leave(){
    try{
      if(roomRef.current){
        await fetch("/dumpbox/api/local/leave",{
          method:"POST",
          headers:{"Content-Type":"application/json",Authorization:peerAuthorization(peerTokenRef.current)},
          credentials:"same-origin",
          body:JSON.stringify({
            code:roomRef.current,
            peerId:peerIdRef.current
          })
        });
      }
    }catch{}

    stop();
    peerTokenRef.current=null;
    savedSessionRef.current=null;
    try{sessionStorage.removeItem(SESSION_KEY)}catch{}
    setMode(null);
    setCode("");
    setJoinCode("");
    setStatus("idle");
    setPeerName("");
    setFiles([]);
    setProgress({});
    setIncoming(null);
    setReceived([]);
    setError("");
  }

  async function signal(type,data,to){
    if(!roomRef.current||!to)return;
    try{
      await fetch("/dumpbox/api/local/signal",{
        method:"POST",
        headers:{"Content-Type":"application/json",Authorization:peerAuthorization(peerTokenRef.current)},
        credentials:"same-origin",
        body:JSON.stringify({
          code:roomRef.current,
          peerId:peerIdRef.current,
          to,type,data
        })
      });
    }catch{}
  }

  async function flushIce(){
    const pc=pcRef.current;
    if(!pc||!pc.remoteDescription||!pendingIceRef.current.length)return;

    const list=[...pendingIceRef.current];
    pendingIceRef.current=[];

    for(const candidate of list){
      try{await pc.addIceCandidate(candidate)}catch{}
    }
  }

  function setupDataChannel(dc){
    dc.binaryType="arraybuffer";

    dc.onopen=()=>{
      setStatus("connected");
      dc.send(JSON.stringify({
        type:"hello",
        name:navigator.userAgent.includes("Mobile")?"Mobile device":"Device"
      }));
    };

    dc.onclose=()=>{
      if(mountedRef.current)setStatus("disconnected");
    };

    dc.onerror=()=>{
      if(mountedRef.current)setError("The device connection encountered an error.");
    };

    dc.onmessage=async e=>{
      if(typeof e.data==="string"){
        let msg;
        try{msg=JSON.parse(e.data)}catch{return}

        if(msg.type==="hello"){
          setPeerName(msg.name||"Device");
          return;
        }

        if(msg.type==="transfer-request"){
          if(sendingRef.current)return;

          setIncoming({
            id:msg.id,
            files:msg.files||[],
            from:msg.from||"Device"
          });
          return;
        }

        if(msg.type==="transfer-response"){
          const active=activeTransferRef.current;

          if(!active||msg.id!==active.id)return;

          if(msg.accepted){
            const approved=(msg.files||[]).filter(f=>
              active.metadata.some(m=>m.id===f.id)
            );

            if(!approved.length){
              setError("The other device accepted the transfer, but no files were approved.");
              activeTransferRef.current=null;
              return;
            }

            setProgress(p=>{
              const next={...p};
              approved.forEach(f=>{
                next[f.id]={
                  name:f.name,
                  size:f.size,
                  done:0,
                  status:"sending"
                };
              });
              return next;
            });

            actuallySendFiles(approved,active.files,active.id);
          }else{
            setError("The other device rejected the transfer.");

            setProgress(p=>{
              const next={...p};
              active.metadata.forEach(f=>{
                next[f.id]={
                  ...(next[f.id]||{}),
                  name:f.name,
                  size:f.size,
                  done:0,
                  status:"rejected"
                };
              });
              return next;
            });

            addHistory({
              direction:"sent",
              status:"rejected",
              files:active.metadata.map(f=>f.name)
            });

            activeTransferRef.current=null;
          }

          return;
        }

        if(msg.type==="file-start"){
          receiveRef.current[msg.id]={
            id:msg.id,
            name:msg.name,
            size:Number(msg.size)||0,
            mime:msg.mime||"application/octet-stream",
            chunks:[],
            received:0
          };

          setProgress(p=>({
            ...p,
            [msg.id]:{
              name:msg.name,
              size:Number(msg.size)||0,
              done:0,
              status:"receiving"
            }
          }));
          return;
        }

        if(msg.type==="file-end"){
          const f=receiveRef.current[msg.id];
          if(!f)return;

          const blob=new Blob(f.chunks,{type:f.mime});
          const url=URL.createObjectURL(blob);

          setReceived(r=>[...r,{
            id:f.id,
            name:f.name,
            size:f.size,
            mime:f.mime,
            url,
            blob
          }]);

          setProgress(p=>({
            ...p,
            [msg.id]:{
              ...p[msg.id],
              done:f.size,
              status:"ready"
            }
          }));

          addHistory({
            direction:"received",
            status:"ready",
            files:[f.name]
          });

          delete receiveRef.current[msg.id];
        }

        return;
      }

      const keys=Object.keys(receiveRef.current);
      if(!keys.length)return;

      // Transfers are serialized, so the newest active file is the one
      // whose binary chunks belong to this DataChannel message.
      const id=keys[keys.length-1];
      const f=receiveRef.current[id];
      if(!f)return;

      const buf=e.data instanceof ArrayBuffer
        ?e.data
        :await e.data.arrayBuffer();

      f.chunks.push(buf);
      f.received+=buf.byteLength;

      setProgress(p=>({
        ...p,
        [id]:{
          ...p[id],
          done:f.received
        }
      }));
    };
  }

  async function setupPC(isHost,otherPeer){
    try{pcRef.current?.close()}catch{}

    remotePeerRef.current=otherPeer;

    const pc=new RTCPeerConnection({
      iceServers:[
        {urls:"stun:stun.l.google.com:19302"}
      ]
    });

    pcRef.current=pc;

    pc.onicecandidate=e=>{
      if(e.candidate)signal("ice",e.candidate,otherPeer);
    };

    pc.onconnectionstatechange=()=>{
      const s=pc.connectionState;

      if(s==="connected"){
        setStatus("connected");
      }

      if(s==="failed"){
        setStatus("disconnected");
        setError("Connection failed. Leave the room and try again.");
      }

      if(s==="disconnected"){
        setStatus("disconnected");
      }

      if(s==="closed"){
        setStatus("disconnected");
      }
    };

    if(isHost){
      const dc=pc.createDataChannel("dumpbox-localdrop",{ordered:true});
      dcRef.current=dc;
      setupDataChannel(dc);

      const offer=await pc.createOffer();
      await pc.setLocalDescription(offer);

      await signal("offer",pc.localDescription,otherPeer);
    }else{
      pc.ondatachannel=e=>{
        dcRef.current=e.channel;
        setupDataChannel(e.channel);
      };
    }

    return pc;
  }

  useEffect(()=>{
    if(!roomRef.current||status==="idle")return;

    timerRef.current=setInterval(async()=>{
      try{
        const room=roomRef.current;
        if(!room)return;

        const r=await fetch(
          `/dumpbox/api/local/poll?code=${encodeURIComponent(room)}&peerId=${encodeURIComponent(peerIdRef.current)}&since=${cursorRef.current}`,
          {credentials:"same-origin",headers:{Authorization:peerAuthorization(peerTokenRef.current)}}
        );

        if(!r.ok)return;

        const j=await r.json();
        cursorRef.current=j.next||cursorRef.current;

        for(const m of j.messages||[]){
          if(m.type==="peer-joined"&&mode==="host"){
            await setupPC(true,m.peerId);
          }

          if(m.type==="offer"&&mode==="join"){
            const pc=pcRef.current||await setupPC(false,m.peerId);

            remotePeerRef.current=m.peerId;

            await pc.setRemoteDescription(m.data);
            await flushIce();

            const answer=await pc.createAnswer();
            await pc.setLocalDescription(answer);

            await signal("answer",pc.localDescription,m.peerId);
          }

          if(m.type==="answer"&&mode==="host"){
            const pc=pcRef.current;

            if(pc&&!pc.currentRemoteDescription){
              await pc.setRemoteDescription(m.data);
              await flushIce();
            }
          }

          if(m.type==="ice"&&pcRef.current){
            const pc=pcRef.current;

            try{
              if(pc.remoteDescription){
                await pc.addIceCandidate(m.data);
              }else{
                pendingIceRef.current.push(m.data);
              }
            }catch{}
          }

          if(m.type==="peer-left"){
            setStatus("disconnected");
            setPeerName("");
          }
        }
      }catch{}
    },500);

    return()=>clearInterval(timerRef.current);
  },[mode,status]);

  async function createRoom(){
    setError("");

    try{
      const r=await fetch("/dumpbox/api/local/create",{
        method:"POST",
        headers:{"Content-Type":"application/json"},
        credentials:"same-origin",
        body:JSON.stringify({peerId:peerIdRef.current})
      });

      const j=await r.json();

      if(!r.ok)throw new Error(j.error||"Could not create room");

      roomRef.current=j.code;
      peerTokenRef.current=j.peerToken;
      savedSessionRef.current={code:j.code,peerToken:j.peerToken,role:j.role,peerId:j.peerId};
      peerIdRef.current=j.peerId;
      sessionStorage.setItem(SESSION_KEY,JSON.stringify(savedSessionRef.current));
      cursorRef.current=0;

      setCode(j.code);
      setMode("host");
      setStatus("waiting");
    }catch(e){
      setError(e.message);
    }
  }

  async function joinRoom(){
    setError("");

    const c=joinCode.trim().toUpperCase();

    if(!/^[A-Z0-9]{6}$/.test(c)){
      setError("Enter the 6-character code.");
      return;
    }

    try{
      const r=await fetch("/dumpbox/api/local/join",{
        method:"POST",
        headers:{"Content-Type":"application/json",...(peerTokenRef.current?{Authorization:peerAuthorization(peerTokenRef.current)}:{})},
        credentials:"same-origin",
        body:JSON.stringify({
          code:c,
          peerId:peerIdRef.current
        })
      });

      const j=await r.json();

      if(!r.ok)throw new Error(j.error||"Could not join room");

      roomRef.current=c;
      peerTokenRef.current=j.peerToken;
      peerIdRef.current=j.peerId;
      savedSessionRef.current={code:c,peerToken:j.peerToken,role:j.role,peerId:j.peerId};
      sessionStorage.setItem(SESSION_KEY,JSON.stringify(savedSessionRef.current));
      cursorRef.current=0;

      setCode(c);
      setMode("join");
      setStatus("connecting");

      await setupPC(false,j.hostPeerId);
    }catch(e){
      setError(e.message);
    }
  }

  async function requestTransfer(){
    const dc=dcRef.current;
    const selected=selectedFilesRef.current;

    setError("");

    if(!dc||dc.readyState!=="open"){
      setError("Device is not connected.");
      return;
    }

    if(!selected.length){
      setError("Select at least one file.");
      return;
    }

    if(sendingRef.current||activeTransferRef.current){
      setError("A transfer is already in progress.");
      return;
    }

    const transferId=makeId();

    const metadata=selected.map(file=>({
      id:makeId(),
      name:file.name,
      size:file.size,
      mime:file.type||"application/octet-stream"
    }));

    activeTransferRef.current={
      id:transferId,
      files:[...selected],
      metadata
    };

    setProgress(()=>{
      const next={};
      metadata.forEach(f=>{
        next[f.id]={
          name:f.name,
          size:f.size,
          done:0,
          status:"waiting"
        };
      });
      return next;
    });

    try{
      dc.send(JSON.stringify({
        type:"transfer-request",
        id:transferId,
        from:navigator.userAgent.includes("Mobile")?"Mobile device":"Device",
        files:metadata
      }));
    }catch(e){
      activeTransferRef.current=null;
      setError("Could not request the transfer: "+e.message);
    }
  }

  async function actuallySendFiles(metadata,sourceFiles,transferId){
    const dc=dcRef.current;

    if(!dc||dc.readyState!=="open"){
      setError("Connection lost before sending.");
      sendingRef.current=false;
      activeTransferRef.current=null;
      return;
    }

    if(sendingRef.current)return;

    sendingRef.current=true;

    try{
      for(let i=0;i<metadata.length;i++){
        const meta=metadata[i];
        const file=sourceFiles.find(f=>
          f.name===meta.name &&
          f.size===Number(meta.size)
        )||sourceFiles[i];

        if(!file)throw new Error("Could not find selected file: "+meta.name);

        if(dc.readyState!=="open"){
          throw new Error("Connection lost during transfer.");
        }

        dc.send(JSON.stringify({
          type:"file-start",
          id:meta.id,
          name:file.name,
          size:file.size,
          mime:file.type||"application/octet-stream"
        }));

        let offset=0;

        while(offset<file.size){
          if(dc.readyState!=="open"){
            throw new Error("Connection lost during transfer.");
          }

          const chunk=await file
            .slice(offset,Math.min(offset+32*1024,file.size))
            .arrayBuffer();

          // Explicit backpressure. Never let the DataChannel queue grow
          // indefinitely, which was causing the previous transfer to stall.
          while(dc.readyState==="open"&&dc.bufferedAmount>1024*1024){
            await new Promise(resolve=>{
              let done=false;

              const finish=()=>{
                if(done)return;
                done=true;
                dc.removeEventListener("bufferedamountlow",finish);
                clearTimeout(timer);
                resolve();
              };

              const timer=setTimeout(finish,100);

              dc.bufferedAmountLowThreshold=512*1024;
              dc.addEventListener("bufferedamountlow",finish);
            });
          }

          if(dc.readyState!=="open"){
            throw new Error("Connection lost during transfer.");
          }

          dc.send(chunk);
          offset+=chunk.byteLength;

          setProgress(p=>({
            ...p,
            [meta.id]:{
              ...p[meta.id],
              done:offset,
              status:"sending"
            }
          }));

          await new Promise(resolve=>setTimeout(resolve,0));
        }

        // Make sure all queued binary data is below the threshold before
        // marking the file complete.
        while(dc.readyState==="open"&&dc.bufferedAmount>512*1024){
          await new Promise(resolve=>setTimeout(resolve,25));
        }

        if(dc.readyState!=="open"){
          throw new Error("Connection lost before file completion.");
        }

        dc.send(JSON.stringify({
          type:"file-end",
          id:meta.id
        }));

        setProgress(p=>({
          ...p,
          [meta.id]:{
            ...p[meta.id],
            done:file.size,
            status:"done"
          }
        }));
      }

      addHistory({
        direction:"sent",
        status:"complete",
        files:metadata.map(f=>f.name)
      });

      setFiles([]);
      selectedFilesRef.current=[];
      activeTransferRef.current=null;
    }catch(e){
      setError(e.message);

      setProgress(p=>{
        const next={...p};
        metadata.forEach(f=>{
          if(next[f.id])next[f.id]={...next[f.id],status:"failed"};
        });
        return next;
      });

      addHistory({
        direction:"sent",
        status:"failed",
        files:metadata.map(f=>f.name)
      });

      activeTransferRef.current=null;
    }finally{
      sendingRef.current=false;
    }
  }

  function acceptTransfer(){
    const dc=dcRef.current;
    const req=incoming;

    if(!dc||dc.readyState!=="open"||!req)return;

    dc.send(JSON.stringify({
      type:"transfer-response",
      id:req.id,
      accepted:true,
      files:req.files
    }));

    setIncoming(null);
  }

  function rejectTransfer(){
    const dc=dcRef.current;
    const req=incoming;

    if(dc?.readyState==="open"&&req){
      dc.send(JSON.stringify({
        type:"transfer-response",
        id:req.id,
        accepted:false,
        files:req.files
      }));
    }

    addHistory({
      direction:"received",
      status:"rejected",
      files:(req?.files||[]).map(f=>f.name)
    });

    setIncoming(null);
  }

  function downloadReceived(item){
    const a=document.createElement("a");
    a.href=item.url;
    a.download=item.name;
    document.body.appendChild(a);
    a.click();
    a.remove();

    addHistory({
      direction:"received",
      status:"saved",
      files:[item.name]
    });
  }

  function removeReceived(id){
    setReceived(list=>{
      const item=list.find(x=>x.id===id);
      if(item?.url)URL.revokeObjectURL(item.url);
      return list.filter(x=>x.id!==id);
    });
  }

  function formatSize(size){
    if(size<1024)return `${size} B`;
    if(size<1024*1024)return `${(size/1024).toFixed(1)} KB`;
    if(size<1024*1024*1024)return `${(size/1024/1024).toFixed(1)} MB`;
    return `${(size/1024/1024/1024).toFixed(2)} GB`;
  }

  const joinUrl=window.__DUMPBOX_NATIVE__
    ?nativeServerPublicUrl(`?join=${encodeURIComponent(code)}`)
    :`${location.origin}/local?join=${encodeURIComponent(code)}`;

  useEffect(()=>{
    const q=new URLSearchParams(location.search).get("join");
    if(q)setJoinCode(q.toUpperCase().slice(0,6));
  },[]);

  if(!mode){
    return <div className={embedded?"localdrop-page localdrop-embedded":"localdrop-page"}>
      <div className="localdrop-card">
        <div className="localdrop-icon"><Wifi/></div>
        <h1>LocalDrop</h1>
        <p className="muted">Send files directly between your devices.</p>

        {error&&<div className="localdrop-error"><X/> {error}</div>}

        <button className="btn primary localdrop-mainbtn" onClick={createRoom}>
          <MonitorUp/> Create transfer room
        </button>

        <div className="localdrop-divider"><span>or join a device</span></div>

        <div className="localdrop-join">
          <input
            value={joinCode}
            onChange={e=>setJoinCode(e.target.value.toUpperCase().slice(0,6))}
            placeholder="6-character code"
            maxLength={6}
          />
          <button className="btn" onClick={joinRoom}>
            <Link2/> Join
          </button>
        </div>

        <div className="localdrop-note">
          <Wifi/> Files travel directly between the two browsers. dumpbox only coordinates the connection.
        </div>

        {history.length>0&&(
          <div className="localdrop-history-mini">
            <History/>
            <span>{history.length} transfer{history.length===1?"":"s"} recorded on this device</span>
          </div>
        )}
      </div>
    </div>;
  }

  return <div className={embedded?"localdrop-page localdrop-embedded":"localdrop-page"}>
    <div className="localdrop-card localdrop-room">
      <div className="localdrop-top">
        <div>
          <div className="localdrop-kicker"><Wifi/> dumpbox · LOCALDROP</div>
          <h1>{status==="connected"?"Device connected":"Transfer room"}</h1>
        </div>
        <button className="icon" aria-label="Leave room" onClick={leave}><X/></button>
      </div>

      <div className={"localdrop-status "+status}>
        <span className="status-dot"/>
        {status==="waiting"?"Waiting for another device…":
         status==="connecting"?"Connecting…":
         status==="connected"?`Connected to ${peerName||"device"}`:
         "Disconnected"}
      </div>

      {status!=="connected"&&(
        <>
          <div className="localdrop-code">{code}</div>
          <div className="localdrop-code-label">Enter this code on the other device</div>

          <div className="localdrop-qr">
            <QRCodeCanvas value={joinUrl} size={180} bgColor="#fff" fgColor="#000" level="M"/>
          </div>

          <button className="btn" onClick={async()=>{
            try{
              await navigator.clipboard.writeText(code);
              setCopied(true);
              setTimeout(()=>setCopied(false),1500);
            }catch{}
          }}>
            {copied?<Check/>:<Copy/>}
            {copied?"Copied":"Copy code"}
          </button>
        </>
      )}

      {status==="connected"&&(
        <div className="localdrop-transfer">

          {incoming&&(
            <div className="localdrop-incoming">
              <div className="localdrop-incoming-icon"><Download/></div>
              <h2>Incoming transfer</h2>
              <p><strong>{incoming.from}</strong> wants to send:</p>

              <div className="localdrop-incoming-files">
                {incoming.files.map(f=>(
                  <div className="localdrop-file" key={f.id}>
                    <span>{f.name}</span>
                    <small>{formatSize(f.size)}</small>
                  </div>
                ))}
              </div>

              <div className="localdrop-incoming-actions">
                <button className="btn" onClick={rejectTransfer}>
                  <XCircle/> Reject
                </button>
                <button className="btn primary" onClick={acceptTransfer}>
                  <CheckCircle/> Accept
                </button>
              </div>
            </div>
          )}

          <label className="localdrop-drop">
            <Upload/>
            <strong>Select files to send</strong>
            <span>or drag files here</span>
            <input
              type="file"
              multiple
              hidden
              onChange={e=>setFiles([...e.target.files])}
            />
          </label>

          {files.length>0&&(
            <div className="localdrop-selected">
              {files.map((f,i)=>(
                <div key={i} className="localdrop-file">
                  <span>{f.name}</span>
                  <small>{formatSize(f.size)}</small>
                </div>
              ))}

              <button
                className="btn primary"
                onClick={requestTransfer}
                disabled={sendingRef.current}
              >
                <Send/> Request to send {files.length} file{files.length===1?"":"s"}
              </button>
            </div>
          )}

          {received.length>0&&(
            <div className="localdrop-received">
              <div className="localdrop-section-title">
                <div>
                  <CheckCircle/>
                  <strong>Received files</strong>
                </div>
              </div>

              {received.map(item=>(
                <div className="localdrop-received-row" key={item.id}>
                  <div>
                    <strong>{item.name}</strong>
                    <small>{formatSize(item.size)} · Ready to save</small>
                  </div>

                  <div className="localdrop-received-actions">
                    <button className="btn primary" onClick={()=>downloadReceived(item)}>
                      <Download/> Save
                    </button>
                    <button className="icon" aria-label={`Remove received file ${item.name || item.id}`} onClick={()=>removeReceived(item.id)}>
                      <Trash2/>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {Object.entries(progress).length>0&&(
            <div className="localdrop-progress">
              <div className="localdrop-section-title">
                <div>
                  <Upload/>
                  <strong>Transfers</strong>
                </div>
              </div>

              {Object.entries(progress).map(([id,p])=>{
                const pct=p.size?Math.min(100,(p.done/p.size)*100):0;

                return <div key={id} className="ld-progress-row">
                  <div>
                    <span>{p.name}</span>
                    <small>
                      {p.status==="done"?"Complete":
                       p.status==="ready"?"Ready to save":
                       p.status==="waiting"?"Waiting for approval…":
                       p.status==="rejected"?"Rejected":
                       p.status==="failed"?"Failed":
                       `${Math.round(pct)}%`}
                    </small>
                  </div>

                  <div className="ld-bar">
                    <i style={{width:`${pct}%`}}/>
                  </div>
                </div>;
              })}
            </div>
          )}

          {history.length>0&&(
            <div className="localdrop-history">
              <div className="localdrop-section-title">
                <div>
                  <History/>
                  <strong>Transfer history</strong>
                </div>

                <button className="btn" onClick={clearHistory}>
                  Clear
                </button>
              </div>

              {history.slice(0,10).map(item=>(
                <div className="localdrop-history-row" key={item.id}>
                  <span>
                    {item.direction==="sent"?"↑":"↓"}
                  </span>
                  <div>
                    <strong>{item.files?.join(", ")||"Transfer"}</strong>
                    <small>
                      {item.direction==="sent"?"Sent":"Received"} · {item.status}
                    </small>
                  </div>
                  <time>{new Date(item.timestamp).toLocaleString()}</time>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {error&&<div className="localdrop-error"><X/> {error}</div>}

      <div className="localdrop-note">
        <Users/> This temporary transfer room expires automatically.
      </div>
    </div>
  </div>;
}
