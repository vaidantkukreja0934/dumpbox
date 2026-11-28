const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ROOM_CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;
const ROOM_ORPHAN_RETENTION_MS = 24 * 60 * 60 * 1000;
const { throwIfAborted } = require('./cancellation');
const { activeContentCspForMime } = require('./managed-file-http');
const { ROOM_FILE_TOO_LARGE, assertRoomFileSizes, roomUploadLimitError } = require('./room-upload-limits');

function cleanupOrphanedRoomFiles(db,roomsRoot,{now=Date.now(),retentionMs=ROOM_ORPHAN_RETENTION_MS,signal=null}={}){
  const rootInfo=fs.lstatSync(roomsRoot);
  if(rootInfo.isSymbolicLink()||!rootInfo.isDirectory())throw new Error('Drop Room storage root is unsafe');
  const cutoff=now-retentionMs;
  const rooms=db.prepare('SELECT id,code FROM drop_rooms').all();
  let removed=0;
  for(const room of rooms){
    throwIfAborted(signal);
    if(!ROOM_CODE_RE.test(String(room.code||'')))continue;
    const directory=path.join(roomsRoot,room.code);
    let directoryInfo;
    try{directoryInfo=fs.lstatSync(directory)}catch(error){if(error.code==='ENOENT')continue;throw error}
    if(directoryInfo.isSymbolicLink()||!directoryInfo.isDirectory())continue;
    const referenced=new Set(db.prepare('SELECT stored_name FROM drop_room_files WHERE room_id=?').all(room.id).map(row=>row.stored_name));
    for(const entry of fs.readdirSync(directory,{withFileTypes:true})){
      throwIfAborted(signal);
      if(!entry.isFile()||entry.isSymbolicLink())continue;
      const match=/^(\d+)-[a-f0-9]{32}(?:\..*)?$/.exec(entry.name);
      if(!match||referenced.has(entry.name))continue;
      const createdAt=Number(match[1]);
      if(!Number.isSafeInteger(createdAt)||createdAt>now)continue;
      const filePath=path.join(directory,entry.name);
      const info=fs.lstatSync(filePath);
      if(!info.isFile()||info.isSymbolicLink()||Math.max(createdAt,info.mtimeMs)>cutoff)continue;
      fs.unlinkSync(filePath);
      removed++;
    }
  }
  return removed;
}

