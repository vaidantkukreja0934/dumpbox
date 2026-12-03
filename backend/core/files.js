const fs = require('fs');
const path = require('path');
const { ensureFolderTreeForUser } = require('./db');

module.exports = function filesDomain({
  app,
  db,
  auth,
  upload,
  uploadMaxBytes,
  cleanFolderPath,
  DUMP_FOLDER,
  ensureFolderTree,
  uniqueStoredName,
  audit,
  ACTIVE,
  TRASH
}) {
  const requestUserId = req => Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
  const { createManagedFileStore } = require('./managed-file-store');
  const { sendManagedFile, activeContentCspForMime } = require('./managed-file-http');
  const { createFileLifecycle } = require('./file-lifecycle');
  const { createUploadQuotaMiddleware, releaseQuotaReservation } = require('./quota');
  const { commitUploadedFiles } = require('./file-upload');
  const managedFiles = createManagedFileStore({ activeRoot: ACTIVE, trashRoot: TRASH });
  const fileMetadata = require('./file-metadata-service').createFileMetadataService({ db, cleanFolderPath, audit, managedFiles });
  const notifyViewSync = () => {
    if (typeof app.locals?.requestSmbSync === 'function') app.locals.requestSmbSync();
    else app.locals?.smbView?.sync?.().catch(() => {});
  };
  const fileLifecycle = createFileLifecycle({ db, managedFiles, activeRoot: ACTIVE, trashRoot: TRASH, audit, dumpFolder: DUMP_FOLDER, onMutation: notifyViewSync, onPermanentDelete: items => app.locals?.smbView?.notePermanentDeletes?.(items), onTrashStart: items => app.locals?.smbView?.tombstones?.(items), onTrashed: id => app.locals?.smbView?.forgetRow?.(id) });
  const reserveUploadQuota = createUploadQuotaMiddleware(db, {
    userId: requestUserId,
    operation: 'multipart-upload',
    maxBodyBytes: Number(uploadMaxBytes) * 100 + 1024 * 1024
  });
  function parseUploadArray(req,res,next){
   upload.array('files',100)(req,res,error=>{
    if(!error)return next();
    const tooLarge=error.code==='LIMIT_FILE_SIZE'||error.code==='LIMIT_FILE_COUNT';
    res.status(tooLarge?413:400).json({error:tooLarge?'Upload request exceeds the configured limit':'Invalid upload request'});
   });
  }
  function moveWithinAreaNoReplace(source,destination){
   fs.linkSync(source,destination);
   try{fs.unlinkSync(source)}
   catch(error){
    try{
     const sourceInfo=fs.lstatSync(source),destinationInfo=fs.lstatSync(destination);
     if(sourceInfo.dev===destinationInfo.dev&&sourceInfo.ino===destinationInfo.ino)fs.unlinkSync(destination);
    }catch(rollbackError){error.rollbackError=rollbackError}
    throw error;
   }
  }
  function recordRequiredAudit(req,event) {
   if(typeof audit?.record!=='function')throw Object.assign(new Error('Security audit service is unavailable'),{status:503,code:'AUDIT_UNAVAILABLE'});
   try{return audit.record(req,event)}
   catch(cause){throw Object.assign(new Error('Security audit service is unavailable',{cause}),{status:503,code:'AUDIT_UNAVAILABLE'})}
  }
  function recordFileRead(req, action, id) {
   return recordRequiredAudit(req,{action,targetType:'file',targetId:String(id),result:'success'});
  }

  app.get('/api/files',auth,async(req,res)=>{
   try{
    // Pick up SMB/external writes before answering. Throttled and gated by a
    // cheap directory fingerprint in the reconciler, so this is not a scan
    // on every request.
    require('./storage-reconciler').refreshForUser(requestUserId(req));
    const trashed=req.query.trash==='1';
    const rows=db.prepare('SELECT id,original_name,size,mime,created_at,trashed_at,folder FROM files WHERE user_id=? AND trashed_at IS '+(trashed?'NOT NULL':'NULL')+' ORDER BY created_at DESC').all(requestUserId(req));
    res.json(rows);
   }catch(e){console.error('[DumpBox] Could not list files:',e);res.status(500).json({error:'Could not list files'})}
  });
  app.post('/api/upload',auth,reserveUploadQuota,parseUploadArray, (req,res)=>{
   const uploaded=req.files||[];
   let committed=false;
   try{
    const folder=cleanFolderPath(req.body?.folder||'');
    /*
     * DUMP itself is a valid destination, and folder uploads are allowed
     * underneath it. Individual uploads still use @dump directly.
     */
    /*
     * Upload destinations are allowed to be newly-created folders.
     * ensureFolderTree() creates the DB/storage folder hierarchy first.
     * The root DUMP destination is also valid.
     */
    if(folder && folder!==DUMP_FOLDER){
      try{
        ensureFolderTreeForUser(folder,requestUserId(req));
      }catch(e){
        return res.status(400).json({error:e.message||'Could not create folder'});
      }
    }
    const userId=requestUserId(req);
    const result=commitUploadedFiles({db,managedFiles,userId,uploads:uploaded,folder,
      uniqueStoredName,reservation:req.dumpboxQuotaReservation||null,
      afterRowsInserted:rows=>rows.forEach(file=>recordRequiredAudit(req,{action:'file.upload',targetType:'file',targetId:file.id,result:'success'}))});
    const ids=result.ids;
    req.auditMutationHandled='file.upload';
    if(req.dumpboxQuotaReservation)req.dumpboxQuotaReservationConsumed=true;
    committed=true;
    notifyViewSync();
    res.json({ok:true,ids,folder});
   }catch(e){
    if(!committed){
     if(req.dumpboxQuotaReservation&&!req.dumpboxQuotaReservationConsumed&&!req.dumpboxQuotaReservationReleased){
      try{
       releaseQuotaReservation(db,req.dumpboxQuotaReservation.id,requestUserId(req));
       req.dumpboxQuotaReservationReleased=true;
      }catch(releaseError){console.error('[DumpBox quota] Could not release failed upload reservation:',releaseError.message)}
     }
     for(const file of uploaded){
      try{fs.unlinkSync(managedFiles.resolve(file.filename,'active'))}
      catch(cleanupError){if(cleanupError.code!=='ENOENT')console.error('Upload cleanup failed:',cleanupError)}
     }
    }
    const status=Number(e.status)||500;
    if(status===507 || e.code==='DISK_FULL'){
      return res.status(507).json({error:{code:'DISK_FULL',message:e.message || 'Not enough free disk space'}});
    }
    res.status(status).json({error:status>=500?'Could not save uploaded files':e.message,...(e.code?{code:e.code}:{})});
   }
  });
  app.get('/api/files/:id/download',auth,(req,res)=>{
   const file=db.prepare('SELECT * FROM files WHERE id=? AND user_id=?').get(req.params.id,requestUserId(req));
   if(!file||file.trashed_at)return res.status(404).end();
   try{
    return sendManagedFile(req,res,managedFiles,file.stored_name,{filename:file.original_name,mimeType:file.mime,row:file,
     onOpen:()=>recordFileRead(req,'file.download',file.id)});
   }catch(error){
    const status=error.status===503?503:404;
    if(!res.headersSent)return res.status(status).end();
    res.destroy(error);
   }
  });
  app.get('/api/files/:id/preview',auth,(req,res)=>{
   const f=db.prepare('SELECT * FROM files WHERE id=? AND user_id=?').get(req.params.id,requestUserId(req));
   if(!f)return res.status(404).end();
   const headers={'X-Frame-Options':'SAMEORIGIN'};
   const previewCsp=activeContentCspForMime(f.mime);
   if(previewCsp)headers['Content-Security-Policy']=previewCsp;
   try{
    return sendManagedFile(req,res,managedFiles,f.stored_name,{area:f.trashed_at?'trash':'active',filename:f.original_name,row:f,
     mimeType:f.mime||'application/octet-stream',inline:true,headers,
     onOpen:()=>recordFileRead(req,'file.preview',f.id)});
   }catch(error){
    const status=error.status===503?503:404;
    if(!res.headersSent)return res.status(status).end();
    res.destroy(error);
   }
  });
  app.post('/api/files/:id/rename',auth,(req,res)=>{
   try {
    const changed=fileMetadata.rename({req,userId:requestUserId(req),fileId:req.params.id,requestedName:req.body?.name});
    req.auditMutationHandled='file.rename';
    notifyViewSync();
    res.json({ok:true,...changed});
   } catch(error) {
    res.status(error.status||500).json({error:error.status?error.message:'Could not rename file',code:error.code});
   }
  });
  app.post('/api/files/:id/trash',auth,(req,res)=>{
   const userId=requestUserId(req),fileId=Number(req.params.id);
   if(!Number.isSafeInteger(fileId)||fileId<1)return res.status(400).json({error:'Invalid file ID'});
   try{
    const result=fileLifecycle.trashOne(fileId,userId,{req});
    if(!result)return res.status(404).json({error:'File not found'});
    if(result.missing)return res.status(404).json({error:'File is missing from active storage'});
    req.auditMutationHandled='file.trash';
    res.json({ok:true});
   }catch(error){
    console.error('Trash failed:',error);
    res.status(error.status||(error.code==='EEXIST'?409:500)).json({error:error.status?error.message:'Could not move file to Trash'});
   }
  });

  app.post('/api/files/:id/restore',auth,(req,res)=>{
   const userId=requestUserId(req),fileId=Number(req.params.id);
   if(!Number.isSafeInteger(fileId)||fileId<1)return res.status(400).json({error:'Invalid file ID'});
   try{
    const result=fileLifecycle.restoreOne(fileId,userId,{req});
    if(!result)return res.status(404).json({error:'File not found in Trash'});
    if(result.missing)return res.status(410).json({error:'The trashed file is missing and cannot be restored'});
    req.auditMutationHandled='file.restore';
    res.json({ok:true});
   }catch(error){
    console.error('Restore failed:',error);
    res.status(error.status||(error.code==='EEXIST'?409:500)).json({error:error.status?error.message:'Could not restore file'});
   }
  });

  const pendingDeleteDirs = {
   active: path.join(ACTIVE, '.dumpbox-delete-pending'),
   trash: path.join(TRASH, '.dumpbox-delete-pending')
  };
  const pendingDeleteDir = pendingDeleteDirs.trash;

  // Reconcile interrupted permanent deletions before the server starts listening.
  function recoverPendingDeleteFiles() {
   for(const [pendingArea,pendingDeleteDir] of Object.entries(pendingDeleteDirs)){
    if (!fs.existsSync(pendingDeleteDir)) continue;
    let entries;
    try {
     entries = fs.readdirSync(pendingDeleteDir, {withFileTypes:true});
    } catch (error) {
     console.error('Cannot inspect pending-delete directory; files were left untouched:', error);
     continue;
    }

    for (const entry of entries) {
     if (!entry.isFile() || !/^\d+-\d+-\d+-\d+$/.test(entry.name)) {
      console.error('Unrecognized pending-delete entry left untouched:', entry.name);
      continue;
     }

     const stagedPath = path.join(pendingDeleteDir, entry.name);
     const fileId = Number(entry.name.split('-', 1)[0]);

    try {
     const row = db.prepare(
      'SELECT id, stored_name, trashed_at, storage_root, user_id FROM files WHERE id=?'
     ).get(fileId);

     if (!row) {
      // The database transaction committed; this staged file is the remaining cleanup.
      fs.unlinkSync(stagedPath);
      console.log('Recovered committed deletion; removed staged file:', entry.name);
      continue;
     }

     let destination;
     try {
      destination = managedFiles.ownerPath(row, row.trashed_at ? 'trash' : 'active');
     } catch (error) {
      console.error('Unsafe stored filename; staged file left untouched:', entry.name, error.message);
      continue;
     }

     if (fs.existsSync(destination)) {
      console.error('Recovery destination already exists; staged file left untouched:', stagedPath);
      continue;
     }

     if((row.trashed_at?'trash':'active') !== pendingArea){
      console.error('Pending-delete area does not match database state; file left untouched:',stagedPath);
      continue;
     }
     moveWithinAreaNoReplace(stagedPath,destination);
     console.log('Recovered interrupted deletion:', entry.name, '->', destination);
    } catch (error) {
     console.error('Pending-delete recovery failed; file left for inspection:', stagedPath, error);
    }
    }
   }
  }

  recoverPendingDeleteFiles();

  app.delete('/api/files/:id',auth,(req,res)=>{
   const userId=requestUserId(req),fileId=Number(req.params.id);
   if(!Number.isSafeInteger(fileId)||fileId<1)return res.status(400).json({error:'Invalid file ID'});
   try{
    const result=fileLifecycle.deleteOne(fileId,userId,{req});
    if(!result)return res.status(404).json({error:'File not found in Trash'});
    req.auditMutationHandled='file.permanent_delete';
    res.json({ok:true,cleanupPending:result.cleanupPending});
   }catch(error){
    console.error('Permanent delete failed:',error);
    res.status(error.status||500).json({error:error.status?error.message:'Could not permanently delete file; check server logs before retrying'});
   }
  });

  app.post('/api/trash/empty',auth,(req,res)=>{
   const userId=requestUserId(req);
   try{
    const result=fileLifecycle.empty(userId,{req});
    req.auditMutationHandled='trash.empty';
    res.json({ok:true,count:result.count,cleanupPending:result.cleanupPending});
   }catch(error){
    console.error('Empty Trash failed:',error);
    res.status(error.status||500).json({error:error.status?error.message:'Could not empty Trash completely; check server logs before retrying'});
   }
  });

};
