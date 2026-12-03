import{useState}from"react";
import{Download}from"lucide-react";
import{KIcon}from"./ui.jsx";

/**
 * HTML5 media preview (video/audio) with an explicit unsupported/failed
 * fallback: instead of a silently broken player, offer the file for download.
 * `kind` is "video" or "audio" and matches the mime category already chosen.
 */
export default function MediaPreview({kind,src,name,onDownload}){
 const[err,setErr]=useState(null);
 if(err){
  return <div className="vaudio">
   <KIcon k={kind}/>
   <p className="muted">Could not play this {kind} in your browser ({err}).</p>
   <button className="btn primary" onClick={onDownload}><Download/>Download</button>
  </div>;
 }
 if(kind==="video"){
  return <video key={src} src={src} controls autoPlay playsInline
   onError={()=>setErr("playback-unsupported")}/>;
 }
 return <div className="vaudio"><KIcon k="audio"/>
  <audio key={src} src={src} controls autoPlay onError={()=>setErr("playback-unsupported")}/>
 </div>;
}