module.exports = function roomsDomain({
  app,
  db,
  auth,
  roomUpload,
  ROOMS,
  throttle,
  audit
}) {
// ==================== DROP ROOMS ====================
const { createStorageEngine } = require('./storage-engine');
const serverSettings = require('./server-settings');
const roomStorage = createStorageEngine({ roomsRoot: ROOMS });
const requestUserId = req => Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
const ROOM_UPLOAD_LIMIT = 10 * 1024 * 1024 * 1024;
const ROOM_UPLOAD_RESERVATION_TTL = 2 * 60 * 60 * 1000;
function recordAudit(req,event){
  if(typeof audit?.record!=='function')throw Object.assign(new Error('Security audit service is unavailable'),{status:503,code:'AUDIT_UNAVAILABLE'});
  try{audit.record(req,event)}
  catch(cause){throw Object.assign(new Error('Security audit service is unavailable',{cause}),{status:503,code:'AUDIT_UNAVAILABLE'})}
}
function recordAuditBestEffort(req,event){try{recordAudit(req,event)}catch(error){console.error('[DumpBox Rooms] Audit event could not be recorded:',error.message)}}
function requireRoomsEnabled(_req,res,next){if(!serverSettings.get().dropRoomsEnabled)return res.status(503).json({error:'Drop Rooms are disabled by the server administrator'});next();}

function roomDirectory(code,allowMissing=false){
  if(!ROOM_CODE_RE.test(String(code||'')))throw Object.assign(new Error('Invalid room code'),{status:400});
  return roomStorage.resolve(String(code),{area:'rooms',allowMissing,allowRoot:false});
}

function roomFilePath(room,storedName,allowMissing=false){
  if(typeof storedName!=='string'||path.basename(storedName)!==storedName||storedName.includes('\\'))
    throw Object.assign(new Error('Invalid room filename'),{status:400});
  return roomStorage.resolve(`${room.code}/${storedName}`,{area:'rooms',allowMissing,allowRoot:false});
}

function syncRoomsRoot(){roomStorage.syncDirectory('',{area:'rooms'})}
function syncRoomDirectory(code){roomStorage.syncDirectory(code,{area:'rooms'})}

function prepareRoomUploads(room,files){
  for(const file of files){
    roomStorage.secureFile(`${room.code}/${file.filename}`,{area:'rooms',mode:0o600});
  }
  roomStorage.syncDirectory(room.code,{area:'rooms'});
}

function discardRoomUploads(room,files){
  let changed=false;
  for(const file of files){
    try{
      const target=roomFilePath(room,file.filename,true);
      const info=fs.lstatSync(target);
      if(info.isSymbolicLink()||!info.isFile())continue;
      fs.unlinkSync(target);
      changed=true;
    }catch(error){if(error.code!=='ENOENT')console.error('[DumpBox Rooms] Failed upload cleanup pending:',error.message)}
  }
  if(changed){
    try{roomStorage.syncDirectory(room.code,{area:'rooms'})}
    catch(error){console.error('[DumpBox Rooms] Upload cleanup directory sync failed:',error.message)}
  }
}

function roomByteRange(header,size){
  if(!header)return {status:200,start:undefined,end:undefined};
  const match=/^bytes=(\d*)-(\d*)$/.exec(header);
  if(!match||(!match[1]&&!match[2])||size<1)return null;
  let start,end;
  if(!match[1]){
    const suffix=Number(match[2]);
    if(!Number.isSafeInteger(suffix)||suffix<1)return null;
    start=Math.max(0,size-suffix);end=size-1;
  }else{
    start=Number(match[1]);end=match[2]?Number(match[2]):size-1;
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<start||start>=size)return null;
    end=Math.min(end,size-1);
  }
  return {status:206,start,end};
}

