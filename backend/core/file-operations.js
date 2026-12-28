const fs = require('fs');
const path = require('path');
const { folderExistsForUser, escapeLike } = require('./db');
const { assertUserQuota, reserveUserQuota, consumeQuotaReservation, releaseQuotaReservation } = require('./quota');

function safeArchiveEntryName(value){
  const parts=String(value||'').replace(/\\/g,'/').split('/').filter(part=>
    part&&part!=='.'&&part!=='..'&&!/^[A-Za-z]:$/.test(part)&&!/[\x00-\x1f\x7f]/.test(part));
  return parts.join('/')||'file';
}

/* Sanitize a ZIP entry name and guarantee it is unique among names already
   used in this archive. Case-insensitive matching prevents Windows clients
   from seeing entries that overwrite each other. Duplicate names receive a
   deterministic suffix such as "report (1).pdf" while keeping the original
   extension and any folder structure. */
function uniqueArchiveEntryName(value, used){
  const safe=safeArchiveEntryName(value);
  const key=safe.toLowerCase();
  if(!used.has(key)){
    used.add(key);
    return safe;
  }
  const ext=path.extname(safe);
  const base=safe.slice(0,-ext.length);
  let n=1;
  let candidate,ckey;
  do{
    candidate=base+" ("+n+")"+ext;
    ckey=candidate.toLowerCase();
    n++;
  }while(used.has(ckey));
  used.add(ckey);
  return candidate;
}

