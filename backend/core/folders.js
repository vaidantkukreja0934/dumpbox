const fs = require('fs');
const path = require('path');
const { folderExistsForUser, escapeLike } = require('./db');
const { ensurePhysicalFolderTree, logicalToSubtreeDir, pruneEmptyMirrorDirs } = require('./storage-ownership');
const { assertUserQuota, reserveUserQuota, consumeQuotaReservation, releaseQuotaReservation } = require('./quota');
const vr = require('./virtual-roots');

module.exports = function foldersDomain({
  app,
  db,
  auth,
  DUMP_FOLDER,
  cleanFolderPath,
  folderNameFromPath,
  folderParent,
  folderExists,
  inDumpTree,
  ACTIVE,
  TRASH,
  uniqueStoredName,
  audit,
  folderLifecycle
}) {
  const { createManagedFileStore } = require('./managed-file-store');
  const { createFolder } = require('./folder-service');
  const managedFiles = createManagedFileStore({ activeRoot: ACTIVE, trashRoot: TRASH });
  const requestUserId = req => Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);

  // Internal compatibility/storage namespace. These rows are not user-created
  // folders: they group legacy/root SMB records and must never appear in or be
  // mutated through user-facing folder surfaces.
  const INTERNAL_NAMESPACE = '@smb';
  const isInternalFolderPath = value => typeof value === 'string'
    && (value === INTERNAL_NAMESPACE || value.startsWith(`${INTERNAL_NAMESPACE}/`));
  const internalRowGuard = (req, res, row) => {
    if (row && isInternalFolderPath(row.path)) {
      res.status(400).json({ error: 'This folder is managed internally by DumpBox and cannot be changed.' });
      return true;
    }
    return false;
  };
  // DUMP and FILES are immutable virtual roots. They may be browsed but never
  // trashed, deleted, renamed, moved or copied as folder rows.
  const rootRowGuard = (req, res, row) => {
    const error = vr.rootMutationError(row);
    if (error) {
      res.status(error.status || 400).json({ error: error.message, code: error.code });
      return true;
    }
    return false;
  };
  function moveWithinAreaNoReplace(source,destination){
    fs.linkSync(source,destination);
    try{fs.unlinkSync(source)}
    catch(error){
      try{
        const a=fs.lstatSync(source),b=fs.lstatSync(destination);
        if(a.dev===b.dev&&a.ino===b.ino)fs.unlinkSync(destination);
      }catch(rollbackError){error.rollbackError=rollbackError}
      throw error;
    }
  }
  function restoreStagedFile(item){
    if(!fs.existsSync(item.target))return;
    moveWithinAreaNoReplace(item.target,item.source);
  }
  function physicalDir(userId, folder){
    return path.join(ACTIVE, 'u' + userId, logicalToSubtreeDir(folder));
  }
  function mirrorRename(userId, oldFolder, newFolder){
    const from = physicalDir(userId, oldFolder);
    const to = physicalDir(userId, newFolder);
    if(!fs.existsSync(from)){
      try{
        ensurePhysicalFolderTree(ACTIVE, userId, newFolder);
      }catch(error){
        try{ pruneEmptyMirrorDirs(ACTIVE, userId, newFolder); }catch{}
        throw error;
      }
      return;
    }
    fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    fs.renameSync(from, to);
  }
  function rollbackFolderPath(userId, oldPath, newPath){
    db.transaction(()=>{
      const current = db.prepare('SELECT path FROM folders WHERE user_id=? AND path=?').get(userId,newPath);
      if(!current)throw new Error('Folder mirror rollback target is missing');
      db.prepare('UPDATE folders SET path=? WHERE user_id=? AND path=?').run(oldPath,userId,newPath);
      const descendants = db.prepare("SELECT id,path FROM folders WHERE user_id=? AND path LIKE ? ESCAPE '\\'").all(userId,escapeLike(newPath+'/')+'%');
      const restore = db.prepare('UPDATE folders SET path=? WHERE id=? AND user_id=?');
      for(const d of descendants)restore.run(oldPath+d.path.slice(newPath.length),d.id,userId);
      const files = db.prepare("SELECT id,folder FROM files WHERE user_id=? AND folder LIKE ? ESCAPE '\\'").all(userId,escapeLike(newPath+'/')+'%');
      const restoreFile = db.prepare('UPDATE files SET folder=? WHERE id=? AND user_id=?');
      for(const f of files)restoreFile.run(oldPath+f.folder.slice(newPath.length),f.id,userId);
      db.prepare('UPDATE files SET folder=? WHERE user_id=? AND folder=?').run(oldPath,userId,newPath);
    }).immediate();
  }
  function mirrorRemove(userId, folder){
    try{
      fs.rmdirSync(physicalDir(userId, folder));
    }catch(error){
      // Missing or non-empty: leave for the reconciler; never delete user data.
    }
  }
  function recordFolderAudit(req,event){
    if(typeof audit?.record!=='function')throw Object.assign(new Error('Security audit service is unavailable'),{status:503,code:'AUDIT_UNAVAILABLE'});
    try{return audit.record(req,event)}
    catch(cause){throw Object.assign(new Error('Security audit service is unavailable',{cause}),{status:503,code:'AUDIT_UNAVAILABLE'})}
  }
  function sameRows(current,snapshot,columns){
    return current.length===snapshot.length&&current.every((row,index)=>columns.every(column=>row[column]===snapshot[index][column]));
  }
  app.get('/api/folders',auth,async(req,res)=>{

    try{

      // Reconcile external SMB writes first (throttled; see StorageReconciler).
      await require('./storage-reconciler').refreshForUser(requestUserId(req));
      // The public storage root ('') exposes exactly the two virtual roots;
      // public FILES ('FILES') maps to the logical FILES root (''). Keep both
      // distinct: only the public root injects virtual entries.
      const publicPath=cleanFolderPath(req.query.path||"");
      // The website file manager filters /api/files client-side by LOGICAL
      // folder, so it needs its own folder tree in the same namespace. ?local=1
      // skips public-virtual translation; default stays the public contract
      // used by WebDAV, v1 and the virtual-root regression tests.
      const localTree=req.query.local==='1';
      const current=localTree?publicPath:vr.toLogical(publicPath);

      const prefix=current?current+"/":"";

      const folders=db.prepare(`

        SELECT id,name,path,created_at

        FROM folders

        WHERE user_id=? AND path LIKE ? ESCAPE '\\'

        ORDER BY name COLLATE NOCASE ASC

      `).all(requestUserId(req),escapeLike(prefix)+"%").filter(f=>{

        const rest=current?f.path.slice(prefix.length):f.path;

        return rest && !rest.includes("/");

      }).filter(f => !isInternalFolderPath(f.path) && f.path !== '@dump');



      const files=db.prepare(`

        SELECT id,original_name,size,mime,created_at,trashed_at,folder

        FROM files

        WHERE user_id=? AND trashed_at IS NULL AND (folder=? OR (folder LIKE ? ESCAPE '\\' AND ?=''))

        ORDER BY created_at DESC

      `).all(requestUserId(req),current,escapeLike(INTERNAL_NAMESPACE)+"%",current);



      // Virtual roots: the public root shows exactly DUMP and FILES. Nested
      // paths keep the existing logical rows; only their public names change.
      if (localTree) {
        // Logical tree: keep the real rows as-is so names/paths match
        // /api/files, which the website filters by logical folder.
      } else if (!publicPath) {
        folders.length = 0;
        folders.push(...vr.virtualRootRows());
      } else {
        for (const row of folders) {
          row.path = vr.fromLogical(row.path);
          row.name = row.path.split('/').pop();
        }
        for (const row of files) row.folder = vr.fromLogical(row.folder);
      }
      res.json({path:localTree?current:vr.fromLogical(current),folders,files});

    }catch(e){

      console.error("folders list error",e);

      res.status(400).json({error:e.message});

    }

  });

  app.get('/api/folders/all',auth,async(req,res)=>{

   try{

    await require('./storage-reconciler').refreshForUser(requestUserId(req));
    const rows=db.prepare('SELECT id,name,path,created_at FROM folders WHERE user_id=? ORDER BY path COLLATE NOCASE').all(requestUserId(req))
      .filter(row => !isInternalFolderPath(row.path));

    res.json({folders:rows});

   }catch(e){

    res.status(500).json({error:e.message});

   }

  });

  app.get('/api/trash/folders',auth,(req,res)=>{
    try{
      const userId=requestUserId(req);
      res.set('Cache-Control','private, no-store').json(folderLifecycle.list(userId,{req}));
    }catch(error){
      res.status(error.status||500).json({error:error.message,code:error.code});
    }
  });

  app.post('/api/folders/:id/trash',auth,(req,res)=>{
    try{
      const row=db.prepare('SELECT path FROM folders WHERE id=? AND user_id=?').get(Number(req.params.id),requestUserId(req));
      if(internalRowGuard(req,res,row))return;
      if(rootRowGuard(req,res,row))return;
      const result=folderLifecycle.trashOne(Number(req.params.id),requestUserId(req),{req});
      if(!result)return res.status(404).json({error:'Folder not found'});
      req.auditMutationHandled='folder.trash';
      res.json({ok:true,...result});
    }catch(error){
      const status=error.status||500;
      res.status(status).json({error:status>=500?'Could not move folder to Trash':error.message,code:error.code});
    }
  });

  app.post('/api/trash/folders/:id/restore',auth,(req,res)=>{
    try{
      const row=db.prepare('SELECT path FROM folders WHERE id=? AND user_id=?').get(Number(req.params.id),requestUserId(req));
      if(internalRowGuard(req,res,row))return;
      if(rootRowGuard(req,res,row))return;
      const result=folderLifecycle.restoreOne(Number(req.params.id),requestUserId(req),{req});
      if(!result)return res.status(404).json({error:'Folder Trash entry not found'});
      req.auditMutationHandled='folder.restore';
      res.json({ok:true,...result});
    }catch(error){
      const status=error.status||500;
      res.status(status).json({error:status>=500?'Could not restore folder from Trash':error.message,code:error.code});
    }
  });

  app.post('/api/folders',auth,(req,res)=>{
    try{
      const created = createFolder({ db, userId: requestUserId(req),
        rawName: req.body?.name,
        rawParent: vr.toLogical(cleanFolderPath(req.body?.parent || '')),
        cleanFolderPath, dumpFolder: DUMP_FOLDER, audit, req });
      // Mirror every real folder physically, including DUMP subfolders: SMB
      // sees the same tree, and DUMP files keep their folder hierarchy.
      if(created && created.path && created.path!==DUMP_FOLDER){
        try{ ensurePhysicalFolderTree(ACTIVE, created.userId ?? requestUserId(req), created.path); }
        catch(error){
          const owner = created.userId ?? requestUserId(req);
          try{ db.prepare('DELETE FROM folders WHERE id=? AND user_id=?').run(created.id, owner); }
          catch(rollbackError){ error.rollbackError=rollbackError; }
          pruneEmptyMirrorDirs(ACTIVE, owner, created.path);
          throw Object.assign(new Error('Folder mirror failed; database change rolled back'),{status:500,cause:error});
        }
      }
      req.auditMutationHandled = 'folder.create';
      res.json({ok:true,...created});
    }catch(e){
      console.error("create folder error",e);
      const status=e.status || (e.code === 'SQLITE_CONSTRAINT_UNIQUE' ? 409 : 500);
      res.status(status).json({error:status>=500?'Could not create folder':e.message, ...(e.code ? {code:e.code} : {})});
    }
  });


  app.delete(['/api/folders/:id', '/api/v1/folders/:id'],auth,(req,res)=>{
    try{
      const userId = requestUserId(req);
      const folder = db.prepare(
        'SELECT * FROM folders WHERE id=? AND user_id=?'
      ).get(req.params.id,userId);

      if(!folder)
        return res.status(404).json({error:'Folder not found'});

      if(internalRowGuard(req,res,folder))return;
      if(rootRowGuard(req,res,folder))return;

      const prefix = folder.path + '/';

      // DUMP subtree deletion is restricted to the authenticated owner.
      if(folder.path===DUMP_FOLDER || folder.path.startsWith(DUMP_FOLDER+"/")){
        const fileRows = db.prepare(`
          SELECT id,stored_name,trashed_at,folder,user_id,storage_root
          FROM files
          WHERE user_id=? AND (folder=? OR folder LIKE ? ESCAPE '\\')
          ORDER BY id
        `).all(userId,folder.path,escapeLike(prefix)+'%');
        const folderRows = db.prepare(`
          SELECT id,path FROM folders
          WHERE user_id=? AND (path=? OR path LIKE ? ESCAPE '\\')
          ORDER BY id
        `).all(userId,folder.path,escapeLike(prefix)+'%');

        const managedPaths = [];
        for(const f of fileRows){
          const area=f.trashed_at?'trash':'active';
          const filePath=managedFiles.ownerPath(f,area);
          if(fs.existsSync(filePath)) managedPaths.push({filePath,area,id:f.id});
        }
        // Stage each file beside its source so a failed database transaction
        // can restore it without crossing filesystems or overwriting a file.
        const staged=[];
        try{
          for(const item of managedPaths){
            const areaRoot=item.area==='active'?ACTIVE:TRASH;
            const pendingDir=path.join(areaRoot,'.dumpbox-delete-pending');
            fs.mkdirSync(pendingDir,{recursive:true});
            const pendingPath=path.join(pendingDir,`${item.id}-${Date.now()}-${process.pid}-${staged.length}`);
            moveWithinAreaNoReplace(item.filePath,pendingPath);
            staged.push({source:item.filePath,target:pendingPath});
          }
        }catch(error){
          for(const item of [...staged].reverse()){
            try{restoreStagedFile(item)}
            catch(rollbackError){console.error('Folder deletion staging rollback failed:',rollbackError)}
          }
          throw error;
        }

        // Capture bundles affected by either files or folders in this subtree.
        const affectedBundles = db.prepare(`
          SELECT DISTINCT bundle_id
          FROM share_bundle_items
          WHERE file_id IN (
            SELECT id FROM files
            WHERE user_id=? AND (folder=? OR folder LIKE ? ESCAPE '\\')
          )
          OR folder_id IN (
            SELECT id FROM folders
            WHERE user_id=? AND (path=? OR path LIKE ? ESCAPE '\\')
          )
        `).all(userId,folder.path,escapeLike(prefix)+'%',userId,folder.path,escapeLike(prefix)+'%');

        // Keep related share cleanup and record deletion atomic in SQLite.
        const deleteRecords = db.transaction(()=>{
          const currentFiles = db.prepare(`SELECT id,stored_name,trashed_at,folder,user_id,storage_root FROM files
            WHERE user_id=? AND (folder=? OR folder LIKE ? ESCAPE '\\') ORDER BY id`)
            .all(userId,folder.path,escapeLike(prefix)+'%');
          const currentFolders = db.prepare(`SELECT id,path FROM folders
            WHERE user_id=? AND (path=? OR path LIKE ? ESCAPE '\\') ORDER BY id`)
            .all(userId,folder.path,escapeLike(prefix)+'%');
          if(JSON.stringify(currentFiles)!==JSON.stringify(fileRows) ||
             JSON.stringify(currentFolders)!==JSON.stringify(folderRows))
            throw Object.assign(new Error('Folder contents changed during deletion'),{status:409});

          db.prepare(`
            DELETE FROM shares
            WHERE file_id IN (
              SELECT id FROM files
              WHERE user_id=? AND (folder=? OR folder LIKE ? ESCAPE '\\')
            )
          `).run(userId,folder.path,escapeLike(prefix)+'%');

          db.prepare(`
            DELETE FROM folder_shares
            WHERE folder_id IN (
              SELECT id FROM folders
              WHERE user_id=? AND (path=? OR path LIKE ? ESCAPE '\\')
            )
          `).run(userId,folder.path,escapeLike(prefix)+'%');

          db.prepare(`
            DELETE FROM share_bundle_items
            WHERE file_id IN (
              SELECT id FROM files
              WHERE user_id=? AND (folder=? OR folder LIKE ? ESCAPE '\\')
            )
            OR folder_id IN (
              SELECT id FROM folders
              WHERE user_id=? AND (path=? OR path LIKE ? ESCAPE '\\')
            )
          `).run(userId,folder.path,escapeLike(prefix)+'%',userId,folder.path,escapeLike(prefix)+'%');

          db.prepare(`
            DELETE FROM files
            WHERE user_id=? AND (folder=? OR folder LIKE ? ESCAPE '\\')
          `).run(userId,folder.path,escapeLike(prefix)+'%');

          db.prepare(`
            DELETE FROM folders
            WHERE user_id=? AND (path=? OR path LIKE ? ESCAPE '\\')
          `).run(userId,folder.path,escapeLike(prefix)+'%');

          for(const row of affectedBundles){
            const remaining = db.prepare(
              'SELECT COUNT(*) c FROM share_bundle_items WHERE bundle_id=?'
            ).get(row.bundle_id).c;

            if(Number(remaining)===0){
              db.prepare('DELETE FROM share_bundles WHERE id=?').run(row.bundle_id);
            }
          }
          recordFolderAudit(req,{action:'folder.delete',targetType:'folder',targetId:folder.id,result:'success'});
        });
        try{deleteRecords()}
        catch(error){
          for(const item of [...staged].reverse()){
            try{restoreStagedFile(item)}
            catch(rollbackError){console.error('Folder deletion rollback failed; file remains staged:',item.target,rollbackError)}
          }
          throw error;
        }

        let cleanupPending=0;
        for(const item of staged){
          try{fs.unlinkSync(item.target)}
          catch(error){cleanupPending++;console.error('Folder deletion cleanup pending:',item.target,error)}
        }

        req.auditMutationHandled='folder.delete';
        return res.json({ok:true,recursive:true,cleanupPending});
      }

      // Normal Files folders remain empty-only.
      const child = db.prepare(
        "SELECT id FROM folders WHERE user_id=? AND path LIKE ? ESCAPE '\\' LIMIT 1"
      ).get(userId,escapeLike(prefix)+'%');

      const files = db.prepare(`
        SELECT id FROM files
        WHERE user_id=? AND trashed_at IS NULL
          AND (folder=? OR folder LIKE ? ESCAPE '\\')
        LIMIT 1
      `).get(userId,folder.path,escapeLike(prefix)+'%');

      if(child || files)
        return res.status(400).json({error:'Folder is not empty'});

      // Deleting a folder must never invalidate a live public link. Block the
      // delete while an active share (direct or bundle) still points at it.
      const now = new Date().toISOString();
      const activeFolderShares = db.prepare(`
        SELECT COUNT(*) c FROM folder_shares
        WHERE folder_id=?
          AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at>?)
      `).get(folder.id, now).c;

      if(activeFolderShares)
        return res.status(409).json({
          error:'This folder has active share links. Revoke them before deleting the folder.',
          code:'FOLDER_HAS_ACTIVE_SHARES',
          activeShares:activeFolderShares
        });

      const activeBundleShares = db.prepare(`
        SELECT COUNT(*) c
        FROM share_bundle_items i
        JOIN share_bundles b ON b.id=i.bundle_id
        WHERE i.folder_id=?
          AND b.revoked_at IS NULL
          AND (b.expires_at IS NULL OR b.expires_at>?)
      `).get(folder.id, now).c;

      if(activeBundleShares)
        return res.status(409).json({
          error:'This folder is part of an active bundle share. Revoke it before deleting the folder.',
          code:'FOLDER_IN_ACTIVE_BUNDLE',
          activeShares:activeBundleShares
        });

      // Only inactive share rows remain. Remove them so the foreign key does
      // not block the delete and no orphaned share records are left behind.
      const deleteFolder = db.transaction(()=>{
        const affectedBundles = db.prepare(
          'SELECT DISTINCT bundle_id FROM share_bundle_items WHERE folder_id=?'
        ).all(folder.id);

        db.prepare('DELETE FROM folder_shares WHERE folder_id=?').run(folder.id);
        db.prepare('DELETE FROM share_bundle_items WHERE folder_id=?').run(folder.id);

        for(const row of affectedBundles){
          const remaining = db.prepare(
            'SELECT COUNT(*) c FROM share_bundle_items WHERE bundle_id=?'
          ).get(row.bundle_id).c;
          if(Number(remaining)===0)
            db.prepare('DELETE FROM share_bundles WHERE id=?').run(row.bundle_id);
        }

        const deleted = db.prepare(
          'DELETE FROM folders WHERE id=? AND user_id=?'
        ).run(folder.id,userId);
        if(deleted.changes!==1)throw Object.assign(new Error('Folder changed during deletion'),{status:409});
        recordFolderAudit(req,{action:'folder.delete',targetType:'folder',targetId:folder.id,result:'success'});
      });
      deleteFolder.immediate();
      mirrorRemove(userId, folder.path);

      req.auditMutationHandled='folder.delete';
      res.json({ok:true});
    }catch(e){
      console.error("delete folder error",e);
      const status=e.status||400;
      res.status(status).json({error:e.message,...(e.code?{code:e.code}:{})});
    }
  });


  app.post(['/api/folders/:id/rename', '/api/v1/folders/:id/rename'],auth,(req,res)=>{
    try{
      const userId = requestUserId(req);
      const folder = db.prepare(
        "SELECT * FROM folders WHERE id=? AND user_id=?"
      ).get(req.params.id,userId);

      if(!folder)
        return res.status(404).json({error:"Folder not found"});

      if(internalRowGuard(req,res,folder))return;
      if(rootRowGuard(req,res,folder))return;

      const name = String(req.body?.name||"").trim();
      if(!name || name.length>255 || /[\\/]/.test(name) ||
         name==="." || name===".." || /[\x00-\x1f]/.test(name))
        return res.status(400).json({error:"Invalid folder name"});

      const parent = folderParent(folder.path);
      if(parent && !folderExistsForUser(parent,userId))
        return res.status(404).json({error:"Parent folder not found"});

      const newPath = parent ? parent+"/"+name : name;
      if(newPath.toLowerCase()===DUMP_FOLDER || vr.isReservedRootLabel(name))
        return res.status(400).json({error:"That name is reserved",code:"RESERVED_NAME"});

      const clash = db.prepare(
        "SELECT id FROM folders WHERE user_id=? AND path=? AND id<>?"
      ).get(userId,newPath,folder.id);
      if(clash)
        return res.status(409).json({error:"A folder with that name already exists"});

      const oldPath = folder.path;
      const tx = db.transaction(()=>{
        const current = db.prepare('SELECT path FROM folders WHERE id=? AND user_id=?').get(folder.id,userId);
        if(!current || current.path!==oldPath)throw Object.assign(new Error('Folder changed during rename'),{status:409});
        if(db.prepare('SELECT 1 FROM folders WHERE user_id=? AND path=? AND id<>?').get(userId,newPath,folder.id))
          throw Object.assign(new Error('A folder with that name already exists'),{status:409});
        const descendants = db.prepare(
          "SELECT id,path FROM folders WHERE user_id=? AND path LIKE ? ESCAPE '\\' ORDER BY LENGTH(path)"
        ).all(userId,escapeLike(oldPath+"/")+"%");
        const files = db.prepare(
          "SELECT id,folder FROM files WHERE user_id=? AND (folder=? OR folder LIKE ? ESCAPE '\\')"
        ).all(userId,oldPath,escapeLike(oldPath+"/")+"%");
        db.prepare(
          "UPDATE folders SET name=?,path=? WHERE id=? AND user_id=?"
        ).run(name,newPath,folder.id,userId);

        for(const d of descendants){
          const np = newPath+d.path.slice(oldPath.length);
          db.prepare(
            "UPDATE folders SET path=? WHERE id=? AND user_id=?"
          ).run(np,d.id,userId);
        }

        for(const f of files){
          const nf = f.folder===oldPath
            ? newPath
            : newPath+f.folder.slice(oldPath.length);
          db.prepare(
            "UPDATE files SET folder=? WHERE id=? AND user_id=?"
          ).run(nf,f.id,userId);
        }
        recordFolderAudit(req,{action:'folder.rename',targetType:'folder',targetId:folder.id,result:'success'});
      });

      tx.immediate();
      try{ mirrorRename(userId, oldPath, newPath); }
      catch(mirrorError){
        try{ rollbackFolderPath(userId, oldPath, newPath); }
        catch(rollbackError){ mirrorError.rollbackError=rollbackError; }
        pruneEmptyMirrorDirs(ACTIVE, userId, newPath, { parentOnly: true });
        throw Object.assign(new Error('Folder mirror failed; database change rolled back'),{status:500,cause:mirrorError});
      }
      req.auditMutationHandled='folder.rename';
      res.json({ok:true,path:newPath,name});
    }catch(e){
      console.error("rename folder error",e);
      res.status(e.status||(/UNIQUE/.test(e.message)?409:400)).json({error:e.message});
    }
  });


  app.post(['/api/folders/:id/move', '/api/v1/folders/:id/move'],auth,(req,res)=>{
    try{
      const userId = requestUserId(req);
      const folder = db.prepare(
        "SELECT * FROM folders WHERE id=? AND user_id=?"
      ).get(req.params.id,userId);

      if(!folder)
        return res.status(404).json({error:"Folder not found"});

      if(internalRowGuard(req,res,folder))return;
      if(rootRowGuard(req,res,folder))return;

      const rawDestination = cleanFolderPath(req.body?.folder||"");
      const destination = vr.toLogical(rawDestination);
      if (vr.isRootPath(rawDestination) || vr.isRootPath(destination)) {
        return res.status(400).json({error:'Folders cannot be moved into a storage root',code:'IMMUTABLE_ROOT'});
      }

      if(inDumpTree(destination))
        return res.status(400).json({error:"Folders cannot be placed in DUMP"});

      if(destination && !folderExistsForUser(destination,userId))
        return res.status(404).json({error:"Destination folder not found"});

      if(destination===folder.path || destination.startsWith(folder.path+"/"))
        return res.status(400).json({error:"Cannot move a folder into itself"});

      const name = folderNameFromPath(folder.path);
      const newPath = destination ? destination+"/"+name : name;

      const clash = db.prepare(
        "SELECT id FROM folders WHERE user_id=? AND path=? AND id<>?"
      ).get(userId,newPath,folder.id);

      if(clash)
        return res.status(409).json({error:"A folder with that name already exists"});

      const oldPath = folder.path;

      const tx = db.transaction(()=>{
        const current = db.prepare('SELECT path FROM folders WHERE id=? AND user_id=?').get(folder.id,userId);
        if(!current || current.path!==oldPath)throw Object.assign(new Error('Folder changed during move'),{status:409});
        if(destination && !folderExistsForUser(destination,userId))throw Object.assign(new Error('Destination folder not found'),{status:404});
        if(db.prepare('SELECT 1 FROM folders WHERE user_id=? AND path=? AND id<>?').get(userId,newPath,folder.id))
          throw Object.assign(new Error('A folder with that name already exists'),{status:409});
        const descendants = db.prepare(
          "SELECT id,path FROM folders WHERE user_id=? AND path LIKE ? ESCAPE '\\' ORDER BY LENGTH(path)"
        ).all(userId,escapeLike(oldPath+"/")+"%");
        const files = db.prepare(
          "SELECT id,folder FROM files WHERE user_id=? AND (folder=? OR folder LIKE ? ESCAPE '\\')"
        ).all(userId,oldPath,escapeLike(oldPath+"/")+"%");
        db.prepare(
          "UPDATE folders SET path=? WHERE id=? AND user_id=?"
        ).run(newPath,folder.id,userId);

        for(const d of descendants){
          const movedPath = newPath+d.path.slice(oldPath.length);
          db.prepare(
            "UPDATE folders SET path=? WHERE id=? AND user_id=?"
          ).run(movedPath,d.id,userId);
        }

        for(const f of files){
          const movedFolder = f.folder===oldPath
            ? newPath
            : newPath+f.folder.slice(oldPath.length);

          db.prepare(
            "UPDATE files SET folder=? WHERE id=? AND user_id=?"
          ).run(movedFolder,f.id,userId);
        }
        recordFolderAudit(req,{action:'folder.move',targetType:'folder',targetId:folder.id,result:'success'});
      });

      tx.immediate();
      try{ mirrorRename(userId, oldPath, newPath); }
      catch(mirrorError){
        try{ rollbackFolderPath(userId, oldPath, newPath); }
        catch(rollbackError){ mirrorError.rollbackError=rollbackError; }
        pruneEmptyMirrorDirs(ACTIVE, userId, newPath, { parentOnly: true });
        throw Object.assign(new Error('Folder mirror failed; database change rolled back'),{status:500,cause:mirrorError});
      }
      req.auditMutationHandled='folder.move';
      res.json({ok:true,path:newPath});
    }catch(e){
      console.error("move folder error",e);
      res.status(e.status||(/UNIQUE/.test(e.message)?409:400)).json({error:e.message});
    }
  });


  app.post(['/api/folders/:id/copy', '/api/v1/folders/:id/copy'],auth,(req,res)=>{
    const createdPaths = [];
    let reservationId = null;
    try{
      const userId = requestUserId(req);
      const source = db.prepare(
        "SELECT * FROM folders WHERE id=? AND user_id=?"
      ).get(req.params.id,userId);

      if(!source)
        return res.status(404).json({error:"Folder not found"});

      if(internalRowGuard(req,res,source))return;
      if(rootRowGuard(req,res,source))return;

      const rawDestination = cleanFolderPath(req.body?.folder||"");
      const destination = vr.toLogical(rawDestination);
      /* An omitted/empty destination keeps the original behaviour: the copy
         is placed beside the source. Only an explicitly chosen root is banned. */
      if(rawDestination && (vr.isRootPath(rawDestination) || vr.isRootPath(destination)))
        return res.status(400).json({error:'Folders cannot be copied into a storage root',code:'IMMUTABLE_ROOT'});
      if(inDumpTree(destination))
        return res.status(400).json({error:"Folders cannot be copied into DUMP"});
      if(destination && !folderExistsForUser(destination,userId))
        return res.status(404).json({error:"Destination folder not found"});
      if(destination===source.path || destination.startsWith(source.path+"/"))
        return res.status(400).json({error:"Cannot copy a folder into itself"});

      const parent = destination || folderParent(source.path);
      if(parent && !folderExistsForUser(parent,userId))
        return res.status(404).json({error:"Parent folder not found"});

      const originalName = source.name;
      const oldRoot = source.path;
      let name = originalName+" (copy)";
      let n = 2;
      let newRoot = parent ? parent+"/"+name : name;

      while(db.prepare(
        "SELECT id FROM folders WHERE path=? AND user_id=?"
      ).get(newRoot,userId)){
        name = originalName+" (copy "+n+")";
        n++;
        newRoot = parent ? parent+"/"+name : name;
      }

      const descendants = db.prepare(
        "SELECT id,name,path,created_at FROM folders WHERE user_id=? AND path LIKE ? ESCAPE '\\' ORDER BY LENGTH(path) ASC,id ASC"
      ).all(userId,escapeLike(oldRoot+"/")+"%");

      const files = db.prepare(
        "SELECT id,original_name,stored_name,size,mime,created_at,folder,user_id,trashed_at,storage_root FROM files WHERE user_id=? AND trashed_at IS NULL AND (folder=? OR folder LIKE ? ESCAPE '\\') ORDER BY id"
      ).all(userId,oldRoot,escapeLike(oldRoot+"/")+"%");

      const folderMap = new Map([[oldRoot,newRoot]]);
      const now = new Date().toISOString();

      // A reservation remains visible to other requests while the filesystem
      // copy is being made, including requests handled by another process.
      const additionalBytes = files.reduce((sum, file) => sum + Number(file.size || 0), 0);
      if (additionalBytes > 0) reservationId = reserveUserQuota(db, userId, additionalBytes, { operation: 'folder-copy' }).id;
      const tx = db.transaction(()=>{
        const applyCopy = () => {

        const liveSource = db.prepare('SELECT id,name,path,created_at FROM folders WHERE id=? AND user_id=?').get(source.id,userId);
        if(!liveSource || !sameRows([liveSource],[source],['id','name','path','created_at']))
          throw Object.assign(new Error('Folder changed during copy'),{status:409,code:'FOLDER_CHANGED'});
        if(parent&&!folderExistsForUser(parent,userId))
          throw Object.assign(new Error('Destination folder changed during copy'),{status:404,code:'DESTINATION_CHANGED'});
        const liveDescendants = db.prepare(
          "SELECT id,name,path,created_at FROM folders WHERE user_id=? AND path LIKE ? ESCAPE '\\' ORDER BY LENGTH(path) ASC,id ASC"
        ).all(userId,escapeLike(oldRoot+"/")+"%");
        if(!sameRows(liveDescendants,descendants,['id','name','path','created_at']))
          throw Object.assign(new Error('Folder contents changed during copy'),{status:409,code:'FOLDER_CHANGED'});
        const liveFiles = db.prepare(
          "SELECT id,original_name,stored_name,size,mime,created_at,folder,user_id,trashed_at,storage_root FROM files WHERE user_id=? AND trashed_at IS NULL AND (folder=? OR folder LIKE ? ESCAPE '\\') ORDER BY id"
        ).all(userId,oldRoot,escapeLike(oldRoot+"/")+"%");
        if(!sameRows(liveFiles,files,['id','original_name','stored_name','size','mime','created_at','folder','user_id','trashed_at','storage_root']))
          throw Object.assign(new Error('Folder files changed during copy'),{status:409,code:'FOLDER_CHANGED'});
        // The quota reservation can outlive an administrator quota change;
        // recheck the completed copy against current usage after consuming it.
        assertUserQuota(db,userId,additionalBytes);

        db.prepare(
          "INSERT INTO folders(name,path,created_at,user_id) VALUES(?,?,?,?)"
        ).run(name,newRoot,now,userId);

        for(const d of descendants){
          const relative = d.path.slice(oldRoot.length+1);
          const newPath = newRoot+"/"+relative;

          db.prepare(
            "INSERT INTO folders(name,path,created_at,user_id) VALUES(?,?,?,?)"
          ).run(d.name,newPath,d.created_at||now,userId);

          folderMap.set(d.path,newPath);
        }

        for(const f of files){
          const src = managedFiles.ownerPath(f,'active');
          if(!fs.existsSync(src))
            throw new Error("File data not found: "+f.original_name);

          const destinationFolder = folderMap.get(f.folder);
          if(!destinationFolder)
            throw new Error("Could not map copied folder");

          let copyName = f.original_name;
          const ext = path.extname(copyName);
          const base = path.basename(copyName,ext);
          let suffix = 1;

          while(db.prepare(
            "SELECT id FROM files WHERE original_name=? AND folder=? AND user_id=? AND trashed_at IS NULL"
          ).get(copyName,destinationFolder,userId)){
            copyName = base+" ("+suffix+")"+ext;
            suffix++;
          }

          const stored = uniqueStoredName(copyName);
          const target = managedFiles.ownerPath({user_id:userId,stored_name:stored,storage_root:'subtree',folder:destinationFolder},'active');
          managedFiles.copyStoredFileOwned(f,{user_id:userId,stored_name:stored,storage_root:'subtree',folder:destinationFolder});
          createdPaths.push(target);

          db.prepare(`
            INSERT INTO files(
              original_name,stored_name,size,mime,created_at,folder,user_id,storage_root
            ) VALUES(?,?,?,?,?,?,?,?)
          `).run(
            copyName,stored,f.size,f.mime,now,destinationFolder,userId,'subtree'
          );
        }
        };
        if (reservationId) consumeQuotaReservation(db, reservationId, userId, applyCopy);
        else applyCopy();
        const copiedRoot = db.prepare('SELECT id FROM folders WHERE user_id=? AND path=?').get(userId,newRoot);
        if(!copiedRoot)throw new Error('Copied folder record is unavailable');
        recordFolderAudit(req,{action:'folder.copy',targetType:'folder',targetId:copiedRoot.id,result:'success'});
        return Number(copiedRoot.id);
      });

      tx.immediate();
      reservationId = null;
      req.auditMutationHandled='folder.copy';
      res.json({ok:true,name,path:newRoot});

    }catch(e){
      if (reservationId) {
        try { releaseQuotaReservation(db, reservationId, requestUserId(req)); }
        catch (releaseError) { console.error('Folder copy quota reservation cleanup failed:', releaseError.message); }
      }
      for(const target of createdPaths){
        try{
          if(fs.existsSync(target)) fs.unlinkSync(target);
        }catch(cleanupError){
          console.error("copy rollback cleanup error",cleanupError);
        }
      }
      console.error("copy folder error",e);
      if(e.code==='ENOSPC'){
        return res.status(507).json({error:{code:'DISK_FULL',message:'Not enough free disk space to finish the copy. Free some space and try again.'}});
      }
      res.status(e.status||400).json({error:e.message,...(e.code?{code:e.code}:{})});
    }
  });

};