function sendRoomFile(req,res,room,file,{attachment=false}={}){
  const action=attachment?'room_file.download':'room_file.preview';
  const size=Number(file.size);
  let range;
  let stream;
  try{
    if(!Number.isSafeInteger(size)||size<0)throw Object.assign(new Error('Room file metadata is invalid'),{status:409});
    range=roomByteRange(req.get('Range'),size);
    if(!range){
      recordAudit(req,{action,targetType:'room_file',targetId:String(file.id),result:'failure'});
      res.set({'Accept-Ranges':'bytes','Content-Range':`bytes */${size}`});
      return res.status(416).end();
    }
    stream=roomStorage.createReadStream(`${room.code}/${file.stored_name}`,{
      area:'rooms',...(range.start!==undefined?{start:range.start,end:range.end}:{})
    });
    if(Number(stream.dumpboxStat?.size)!==size)throw Object.assign(new Error('Room file metadata changed'),{status:409});
    recordAudit(req,{action,targetType:'room_file',targetId:String(file.id),result:'success'});
  }catch(error){
    if(stream)stream.destroy();
    if(error.status!==503){
      try{recordAudit(req,{action,targetType:'room_file',targetId:String(file.id),result:'failure'});}
      catch(auditError){return res.status(503).json({error:'Security audit is temporarily unavailable'});}
    }
    // Stored names come from persisted room metadata; invalid or unsafe values
    // indicate unavailable file data and must not surface path-validation
    // details as a client-visible 400.
    const status=error.status===503?503:404;
    return res.status(status).json({error:status===503?'Security audit is temporarily unavailable':'File data not found'});
  }
  const length=size===0?0:range.end===undefined?size:range.end-range.start+1;
  const headers={'X-Content-Type-Options':'nosniff','Cache-Control':'no-store','Accept-Ranges':'bytes','Content-Length':String(length),
    };
  if(attachment){
    const safeName=String(file.original_name||'file').replace(/[\\/]/g,'_').slice(0,255);
    const fallback=safeName.replace(/[^\x20-\x7e]|["\\]/g,'_').trim()||'file';
    const encodedName=encodeURIComponent(safeName).replace(/['()*]/g,character=>`%${character.charCodeAt(0).toString(16).toUpperCase()}`);
    headers['Content-Disposition']=`attachment; filename="${fallback}"; filename*=UTF-8''${encodedName}`;
  }
  if(range.status===206)headers['Content-Range']=`bytes ${range.start}-${range.end}/${size}`;
  res.set(headers);
  if(!attachment)res.set('X-Frame-Options','SAMEORIGIN');
  const previewCsp=activeContentCspForMime(file.mime);
  if(previewCsp)res.set('Content-Security-Policy',previewCsp);
  res.type(file.mime||'application/octet-stream').status(range.status);
  if(req.method==='HEAD'){
    if(stream)stream.destroy();
    return res.end();
  }
  stream.on('error',error=>{
    console.error('[DumpBox Rooms] Room file stream failed:',error.message);
    if(!res.headersSent)res.status(500).json({error:'Could not read room file'});
    else res.destroy(error);
  });
  stream.pipe(res);
}

function restoreStagedDirectory(staged,source){
  if(!fs.existsSync(staged)||fs.existsSync(source))return false;
  fs.renameSync(staged,source);
  return true;
}

const roomStorageRecovery = require('./room-storage-recovery').createRoomStorageRecovery({ db, roomsRoot: ROOMS, storage: roomStorage });

function removeRoomRecordAndFiles(room,{req=null,action='room.delete'}={}){
  const dir=roomDirectory(room.code,true);
  const pending=path.join(ROOMS,`.dumpbox-room-pending-${room.code}-${crypto.randomBytes(12).toString('hex')}`);
  let staged=false;
  try{
    if(fs.existsSync(dir)){
      fs.renameSync(dir,pending);
      staged=true;
      syncRoomsRoot();
    }
    db.transaction(()=>{
      const current=db.prepare('SELECT id FROM drop_rooms WHERE id=? AND code=?').get(room.id,room.code);
      if(!current)throw Object.assign(new Error('Drop Room no longer exists'),{status:404});
      db.prepare('DELETE FROM drop_room_files WHERE room_id=?').run(room.id);
      const deleted=db.prepare('DELETE FROM drop_rooms WHERE id=? AND code=?').run(room.id,room.code);
      if(deleted.changes!==1)throw new Error('Drop Room changed during deletion');
      recordAudit(req,{action,targetType:'room',targetId:String(room.id),result:'success'});
    }).immediate();
  }catch(error){
    if(staged){try{restoreStagedDirectory(pending,dir);syncRoomsRoot()}catch(rollbackError){error.rollbackError=rollbackError}}
    throw error;
  }
  if(staged){
    try{fs.rmSync(pending,{recursive:true,force:true});syncRoomsRoot();return false}
    catch(error){console.error('Drop Room cleanup pending for room:',room.id);return true}
  }
  return false;
}

roomStorageRecovery.recoverAll();

function roomCode(){
  const chars="ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code;
  do{
    code="";
    for(let i=0;i<6;i++)code+=chars[crypto.randomInt(chars.length)];
  }while(db.prepare("SELECT id FROM drop_rooms WHERE code=?").get(code));
  return code;
}

function cleanupExpiredRooms({signal=null}={}){
  const now=new Date().toISOString();
  const expired=db.prepare("SELECT * FROM drop_rooms WHERE expires_at<=?").all(now);
  let removed=0;
  for(const room of expired){
    throwIfAborted(signal);
    try{
      removeRoomRecordAndFiles(room,{action:'room.expire'});removed++;
    }catch(e){if(e?.name==='AbortError')throw e;
      console.error("Drop Room cleanup failed for room:",room.id)}
  }
  return removed;
}

function roomRow(code){
  cleanupExpiredRooms();
  return db.prepare("SELECT * FROM drop_rooms WHERE code=?").get(String(code||"").toUpperCase());
}

function publicRoomLookup(req,res,next){
  const attempt=throttle.check(`room-code:${req.ip}`);
  if(attempt.blocked){res.set('Retry-After',String(attempt.retryAfterSeconds));return res.status(429).json({error:'Too many room-code attempts. Try again later.'});}
  const room=roomRow(req.params.code);
  if(!room){
    throttle.recordFailure(attempt.bucket);
    try{recordAudit(req,{action:'room.lookup',targetType:'room',targetId:null,result:'failure'});}
    catch{return res.status(503).json({error:'Security audit is temporarily unavailable'});}
    return res.status(404).json({error:'Room not found'});
  }
  throttle.recordSuccess(attempt.bucket);
  req.roomRecord=room;
  if(req.path?.endsWith('/upload'))res.once('finish',()=>{
    if(res.statusCode>=400)recordAuditBestEffort(req,{action:'room.upload',targetType:'room',targetId:String(room.id),result:'failure'});
  });
  next();
}

function roomAvailable(room){
  if(!room){
    return {ok:false,status:404,error:"Room not found"};
  }

  if(new Date(room.expires_at)<=new Date()){
    return {ok:false,status:410,error:"This room has expired"};
  }

  return {ok:true};
}

function reserveRoomUpload(req,res,next){
  if(!throttle)return res.status(503).json({error:'Drop Room upload protection is unavailable'});
  const attempt=throttle.check(`room-upload:${req.ip||req.socket?.remoteAddress||'unknown'}`);
  if(attempt.blocked){res.set('Retry-After',String(attempt.retryAfterSeconds));return res.status(429).json({error:'Too many Drop Room uploads'});}
  let attemptRecorded=false;
  const recordAttempt=failed=>{
    if(attemptRecorded)return;
    attemptRecorded=true;
    if(failed)throttle.recordFailure(attempt.bucket);
    else throttle.recordSuccess(attempt.bucket);
  };
  res.once('finish',()=>recordAttempt(res.statusCode>=400));
  req.once('aborted',()=>recordAttempt(true));
  const contentLength=req.get('content-length');
  if(contentLength===undefined)return next();
  if(!/^[0-9]+$/.test(contentLength))return res.status(400).json({error:'Invalid Content-Length'});
  const bytes=Number(contentLength),now=Date.now();
  if(!Number.isSafeInteger(bytes)||bytes<1||bytes>ROOM_UPLOAD_LIMIT)return res.status(413).json({error:'Drop Room upload exceeds the 10 GB room limit'});
  const id=crypto.randomUUID();
  try{
    db.transaction(()=>{
      db.prepare('DELETE FROM drop_room_reservations WHERE expires_at<=?').run(now);
      const room=db.prepare('SELECT id,expires_at FROM drop_rooms WHERE id=?').get(req.roomRecord.id);
      if(!room||room.expires_at<=new Date(now).toISOString())throw Object.assign(new Error('Room has expired'),{status:410});
      const totals=db.prepare(`SELECT
        COALESCE((SELECT SUM(size) FROM drop_room_files WHERE room_id=?),0) AS used,
        COALESCE((SELECT SUM(bytes) FROM drop_room_reservations WHERE room_id=? AND expires_at>?),0) AS reserved`).get(room.id,room.id,now);
      if(Number(totals.used)+Number(totals.reserved)+bytes>ROOM_UPLOAD_LIMIT)throw Object.assign(new Error('Drop Room storage limit is 10 GB'),{status:413});
      db.prepare('INSERT INTO drop_room_reservations(id,room_id,bytes,created_at,expires_at) VALUES(?,?,?,?,?)')
        .run(id,room.id,bytes,now,now+ROOM_UPLOAD_RESERVATION_TTL);
    }).immediate();
  }catch(error){return res.status(error.status||500).json({error:error.status?error.message:'Could not reserve Drop Room storage'});}
  req.roomUploadReservation={id,bytes};
  const release=()=>{
    if(req.roomUploadReservationConsumed||req.roomUploadReservationReleased)return;
    req.roomUploadReservationReleased=true;
    try{db.prepare('DELETE FROM drop_room_reservations WHERE id=?').run(id)}catch(error){console.error('Drop Room reservation cleanup failed:',error.message)}
  };
  req.releaseRoomUploadReservation=release;
  req.once('aborted',release);
  res.once('finish',release);
  next();
}

app.post("/api/rooms/create",auth,requireRoomsEnabled,(req,res)=>{
  cleanupExpiredRooms();

  const hours=Number(req.body?.hours);
  const allowed=[1,6,24,168];

  if(!allowed.includes(hours)){
    return res.status(400).json({error:"Invalid room duration"});
  }

  const now=new Date();
  const expires=new Date(now.getTime()+hours*60*60*1000);
  const code=roomCode();

  try{
    db.transaction(()=>{
      const created=db.prepare(`INSERT INTO drop_rooms(code,created_by,created_at,expires_at) VALUES(?,?,?,?)`)
        .run(code,requestUserId(req),now.toISOString(),expires.toISOString());
      const id=Number(created.lastInsertRowid);
      recordAudit(req,{action:'room.create',targetType:'room',targetId:String(id),result:'success'});
      return id;
    }).immediate();
  }catch(error){
    console.error('[DumpBox Rooms] Room creation failed:',error.message);
    return res.status(error.status||500).json({error:error.status?error.message:'Could not create Drop Room',...(error.code?{code:error.code}:{})});
  }

  res.json({
    ok:true,
    code,
    createdAt:now.toISOString(),
    expiresAt:expires.toISOString()
  });
});

app.get("/api/rooms/:code",auth.optionalAuth,requireRoomsEnabled,publicRoomLookup,(req,res)=>{
  const room=req.roomRecord;
  const available=roomAvailable(room);

  if(!available.ok){
    return res.status(available.status).json({error:available.error});
  }

  const files=db.prepare(`
    SELECT id,original_name,size,mime,created_at
    FROM drop_room_files
    WHERE room_id=?
    ORDER BY id DESC
  `).all(room.id);

  try{recordAudit(req,{action:'room.view',targetType:'room',targetId:String(room.id),result:'success'});}
  catch{return res.status(503).json({error:'Security audit is temporarily unavailable'});}

  res.json({
    ok:true,
    code:room.code,
    createdAt:room.created_at,
    expiresAt:room.expires_at,
    owner:Boolean(Number.isSafeInteger(requestUserId(req)) && requestUserId(req)===Number(room.created_by)),
    files
  });
});

app.post(["/api/rooms/:code/upload", "/api/v1/rooms/:code/upload"],requireRoomsEnabled,publicRoomLookup,reserveRoomUpload,(req,res,next)=>{
  const room=req.roomRecord;
  const available=roomAvailable(room);
  if(!available.ok){
    return res.status(available.status).json({error:available.error});
  }
  roomUpload.array("files",50)(req,res,error=>{
    if(!error)return next();
    // Multer stops writing an oversized file, but release the reservation and
    // remove any sibling files staged for this rejected request.
    discardRoomUploads(room,req.files||[]);
    req.releaseRoomUploadReservation?.();
    const limitError=roomUploadLimitError(error);
    if(limitError)return res.status(limitError.status).json({error:limitError.message,code:limitError.code});
    return res.status(400).json({error:'Invalid Drop Room upload'});
  });
},(req,res)=>{
  const room=req.roomRecord;
  const available=roomAvailable(room);

  if(!available.ok){
    discardRoomUploads(room,req.files||[]);

    return res.status(available.status).json({error:available.error});
  }

  if(!Array.isArray(req.files)||req.files.length===0){
    return res.status(400).json({error:'Choose at least one file'});
  }

  try{assertRoomFileSizes(req.files)}
  catch(error){
    discardRoomUploads(room,req.files||[]);
    req.releaseRoomUploadReservation?.();
    return res.status(error.status).json({error:error.message,code:error.code});
  }

  try{prepareRoomUploads(room,req.files||[])}
  catch(error){
    console.error('[DumpBox Rooms] Uploaded file could not be secured or synchronized:',error.message);
    discardRoomUploads(room,req.files||[]);
    return res.status(503).json({error:'Drop Room storage is temporarily unavailable'});
  }

  const incoming=(req.files||[]).reduce(
    (sum,file)=>sum+file.size,
    0
  );

  const insert=db.prepare(`
    INSERT INTO drop_room_files
    (room_id,original_name,stored_name,size,mime,created_at)
    VALUES(?,?,?,?,?,?)
  `);

  const createdAt=new Date().toISOString();

  const transaction=db.transaction(files=>{
    const nowMs=Date.now();
    const liveRoom=db.prepare('SELECT id,expires_at FROM drop_rooms WHERE id=?').get(room.id);
    if(!liveRoom||liveRoom.expires_at<=new Date(nowMs).toISOString())throw Object.assign(new Error('Room has expired'),{status:410});
    const currentBytes=Number(db.prepare('SELECT COALESCE(SUM(size),0) total FROM drop_room_files WHERE room_id=?').get(room.id).total);
    const reservedBytes=Number(db.prepare(`SELECT COALESCE(SUM(bytes),0) total FROM drop_room_reservations
      WHERE room_id=? AND expires_at>? AND id<>COALESCE(?, '')`).get(room.id,nowMs,req.roomUploadReservation?.id||'').total);
    if(currentBytes+reservedBytes+incoming>ROOM_UPLOAD_LIMIT)throw Object.assign(new Error('Drop Room storage limit is 10 GB'),{status:413});
    if(req.roomUploadReservation){
      const reservation=db.prepare('SELECT bytes FROM drop_room_reservations WHERE id=? AND room_id=? AND expires_at>?')
        .get(req.roomUploadReservation.id,room.id,nowMs);
      if(!reservation||incoming>Number(reservation.bytes))throw Object.assign(new Error('Drop Room upload reservation expired or exceeded'),{status:409});
      db.prepare('DELETE FROM drop_room_reservations WHERE id=?').run(req.roomUploadReservation.id);
    }
    const ids=files.map(file=>insert.run(room.id,file.originalname,file.filename,file.size,file.mimetype||null,createdAt).lastInsertRowid);
    recordAudit(req,{action:'room.upload',targetType:'room',targetId:String(room.id),result:'success'});
    return ids;
  });

  let ids;
  try{
  ids=transaction.immediate(req.files||[]);
    if(req.roomUploadReservation)req.roomUploadReservationConsumed=true;
  }catch(error){
    discardRoomUploads(room,req.files||[]);
    req.releaseRoomUploadReservation?.();
    console.error('Drop Room upload database transaction failed for room:',room.id);
    return res.status(error.status||500).json({error:error.status?error.message:'Could not record uploaded files',...(error.code?{code:error.code}:{})});
  }

  res.json({
    ok:true,
    files:(req.files||[]).map((file,i)=>({
      id:Number(ids[i]),
      name:file.originalname,
      size:file.size,
      mime:file.mimetype||null
    }))
  });
});

app.get(["/api/rooms/:code/files/:id/download", "/api/v1/rooms/:code/files/:id/download"],requireRoomsEnabled,publicRoomLookup,(req,res)=>{
  const room=req.roomRecord;
  const available=roomAvailable(room);

  if(!available.ok){
    return res.status(available.status).json({error:available.error});
  }

  const file=db.prepare(`
    SELECT *
    FROM drop_room_files
    WHERE id=? AND room_id=?
  `).get(Number(req.params.id),room.id);

  if(!file){
    return res.status(404).json({error:"File not found"});
  }

  sendRoomFile(req,res,room,file,{attachment:true});
});

app.get(["/api/rooms/:code/files/:id/preview", "/api/v1/rooms/:code/files/:id/preview"],requireRoomsEnabled,publicRoomLookup,(req,res)=>{
  const room=req.roomRecord;
  const available=roomAvailable(room);

  if(!available.ok){
    return res.status(available.status).json({error:available.error});
  }

  const file=db.prepare(`
    SELECT *
    FROM drop_room_files
    WHERE id=? AND room_id=?
  `).get(Number(req.params.id),room.id);

  if(!file){
    return res.status(404).json({error:"File not found"});
  }

  sendRoomFile(req,res,room,file);
});

app.delete(["/api/rooms/:code/files/:id", "/api/v1/rooms/:code/files/:id"],auth,(req,res)=>{
  const room=roomRow(req.params.code);
  const available=roomAvailable(room);

  if(!available.ok){
    return res.status(available.status).json({error:available.error});
  }

  if(Number(room.created_by)!==requestUserId(req)){
    return res.status(403).json({
      error:"Only the room owner can delete files"
    });
  }

  const file=db.prepare(`
    SELECT *
    FROM drop_room_files
    WHERE id=? AND room_id=?
  `).get(Number(req.params.id),room.id);

  if(!file){
    return res.status(404).json({error:"File not found"});
  }

  let filePath;
  try{filePath=roomFilePath(room,file.stored_name)}
  catch{return res.status(404).json({error:'File data not found'})}
  const stagedPath=path.join(path.dirname(filePath),`.dumpbox-file-pending-${file.id}-${crypto.randomBytes(12).toString('hex')}`);
  let staged=false;
  try{
    if(fs.existsSync(filePath)){
      fs.renameSync(filePath,stagedPath);
      staged=true;
      syncRoomDirectory(room.code);
    }
    db.transaction(()=>{
      const current=db.prepare('SELECT id FROM drop_room_files WHERE id=? AND room_id=?').get(file.id,room.id);
      if(!current)throw new Error('Room file record changed during delete');
      const deleted=db.prepare('DELETE FROM drop_room_files WHERE id=? AND room_id=?').run(file.id,room.id);
      if(deleted.changes!==1)throw new Error('Room file record changed during delete');
      recordAudit(req,{action:'room_file.delete',targetType:'room_file',targetId:String(file.id),result:'success'});
    }).immediate();
  }catch(error){
    if(staged){try{restoreStagedDirectory(stagedPath,filePath);syncRoomDirectory(room.code)}catch(rollbackError){console.error('Drop Room file rollback failed for room:',room.id)}}
    console.error('Drop Room file delete failed for room:',room.id);
    return res.status(error.status||500).json({error:error.status?error.message:'Could not delete room file',...(error.code?{code:error.code}:{})});
  }
  if(staged){try{fs.unlinkSync(stagedPath);syncRoomDirectory(room.code)}catch(error){console.error('Drop Room file cleanup pending for room:',room.id)}}
  res.json({ok:true,cleanupPending:staged&&fs.existsSync(stagedPath)});
});

app.delete(["/api/rooms/:code", "/api/v1/rooms/:code"],auth,(req,res)=>{
  const room=roomRow(req.params.code);
  const available=roomAvailable(room);

  if(!available.ok){
    return res.status(available.status).json({error:available.error});
  }

  if(Number(room.created_by)!==requestUserId(req)){
    return res.status(403).json({
      error:"Only the room owner can delete this room"
    });
  }

  try{
    const cleanupPending=removeRoomRecordAndFiles(room,{req,action:'room.delete'});
    res.json({ok:true,cleanupPending});
  }catch(error){
    console.error('Drop Room delete failed for room:',room.id);
    res.status(error.status||500).json({error:error.status?error.message:'Could not delete Drop Room',...(error.code?{code:error.code}:{})});
  }
});

cleanupExpiredRooms.cleanupOrphanedRoomFiles=({signal=null}={})=>cleanupOrphanedRoomFiles(db,ROOMS,{signal});
return cleanupExpiredRooms;
};

module.exports.cleanupOrphanedRoomFiles=cleanupOrphanedRoomFiles;