module.exports = function fileOperationsDomain({
  app,
  db,
  auth,
  cleanFolderPath,
  folderExists,
  ACTIVE,
  uniqueStoredName,
  archiver,
  audit
}) {
const { createManagedFileStore } = require('./managed-file-store');
const requestUserId = req => Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
const managedFiles = createManagedFileStore({ activeRoot: ACTIVE });
const fileMetadata = require('./file-metadata-service').createFileMetadataService({ db, cleanFolderPath, audit, managedFiles });
function recordRequiredAudit(req,event){
  if(typeof audit?.record!=='function')throw Object.assign(new Error('Security audit service is unavailable'),{status:503,code:'AUDIT_UNAVAILABLE'});
  try{return audit.record(req,event)}
  catch(cause){throw Object.assign(new Error('Security audit service is unavailable',{cause}),{status:503,code:'AUDIT_UNAVAILABLE'})}
}
app.post('/api/files/:id/move',auth,(req,res)=>{
  try{
    const moved=fileMetadata.move({req,userId:requestUserId(req),fileId:req.params.id,requestedFolder:req.body?.folder||''});
    req.auditMutationHandled='file.move';
    res.json({ok:true,folder:moved.folderPath});
  }catch(e){
    res.status(e.status||500).json({error:e.status?e.message:'Could not move file',code:e.code});
  }
});

app.post('/api/files/:id/copy',auth,(req,res)=>{
  let createdPath=null;
  let reservationId=null;
  try{
    const f=db.prepare("SELECT * FROM files WHERE id=? AND user_id=? AND trashed_at IS NULL").get(req.params.id,requestUserId(req));
    if(!f)return res.status(404).json({error:"File not found"});

    const folder=cleanFolderPath(req.body?.folder||"");
    if(folder&&!folderExistsForUser(folder,requestUserId(req)))return res.status(404).json({error:"Destination folder not found"});

    const src=managedFiles.ownerPath(f,'active');
    if(!fs.existsSync(src))return res.status(404).json({error:"File data not found"});

    let name=f.original_name;
    let base=path.basename(name,path.extname(name));
    const ext=path.extname(name);
    let n=1;

    while(db.prepare("SELECT id FROM files WHERE original_name=? AND folder=? AND user_id=? AND trashed_at IS NULL")
      .get(name,folder,requestUserId(req))){
      name=base+" ("+n+")"+ext;
      n++;
    }

    const stored=uniqueStoredName(name);
    const userId=requestUserId(req);
    const targetPath=managedFiles.ownerPath({user_id:userId,stored_name:stored,storage_root:'subtree',folder},'active');
    const fileBytes=Number(f.size||0);
    if(fileBytes>0) reservationId=reserveUserQuota(db,userId,fileBytes,{operation:'file-copy'}).id;
    managedFiles.copyStoredFileOwned(f,{user_id:userId,stored_name:stored,storage_root:'subtree',folder});
    createdPath=targetPath;

    const now=new Date().toISOString();
    const insertCopy=db.transaction(()=>{
      const insert=()=>db.prepare(`
        INSERT INTO files(original_name,stored_name,size,mime,created_at,folder,user_id,storage_root)
        VALUES(?,?,?,?,?,?,?,?)
      `).run(name,stored,f.size,f.mime,now,folder,userId,'subtree');
      let result;
      if(reservationId)result=consumeQuotaReservation(db,reservationId,userId,insert);
      else{assertUserQuota(db,userId,fileBytes);result=insert();}
      const copiedId=Number(result.lastInsertRowid);
      recordRequiredAudit(req,{action:'file.copy',targetType:'file',targetId:copiedId,result:'success'});
      return copiedId;
    });
    const copiedId=insertCopy.immediate();
    reservationId=null;

    req.auditMutationHandled='file.copy';
    res.json({ok:true,id:copiedId,name,folder});
  }catch(e){
    if(reservationId){try{releaseQuotaReservation(db,reservationId,requestUserId(req))}catch(releaseError){console.error('File copy quota reservation cleanup failed:',releaseError.message)}}
    if(createdPath){try{if(fs.existsSync(createdPath))fs.unlinkSync(createdPath)}catch(cleanupError){console.error('copy rollback cleanup error',cleanupError)}}
    console.error("copy file error",e);
    res.status(e.status || 400).json({error:e.status ? e.message : 'Could not copy file', ...(e.code?{code:e.code}:{})});
  }
});

app.post('/api/files/zip',auth,(req,res)=>{
  try{
    const ids=Array.isArray(req.body?.files)?req.body.files.map(Number).filter(Number.isFinite):[];
    const folders=Array.isArray(req.body?.folders)?req.body.folders.map(cleanFolderPath):[];

    if(!ids.length&&!folders.length)
      return res.status(400).json({error:"Nothing selected"});

    const files=[];
    const seen=new Set();

    for(const id of ids){
      const f=db.prepare("SELECT * FROM files WHERE id=? AND user_id=? AND trashed_at IS NULL").get(id,requestUserId(req));
      if(!f)continue;
      if(seen.has(f.id))continue;
      seen.add(f.id);
      files.push({
        f,
        zipName:f.folder?f.folder+"/"+f.original_name:f.original_name
      });
    }

    for(const folder of folders){
      const rows=db.prepare("SELECT * FROM files WHERE user_id=? AND trashed_at IS NULL AND (folder=? OR folder LIKE ? ESCAPE '\\')")
        .all(requestUserId(req),folder,escapeLike(folder+"/")+"%");
      for(const f of rows){
        if(seen.has(f.id))continue;
        seen.add(f.id);
        const relative=f.folder===folder
          ?f.original_name
          :f.folder.slice(folder.length+1)+"/"+f.original_name;
        files.push({f,zipName:folder?folder+"/"+relative:relative});
      }
    }

    if(files.length>256)return res.status(413).json({error:"A ZIP request can contain at most 256 files"});
    const opened=[];
    try{
      const used=new Set();
      for(const item of files){
        const zipName=uniqueArchiveEntryName(item.zipName,used);
        opened.push({...item,zipName,stream:managedFiles.createReadStreamOwned(item.f,{area:'active'})});
      }
      if(!opened.length)return res.status(404).json({error:"No files found"});
      for(const item of opened){
        if(typeof audit?.record!=='function')throw Object.assign(new Error('Security audit service is unavailable'),{status:503});
        try{audit.record(req,{action:'file.zip',targetType:'file',targetId:item.f.id,result:'success'})}
        catch(cause){throw Object.assign(new Error('Security audit service is unavailable',{cause}),{status:503})}
      }
    }catch(error){
      for(const item of opened)item.stream.destroy();
      const status=error.status>=500?error.status:404;
      return res.status(status).json({error:status===503?'Could not authorize ZIP download':'One or more selected files are unavailable'});
    }

    res.status(200).set({"Content-Type":"application/zip",
      "Content-Disposition":'attachment; filename="dumpbox-download.zip"',
      "Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff"});
    const archive=archiver("zip",{zlib:{level:6}});
    let failed=false;
    const closeSources=()=>{for(const item of opened)if(!item.stream.destroyed)item.stream.destroy()};
    archive.on("warning",error=>{if(error.code!=='ENOENT')archive.emit('error',error)});
    archive.on("error",error=>{
      if(failed)return;
      failed=true;
      closeSources();
      console.error("ZIP error",String(error?.message||error).slice(0,200));
      if(!res.headersSent)res.status(500).json({error:"Could not create ZIP"});
      else res.destroy(error);
    });
    res.once('close',()=>{if(!res.writableFinished){closeSources();archive.destroy()}});
    for(const item of opened)archive.append(item.stream,{name:item.zipName});
    archive.pipe(res);
    try{Promise.resolve(archive.finalize()).catch(error=>archive.emit('error',error))}
    catch(error){archive.emit('error',error)}
  }catch(e){
    console.error("zip error",e);
    if(!res.headersSent)res.status(400).json({error:e.message});
  }
});



};


module.exports.safeArchiveEntryName = safeArchiveEntryName;
module.exports.uniqueArchiveEntryName = uniqueArchiveEntryName;
