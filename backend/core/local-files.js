const fs = require('fs');
const path = require('path');
const { folderExistsForUser, ensureFolderTreeForUser } = require('./db');
const { createManagedFileStore } = require('./managed-file-store');
const { assertUserQuota, reserveUserQuota, consumeQuotaReservation, releaseQuotaReservation } = require('./quota');
const { parseLocalImportMaxGb, parseLocalRootSpecs } = require('./local-files-config');

module.exports = function localFilesDomain({
  app,
  db,
  admin,
  ROOT,
  ACTIVE,
  DUMP_FOLDER,
  cleanFolderPath,
  folderExists,
  ensureFolderTree,
  uniqueStoredName,
  audit = null
}) {
const managedFiles=createManagedFileStore({activeRoot:ACTIVE});
/* ================= LOCAL FILES (import from approved server directories) =================
   The browser never sends a filesystem path. It sends a root id (r0, r1, ...) that the server
   itself defined, plus a path RELATIVE to that root. Every request is re-resolved with
   realpath() and must stay inside the root, so ../ and symlinks cannot escape. Files are COPIED
   into DumpBox storage; shares never depend on the original location.
   Configure extra roots with DUMPBOX_LOCAL_ROOTS="Downloads=/absolute/path"
   Limit with DUMPBOX_LOCAL_IMPORT_MAX_GB (default 5). Owner/admin only. */
const httpErr=(status,message)=>Object.assign(new Error(message),{status});
const LOCAL_MAX_BYTES=parseLocalImportMaxGb()*1024*1024*1024;
const LOCAL_LIST_LIMIT=1000;
const LOCAL_DESCRIPTOR_PATHS=process.platform==='linux'&&fs.existsSync('/proc/self/fd');
const LOCAL_MIME={'.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.gif':'image/gif','.webp':'image/webp','.svg':'image/svg+xml','.pdf':'application/pdf','.txt':'text/plain','.md':'text/markdown','.csv':'text/csv','.json':'application/json','.zip':'application/zip','.mp4':'video/mp4','.mkv':'video/x-matroska','.webm':'video/webm','.mov':'video/quicktime','.mp3':'audio/mpeg','.wav':'audio/wav','.flac':'audio/flac','.ogg':'audio/ogg','.doc':'application/msword','.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document','.xls':'application/vnd.ms-excel','.xlsx':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','.ppt':'application/vnd.ms-powerpoint','.pptx':'application/vnd.openxmlformats-officedocument.presentationml.presentation'};
const LOCAL_ROOTS=(()=>{
 const defaults=path.join(ROOT,'local-files');
 try{fs.mkdirSync(defaults,{recursive:true})}catch(e){}
 const specs=[{name:'DumpBox local-files',dir:defaults},...parseLocalRootSpecs()];
 const out=[];
 for(const sp of specs){
  try{
   if(!path.isAbsolute(sp.dir))continue;
   const real=fs.realpathSync(sp.dir);
   if(real===path.parse(real).root){console.warn('Local root refused (filesystem root):',sp.dir);continue}
   if(!fs.statSync(real).isDirectory())continue;
   if(out.some(r=>r.real===real))continue;
   out.push({id:'r'+out.length,name:sp.name.slice(0,60)||'Local',real});
  }catch(e){console.warn('Local root unavailable:',sp.dir)}
 }
 return out;
})();
function recordLocalFilesAudit(req,event){
 if(typeof audit?.record!=='function')throw Object.assign(new Error('Security audit service is unavailable'),{status:503,code:'AUDIT_UNAVAILABLE'});
 try{audit.record(req,event)}
 catch(error){throw Object.assign(new Error('Security audit service is unavailable'),{status:503,code:'AUDIT_UNAVAILABLE',cause:error})}
}
function localResolve(rootId,rel){
 const root=LOCAL_ROOTS.find(r=>r.id===String(rootId||''));
 if(!root)throw httpErr(404,'Unknown location');
 const text=String(rel||'');
 if(text.includes('\0')||text.length>4096)throw httpErr(400,'Invalid path');
 const parts=text.replace(/\\/g,'/').split('/').filter(Boolean);
 if(parts.some(x=>x==='.'||x==='..'||x.length>255||/[\x00-\x1f\x7f]/.test(x)))throw httpErr(400,'Invalid path');
 if(LOCAL_DESCRIPTOR_PATHS){
  const directoryFlags=fs.constants.O_RDONLY|(fs.constants.O_DIRECTORY||0)|(fs.constants.O_NOFOLLOW||0);
  const leafFlags=fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0);
  const opened=new Set();
  let currentFd;
  try{
   currentFd=fs.openSync(root.real,directoryFlags);opened.add(currentFd);
   const actualRoot=fs.realpathSync(`/proc/self/fd/${currentFd}`);
   const rootInfo=fs.fstatSync(currentFd);
   if(!rootInfo.isDirectory()||actualRoot!==root.real)throw Object.assign(new Error('Local import root changed'),{status:409});
   for(let index=0;index<parts.length;index++){
    const last=index===parts.length-1;
    const childPath=`/proc/self/fd/${currentFd}/${parts[index]}`;
    const entryInfo=fs.lstatSync(childPath);
    if(entryInfo.isSymbolicLink())throw Object.assign(new Error('Symbolic links are not allowed'),{status:403});
    let nextFd;
    try{nextFd=fs.openSync(childPath,last?leafFlags:directoryFlags)}
    catch(error){
     if(error.code==='ENOTDIR')try{if(fs.lstatSync(childPath).isSymbolicLink())throw Object.assign(new Error('Symbolic links are not allowed'),{status:403})}catch(checkError){if(checkError.status)throw checkError}
     throw error;
    }
    opened.add(nextFd);
    const info=fs.fstatSync(nextFd);
    const actual=fs.realpathSync(`/proc/self/fd/${nextFd}`);
    if(!last&&!info.isDirectory())throw Object.assign(new Error('Not a folder'),{status:400});
    if(actual!==actualRoot&&!actual.startsWith(actualRoot+path.sep))throw Object.assign(new Error('Not allowed'),{status:403});
    if(currentFd!==undefined){fs.closeSync(currentFd);opened.delete(currentFd)}
    currentFd=nextFd;
   }
   const stat=fs.fstatSync(currentFd);
   for(const fd of opened)if(fd!==currentFd)try{fs.closeSync(fd)}catch{}
   opened.clear();
   const real=fs.realpathSync(`/proc/self/fd/${currentFd}`);
   return {root,real,parts,fd:currentFd,stat,accessPath:`/proc/self/fd/${currentFd}`};
  }catch(error){
   for(const fd of opened)try{fs.closeSync(fd)}catch{}
   if(error.status)throw error;
   if(error.code==='ENOENT'||error.code==='ENOTDIR')throw httpErr(404,'Not found');
   if(error.code==='ELOOP')throw httpErr(403,'Symbolic links are not allowed');
   if(error.code==='EACCES'||error.code==='EPERM')throw httpErr(403,'Not allowed');
   throw error;
  }
 }
 let candidate=root.real;
 for(const part of parts){
  candidate=path.join(candidate,part);
  let info;
  try{info=fs.lstatSync(candidate)}catch(error){if(error.code==='EACCES'||error.code==='EPERM')throw httpErr(403,'Not allowed');throw httpErr(404,'Not found')}
  if(info.isSymbolicLink())throw httpErr(403,'Symbolic links are not allowed');
 }
 let real;
 try{real=fs.realpathSync(candidate)}catch(e){throw httpErr(404,'Not found')}
 if(real!==root.real&&!real.startsWith(root.real+path.sep))throw httpErr(403,'Not allowed');
 let fd;
 try{fd=fs.openSync(real,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));}
 catch(error){if(error.code==='ELOOP')throw httpErr(403,'Symbolic links are not allowed');if(error.code==='ENOENT')throw httpErr(404,'Not found');throw error}
 return {root,real,parts,fd,stat:fs.fstatSync(fd),accessPath:real};
}
function localFail(res,e,label){
 if(e&&e.status)return res.status(e.status).json({error:e.message,...(e.code?{code:e.code}:{})});
 console.error(label,e);
 res.status(500).json({error:'Local files request failed'});
}
app.get('/api/local-files/roots',admin,(req,res)=>{
 try{
  const roots=LOCAL_ROOTS.map(r=>({id:r.id,name:r.name}));
  recordLocalFilesAudit(req,{action:'admin.local_files.roots.read',targetType:'local_root',result:'success'});
  res.set('Cache-Control','no-store').json({roots,maxBytes:LOCAL_MAX_BYTES});
 }catch(error){
  res.status(error.status||503).set('Cache-Control','no-store').json({error:'Could not list local file roots',code:error.code||'LOCAL_FILES_UNAVAILABLE'});
 }
});
app.get('/api/local-files/browse',admin,(req,res)=>{
 try{
  const resolved=localResolve(req.query.root,req.query.path);
  const {root,parts,accessPath}=resolved;
  try{
  if(!resolved.stat.isDirectory())throw httpErr(400,'Not a folder');
  const entries=[];
  let truncated=false;
  for(const d of fs.readdirSync(accessPath,{withFileTypes:true})){
   if(d.name.startsWith('.'))continue;
   try{
    const st=fs.lstatSync(path.join(accessPath,d.name));
    if(st.isSymbolicLink())continue;
    const type=st.isDirectory()?'dir':st.isFile()?'file':null;
    if(!type)continue;
    if(entries.length>=LOCAL_LIST_LIMIT){truncated=true;break}
    entries.push({name:d.name,type,size:type==='file'?st.size:null,modified:st.mtime.toISOString()});
   }catch(e){continue}
  }
  entries.sort((a,b)=>(a.type===b.type?0:a.type==='dir'?-1:1)||a.name.localeCompare(b.name,undefined,{numeric:true,sensitivity:'base'}));
  recordLocalFilesAudit(req,{action:'admin.local_files.browse',targetType:'local_root',targetId:root.id,result:'success'});
  res.json({root:{id:root.id,name:root.name},path:parts.join('/'),parent:parts.length?parts.slice(0,-1).join('/'):null,entries,truncated});
  }finally{try{fs.closeSync(resolved.fd)}catch{}}
 }catch(e){localFail(res,e,'local browse error')}
});
app.post('/api/local-files/import',admin,async(req,res)=>{
 let fd=null,dest=null,done=false,storedCommitted=false,reservationId=null;
 const uid=req.session.user.id;
 try{
  const resolved=localResolve(req.body?.root,req.body?.path);
  const {parts}=resolved;
  fd=resolved.fd;
  if(!parts.length)throw httpErr(400,'Choose a file');
  const st=resolved.stat;
  if(!st.isFile())throw httpErr(400,'Only regular files can be imported');
  const initialSource={size:st.size,mtimeMs:st.mtimeMs,ctimeMs:st.ctimeMs};
  if(st.size>LOCAL_MAX_BYTES)throw httpErr(413,'File is larger than the import limit ('+Math.round(LOCAL_MAX_BYTES/1073741824)+' GB)');
  if(st.size>0)reservationId=reserveUserQuota(db,uid,st.size,{operation:'local-import'}).id;
  try{const s=fs.statfsSync(ACTIVE);if(s.bavail*s.bsize<st.size+256*1024*1024)throw httpErr(507,'Not enough free disk space')}catch(e){if(e.status)throw e}
  const folder=cleanFolderPath(req.body?.folder||DUMP_FOLDER);
  if(folder.startsWith(DUMP_FOLDER+'/'))throw httpErr(400,'DUMP cannot contain folders');
  if(!folderExistsForUser(folder,uid))throw httpErr(404,'Destination folder not found');
  ensureFolderTreeForUser(folder,uid);
  let name=parts[parts.length-1].replace(/[\x00-\x1f]/g,'').slice(0,255)||'file';
  const ext=path.extname(name),base=path.basename(name,ext);
  let n=1;
  while(db.prepare('SELECT id FROM files WHERE original_name=? AND folder=? AND user_id=? AND trashed_at IS NULL').get(name,folder,uid)){name=base+' ('+n+')'+ext;n++}
  const stored=uniqueStoredName(name);
  const targetRow={user_id:uid,stored_name:stored,storage_root:'subtree',folder};
  dest=managedFiles.ownerPath(targetRow,'active');
  await managedFiles.writeNewOwned(targetRow,fs.createReadStream(null,{fd,autoClose:false}));
  storedCommitted=true;
  const finalSource=fs.fstatSync(fd);
  if(finalSource.size!==initialSource.size||finalSource.mtimeMs!==initialSource.mtimeMs||finalSource.ctimeMs!==initialSource.ctimeMs)
   throw httpErr(409,'The source file changed while importing. Try again.');
  const written=fs.statSync(dest).size;
  if(written!==st.size)throw httpErr(409,'The file changed while importing. Try again.');
  const now=new Date().toISOString();
  const mime=LOCAL_MIME[ext.toLowerCase()]||'application/octet-stream';
  const createRecord=db.transaction(()=>{
   const insert=()=>db.prepare('INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id,storage_root) VALUES(?,?,?,?,?,?,?,?)').run(name,stored,written,mime,now,folder,uid,'subtree');
   const info=reservationId?consumeQuotaReservation(db,reservationId,uid,insert):(assertUserQuota(db,uid,written),insert());
   recordLocalFilesAudit(req,{action:'file.import',targetType:'file',targetId:String(info.lastInsertRowid),result:'success'});
   return info;
  });
  const info=createRecord.immediate();
  reservationId=null;
  done=true;
  req.auditMutationHandled='file.import';
  res.json({ok:true,file:{id:Number(info.lastInsertRowid),original_name:name,size:written,mime,created_at:now,trashed_at:null,folder}});
 }catch(e){
  localFail(res,e,'local import error');
 }finally{
  if(reservationId){try{releaseQuotaReservation(db,reservationId,uid)}catch(e){console.error('Local import quota reservation cleanup failed:',e.message)}}
  if(fd!==null){try{fs.closeSync(fd)}catch(e){}}
  if(!done&&storedCommitted&&dest){try{fs.unlinkSync(dest)}catch(e){}}
 }
});


};
