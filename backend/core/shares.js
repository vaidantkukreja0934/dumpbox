const crypto = require('crypto');
const { Readable } = require('node:stream');
const path = require('node:path');
const { verifyStoredPassword } = require('./password-verification');
const { sendManagedFile, activeContentCspForMime } = require('./managed-file-http');
const { parseExpirySeconds } = require('./share-expiry');
const { uniqueArchiveEntryName } = require('./file-operations');

function claimPublicDownload(db,row,req,audit,now=new Date().toISOString()){
 const table=row.share_type==="folder"?"folder_shares":row.share_type==="bundle"?"share_bundles":"shares";
 return db.transaction(()=>{
   const result=db.prepare(`UPDATE ${table}
     SET download_count=download_count+1
     WHERE token=? AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at>?)
       AND (max_downloads IS NULL OR download_count<max_downloads)
       AND (one_time=0 OR download_count=0)`)
     .run(row.token,now);
   if(result.changes){
     if(typeof audit?.record!=="function")throw Object.assign(new Error("Security audit is unavailable"),{status:503});
     try{audit.record(req,{action:"share.download",targetType:"share",targetId:String(row.id),result:"success"})}
     catch(cause){throw Object.assign(new Error('Security audit is temporarily unavailable',{cause}),{status:503})}
   }
   return result;
 }).immediate();
}

module.exports = function sharesDomain({
  app,
  db,
  auth,
  bcrypt,
  ACTIVE,
  archiver,
  express,
  throttle,
  audit
}) {
const { createManagedFileStore } = require('./managed-file-store');
const managedFiles = createManagedFileStore({ activeRoot: ACTIVE });
const requestUserId = req => Number(req.authPrincipal?.user?.id ?? req.session?.user?.id);
function recordAudit(req,event){
 if(typeof audit?.record!=="function")throw Object.assign(new Error("Security audit is unavailable"),{status:503,code:'AUDIT_UNAVAILABLE'});
 try{audit.record(req,event)}
 catch(cause){throw Object.assign(new Error("Security audit is unavailable",{cause}),{status:503,code:'AUDIT_UNAVAILABLE'})}
}
function safeArchiveName(value){
 const parts=String(value||'file').replace(/\\/g,'/').split('/').filter(part=>part&&part!=='.'&&part!=='..')
  .map(part=>part.replace(/[\x00-\x1f\x7f<>:"|?*]/g,'_'));
 return parts.join('/')||'file';
}
function managedFileAvailable(row){
 let stream;
 try{stream=managedFiles.createReadStreamOwned(row,{area:'active'});return true}
 catch{return false}
 finally{stream?.destroy()}
}
function appendManagedFiles(archive,files,res){
  const used = new Set();
  for(const item of files){
   const source=Readable.from((async function*(){
    let stream;
    try{
     stream=managedFiles.createReadStreamOwned(item.row,{area:'active'});
     for await(const chunk of stream)yield chunk;
    }finally{stream?.destroy()}
   })(),{objectMode:false});
   source.once('error',error=>{
    console.error('[DumpBox share ZIP] Managed file stream failed:',String(error.message||error).slice(0,200));
    archive.abort();
      if(!res.destroyed){
       if(!res.headersSent)res.status(500).json({error:'Could not create ZIP'});
       else res.destroy(error);
      }
   });
   archive.append(source,{name:uniqueArchiveEntryName(item.name, used)});
  }
 }
function cleanupExpiredShares(){
 const now=new Date().toISOString();
 for(const table of ["shares","folder_shares","share_bundles"])
  db.prepare(`UPDATE ${table} SET revoked_at=? WHERE revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at<=?`).run(now,now);
}
function fileShareRow(token){
 return db.prepare(`SELECT s.*,f.original_name,f.stored_name,f.size,f.mime,f.trashed_at,f.user_id,f.storage_root,f.folder FROM shares s JOIN files f ON f.id=s.file_id WHERE s.token=?`).get(token);
}
function folderShareRow(token){
 return db.prepare(`SELECT s.*,f.name AS folder_name,f.path AS folder_path,f.user_id AS folder_user_id,
 COALESCE((SELECT SUM(x.size) FROM files x WHERE x.user_id=f.user_id AND x.trashed_at IS NULL AND (x.folder=f.path OR substr(x.folder,1,length(f.path || '/'))=f.path || '/')),0) AS folder_size,
 (SELECT COUNT(*) FROM files x WHERE x.user_id=f.user_id AND x.trashed_at IS NULL AND (x.folder=f.path OR substr(x.folder,1,length(f.path || '/'))=f.path || '/')) AS folder_file_count
 FROM folder_shares s JOIN folders f ON f.id=s.folder_id WHERE s.token=?`).get(token);
}
function bundleShareRow(token){
 const b=db.prepare(`SELECT * FROM share_bundles WHERE token=?`).get(token);
 if(!b)return null;
 const items=db.prepare(`SELECT i.id AS item_id,i.item_type,i.file_id,i.folder_id,
 f.original_name,f.stored_name,f.size AS file_size,f.mime,f.trashed_at,
 f.user_id AS file_user_id,f.storage_root AS file_storage_root,f.folder AS file_folder,
 fo.name AS folder_name,fo.path AS folder_path
 FROM share_bundle_items i LEFT JOIN files f ON i.file_id=f.id LEFT JOIN folders fo ON i.folder_id=fo.id
 WHERE i.bundle_id=? AND ((i.item_type='file' AND f.user_id=?) OR (i.item_type='folder' AND fo.user_id=?)) ORDER BY i.id`).all(b.id,b.user_id,b.user_id);
 return {...b,share_type:"bundle",items};
}
function shareRow(token){
 cleanupExpiredShares();
 const file=fileShareRow(token);if(file)return {...file,share_type:"file"};
 const folder=folderShareRow(token);if(folder)return {...folder,share_type:"folder"};
 const bundle=bundleShareRow(token);if(bundle)return bundle;
 return null;
}
function shareAvailable(row){
 if(!row)return {ok:false,status:404,error:"Share not found"};
 if(row.revoked_at)return {ok:false,status:410,error:"This share has expired or been revoked"};
 // Legacy shares have no trustworthy creator; invalidate them instead of
 // inferring ownership from the referenced file or folder.
 if((row.share_type==="file"||row.share_type==="folder")&&row.created_by==null)
  return {ok:false,status:410,error:"This legacy share is no longer available. Create a new share."};
 if(row.share_type==="bundle"&&row.user_id==null)
  return {ok:false,status:410,error:"This legacy share is no longer available. Create a new share."};
 if(row.expires_at&&new Date(row.expires_at)<=new Date())return {ok:false,status:410,error:"This share has expired"};
 if(row.max_downloads!==null&&row.download_count>=row.max_downloads)return {ok:false,status:410,error:"Download limit reached"};
 if(row.one_time&&row.download_count>=1)return {ok:false,status:410,error:"This one-time share has already been used"};
 if(row.share_type==="folder"&&(!row.folder_path||row.folder_user_id==null))return {ok:false,status:410,error:"This folder is no longer available"};
 if(row.share_type==="file"&&row.trashed_at)return {ok:false,status:410,error:"This file is no longer available"};
 if(row.share_type==="bundle"&&!row.items.some(x=>(x.item_type==="file"&&x.file_id&&!x.trashed_at)||(x.item_type==="folder"&&x.folder_id&&x.folder_path)))
  return {ok:false,status:410,error:"The shared items are no longer available"};
 return {ok:true};
}
function publicShareData(row){
 if(row.share_type==="folder")return {token:row.token,type:"folder",name:row.folder_name,size:Number(row.folder_size||0),fileCount:Number(row.folder_file_count||0),mime:"application/x-directory",createdAt:row.created_at,expiresAt:row.expires_at,passwordRequired:!!row.password_hash,maxDownloads:row.max_downloads,downloadCount:row.download_count,oneTime:!!row.one_time};
 if(row.share_type==="bundle"){
  const items=(row.items||[]).map(x=>x.item_type==="file"
   ?{type:"file",id:x.file_id,name:x.original_name,size:Number(x.file_size||0),mime:x.mime||"application/octet-stream"}
   :{type:"folder",id:x.folder_id,name:x.folder_name,path:x.folder_path});
  return {token:row.token,type:"bundle",name:`${items.length} shared item${items.length===1?"":"s"}`,size:items.reduce((n,x)=>n+(x.type==="file"?x.size:0),0),fileCount:items.filter(x=>x.type==="file").length,folderCount:items.filter(x=>x.type==="folder").length,items,createdAt:row.created_at,expiresAt:row.expires_at,passwordRequired:!!row.password_hash,maxDownloads:row.max_downloads,downloadCount:row.download_count,oneTime:!!row.one_time};
 }
 return {token:row.token,type:"file",name:row.original_name,size:row.size,mime:row.mime||"application/octet-stream",createdAt:row.created_at,expiresAt:row.expires_at,passwordRequired:!!row.password_hash,maxDownloads:row.max_downloads,downloadCount:row.download_count,oneTime:!!row.one_time};
}
function shareTokenExists(token){
 return !!(db.prepare("SELECT 1 FROM shares WHERE token=?").get(token)||db.prepare("SELECT 1 FROM folder_shares WHERE token=?").get(token)||db.prepare("SELECT 1 FROM share_bundles WHERE token=?").get(token));
}
function makeShareToken(){
 let token;do{token=crypto.randomBytes(32).toString("base64url")}while(shareTokenExists(token));return token;
}
function parseShareOptions(body){
 let expiresAt=null;
 expiresAt=parseExpirySeconds(body?.expiresIn);
 let maxDownloads=null;
 if(body?.maxDownloads!==undefined&&body.maxDownloads!==null&&body.maxDownloads!==""){maxDownloads=Number(body.maxDownloads);if(!Number.isInteger(maxDownloads)||maxDownloads<1||maxDownloads>1000000)throw new Error("Invalid download limit");}
 const password=typeof body?.password==="string"?body.password.trim():"";
 const oneTime=!!body?.oneTime;if(oneTime)maxDownloads=1;
 return {expiresAt,maxDownloads,password,oneTime};
}

app.post("/api/shares",auth,async(req,res)=>{
 try{
  const fileIds=[...new Set((Array.isArray(req.body?.files)?req.body.files:[]).map(Number).filter(Number.isInteger).filter(x=>x>0))];
  const folderIds=[...new Set((Array.isArray(req.body?.folders)?req.body.folders:[]).map(Number).filter(Number.isInteger).filter(x=>x>0))];
  const sf=Number(req.body?.fileId),sd=Number(req.body?.folderId);
  if(Number.isInteger(sf)&&sf>0)fileIds.push(sf);
  if(Number.isInteger(sd)&&sd>0)folderIds.push(sd);
  const fids=[...new Set(fileIds)],dids=[...new Set(folderIds)];
  const uid=requestUserId(req);
  let opts;
  try{opts=parseShareOptions(req.body||{});}catch(error){return res.status(400).json({error:error.message||"Invalid share options"});}
  const passwordHash=opts.password?await bcrypt.hash(opts.password,12):null;
  const token=makeShareToken(),now=new Date().toISOString();
  const created=db.transaction(()=>{
   cleanupExpiredShares();
   const files=fids.map(id=>db.prepare("SELECT * FROM files WHERE id=? AND user_id=? AND trashed_at IS NULL").get(id,uid)).filter(Boolean);
   const folders=dids.map(id=>db.prepare("SELECT * FROM folders WHERE id=? AND user_id=?").get(id,uid)).filter(Boolean);
   if(folders.some(f=>f.path==="@smb"||f.path.startsWith("@smb/")))
     throw Object.assign(new Error("This folder is managed internally and cannot be shared"),{status:400,code:"INTERNAL_NAMESPACE"});
   if((fids.length||dids.length)&&!files.length&&!folders.length)throw Object.assign(new Error("One or more selected items are unavailable"),{status:404});
   if(!files.length&&!folders.length)throw Object.assign(new Error("Select at least one file or folder"),{status:400});
   if(files.length!==fids.length)throw Object.assign(new Error("One or more files are no longer available"),{status:404});
   if(folders.length!==dids.length)throw Object.assign(new Error("One or more folders are no longer available"),{status:404});
   let id;
   if(files.length+folders.length===1){
    if(files.length){
     id=Number(db.prepare(`INSERT INTO shares(token,file_id,created_by,created_at,expires_at,password_hash,max_downloads,download_count,one_time,revoked_at) VALUES(?,?,?,?,?,?,?,0,?,NULL)`).run(token,files[0].id,uid,now,opts.expiresAt,passwordHash,opts.maxDownloads,opts.oneTime?1:0).lastInsertRowid);
    }else{
     id=Number(db.prepare(`INSERT INTO folder_shares(token,folder_id,created_by,created_at,expires_at,password_hash,max_downloads,download_count,one_time,revoked_at) VALUES(?,?,?,?,?,?,?,0,?,NULL)`).run(token,folders[0].id,uid,now,opts.expiresAt,passwordHash,opts.maxDownloads,opts.oneTime?1:0).lastInsertRowid);
    }
   }else{
    const info=db.prepare(`INSERT INTO share_bundles(token,user_id,created_at,expires_at,password_hash,max_downloads,download_count,one_time,revoked_at) VALUES(?,?,?,?,?,?,0,?,NULL)`).run(token,uid,now,opts.expiresAt,passwordHash,opts.maxDownloads,opts.oneTime?1:0);
    id=Number(info.lastInsertRowid);
    const add=db.prepare(`INSERT INTO share_bundle_items(bundle_id,item_type,file_id,folder_id) VALUES(?,?,?,?)`);
    for(const f of files)add.run(id,"file",f.id,null);
    for(const f of folders)add.run(id,"folder",null,f.id);
   }
   const row=shareRow(token);
   if(!row)throw new Error("Created share could not be loaded");
   recordAudit(req,{action:"share.create",targetType:"share",targetId:String(id),result:"success"});
   return {row,id};
  }).immediate();
  res.json({share:publicShareData(created.row),url:`/s/${token}`});
 }catch(e){console.error("share create error",e);res.status(e.status||500).json({error:e.status?e.message:"Could not create share",...(e.code?{code:e.code}:{})});}
});

app.get("/api/shares",auth,(req,res)=>{
 try{
  const uid=requestUserId(req);
  const shares=db.transaction(()=>{
   cleanupExpiredShares();
   const files=db.prepare(`SELECT s.*,f.original_name,f.size,f.mime,f.trashed_at FROM shares s JOIN files f ON f.id=s.file_id WHERE s.created_by=? ORDER BY s.created_at DESC`).all(uid).map(r=>({...publicShareData({...r,share_type:"file"}),fileId:r.file_id,revoked:!!r.revoked_at}));
   const folders=db.prepare(`SELECT s.*,f.name AS folder_name,f.path AS folder_path,COALESCE((SELECT SUM(x.size) FROM files x WHERE x.user_id=f.user_id AND x.trashed_at IS NULL AND (x.folder=f.path OR substr(x.folder,1,length(f.path || '/'))=f.path || '/')),0) AS folder_size,(SELECT COUNT(*) FROM files x WHERE x.user_id=f.user_id AND x.trashed_at IS NULL AND (x.folder=f.path OR substr(x.folder,1,length(f.path || '/'))=f.path || '/')) AS folder_file_count FROM folder_shares s JOIN folders f ON f.id=s.folder_id WHERE s.created_by=? ORDER BY s.created_at DESC`).all(uid).map(r=>({...publicShareData({...r,share_type:"folder"}),folderId:r.folder_id,revoked:!!r.revoked_at}));
   const bundles=db.prepare("SELECT token,id,revoked_at FROM share_bundles WHERE user_id=? ORDER BY created_at DESC").all(uid).map(r=>({...publicShareData(bundleShareRow(r.token)),bundleId:r.id,revoked:!!r.revoked_at}));
   const result=[...files,...folders,...bundles].sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)));
   recordAudit(req,{action:"share.list",targetType:"share",result:"success"});
   return result;
  }).immediate();
  res.set('Cache-Control','private, no-store').json({shares});
 }catch(e){console.error("share list error",String(e.message||e).slice(0,200));res.status(e.status||503).set('Cache-Control','no-store').json({error:e.status===503?"Security audit is temporarily unavailable":"Could not load shares",...(e.code?{code:e.code}:{})});}
});

app.delete("/api/shares/:token",auth,(req,res)=>{
 const token=req.params.token,now=new Date().toISOString(),uid=requestUserId(req);
 try{
  const revoked=db.transaction(()=>{
   const rows=[
    ["shares",db.prepare("SELECT id FROM shares WHERE token=? AND created_by=? AND revoked_at IS NULL").get(token,uid)],
    ["folder_shares",db.prepare("SELECT id FROM folder_shares WHERE token=? AND created_by=? AND revoked_at IS NULL").get(token,uid)],
    ["share_bundles",db.prepare("SELECT id FROM share_bundles WHERE token=? AND user_id=? AND revoked_at IS NULL").get(token,uid)]
   ].filter(([,row])=>row);
   if(!rows.length)return [];
   for(const [table,row] of rows){
    const changed=db.prepare(`UPDATE ${table} SET revoked_at=? WHERE id=? AND revoked_at IS NULL`).run(now,row.id);
    if(changed.changes!==1)throw Object.assign(new Error("Share changed during revocation"),{status:409});
    recordAudit(req,{action:"share.revoke",targetType:"share",targetId:String(row.id),result:"success"});
   }
   return rows.map(([,row])=>Number(row.id));
  }).immediate();
  if(!revoked.length)return res.status(404).json({error:"Share not found"});
  res.json({ok:true});
 }catch(error){
  console.error("share revoke error",error);
  res.status(error.status||500).json({error:error.status?error.message:"Could not revoke share",...(error.code?{code:error.code}:{})});
 }
});

app.get(["/api/public/share/:token", "/api/v1/public/shares/:token"],(req,res)=>{
 res.set('Cache-Control','no-store');
 const row=shareRow(req.params.token);

 const check=shareAvailable(row);

 if(!check.ok)
   return res.status(check.status).json({
     error:check.error
   });

 res.json(req.path.startsWith('/api/v1/')
   ? { data: publicShareData(row) }
   : { share: publicShareData(row) });
});

function passwordAttemptState(req,row){
 return throttle.check(`share-password:${req.ip}|${row.token}`);
}

async function publicDownload(req,res){
 let pendingFileStream=null;
 try{

   const row=shareRow(req.params.token);
   const check=shareAvailable(row);

   if(!check.ok)
     return res.status(check.status).json({
       error:check.error
     });

   // A HEAD request is a link probe, not a download. It must never consume a
   // one-time share or a download credit.
   if(req.method==="HEAD"){
     if(row.password_hash)
       return res.status(401).json({
         error:"Password required or incorrect"
       });
     res.status(200);
     if(row.share_type==="file"){
       res.setHeader("Content-Type",row.mime||"application/octet-stream");
       if(Number.isFinite(Number(row.size)))res.setHeader("Content-Length",String(row.size));
     }
     return res.end();
   }

   // Passwords are only accepted in the request body. Query-string passwords
   // leak through proxy logs, browser history and Referer headers.
   const supplied=
     typeof req.body?.password==="string"
       ? req.body.password
       : "";

   if(row.password_hash){

     const attempt=passwordAttemptState(req,row);
     if(attempt.blocked)
       return res.status(429).json({
         error:"Too many password attempts. Try again later."
       });

     if(!(await verifyStoredPassword(bcrypt,supplied,row.password_hash))){
       throttle.recordFailure(attempt.bucket);
       recordAudit(req,{action:"share.password_failure",targetType:"share",targetId:row.id,result:"failure"});
       return res.status(401).json({
         error:"Password required or incorrect"
       });
     }

     throttle.recordSuccess(attempt.bucket);
   }

   // ---------------- BUNDLE SHARE ----------------

   if(row.share_type==="bundle"){
      const files=[],seen=new Set(),used=new Set();
     for(const item of row.items||[]){
       if(item.item_type==="file"&&item.file_id&&!item.trashed_at){
          if(managedFileAvailable({user_id:item.file_user_id,stored_name:item.stored_name,storage_root:item.file_storage_root,folder:item.file_folder})&&!seen.has(item.file_id)){seen.add(item.file_id);files.push({storedName:item.stored_name,name:uniqueArchiveEntryName(String(item.original_name||"file").replace(/[\/]/g,"_"),used),row:{user_id:item.file_user_id,stored_name:item.stored_name,storage_root:item.file_storage_root,folder:item.file_folder}});}
       }else if(item.item_type==="folder"&&item.folder_path){
         const rows=db.prepare(`SELECT id,original_name,stored_name,folder,user_id,storage_root FROM files WHERE trashed_at IS NULL AND user_id=? AND (folder=? OR substr(folder,1,length(?))=?) ORDER BY folder COLLATE NOCASE,original_name COLLATE NOCASE`).all(row.user_id,item.folder_path,item.folder_path+"/",item.folder_path+"/");
         for(const f of rows){
           if(seen.has(f.id))continue;
           if(!managedFileAvailable({user_id:f.user_id,stored_name:f.stored_name,storage_root:f.storage_root,folder:f.folder}))continue;
           seen.add(f.id);
           const rel=f.folder===item.folder_path?f.original_name:f.folder.slice(item.folder_path.length+1)+"/"+f.original_name;
            files.push({storedName:f.stored_name,name:uniqueArchiveEntryName(safeArchiveName(`${item.folder_path}/${rel}`),used),row:{user_id:f.user_id,stored_name:f.stored_name,storage_root:f.storage_root,folder:f.folder}});
         }
       }
     }
     if(!files.length){
       return res.status(410).json({error:"The shared files are no longer available"});
     }
     const claimed=claimPublicDownload(db,row,req,audit);
     if(!claimed.changes)return res.status(410).json({error:"Download limit reached"});
     res.status(200);
     res.setHeader("Content-Type","application/zip");
     res.setHeader("Content-Disposition",'attachment; filename="dumpbox-shared.zip"');
     const archive=archiver("zip",{zlib:{level:6}});
     archive.on("error",err=>{console.error("bundle share ZIP error",err);if(!res.headersSent)res.status(500).json({error:"Could not create ZIP"});else if(!res.destroyed)res.destroy(err);});
     archive.pipe(res);
     try{appendManagedFiles(archive,files,res)}catch(error){archive.abort();if(!res.headersSent)res.status(404).json({error:"A shared file is unavailable"});else res.destroy(error);return;}
     return archive.finalize();
   }

   // ---------------- FOLDER SHARE ----------------

   if(row.share_type==="folder"){

     const rows=db.prepare(`
       SELECT
         id,
         original_name,
         stored_name,
         folder,
         user_id,
         storage_root
       FROM files
       WHERE trashed_at IS NULL
         AND user_id=?
         AND (
           folder=?
           OR substr(folder,1,length(?))=?
         )
       ORDER BY
         folder COLLATE NOCASE,
         original_name COLLATE NOCASE
     `).all(
       row.folder_user_id,
       row.folder_path,
       row.folder_path+"/",
       row.folder_path+"/"
     );

     const files=[];
     const used = new Set();
     for(const f of rows){
       if(!managedFileAvailable({user_id:f.user_id,stored_name:f.stored_name,storage_root:f.storage_root,folder:f.folder}))continue;
       const relativeFolder=f.folder===row.folder_path?'':f.folder.slice(row.folder_path.length+1);
       const safeOriginal=safeArchiveName(f.original_name||'file');
       const zipName=relativeFolder?`${relativeFolder}/${safeOriginal}`:safeOriginal;
       files.push({storedName:f.stored_name,name:uniqueArchiveEntryName(zipName, used),row:{user_id:f.user_id,stored_name:f.stored_name,storage_root:f.storage_root,folder:f.folder}});
     }
     if(!files.length)return res.status(410).json({error:"The shared files are no longer available"});

     const claimed=claimPublicDownload(db,row,req,audit);
     if(!claimed.changes)return res.status(410).json({error:"Download limit reached"});

     res.status(200);

     res.setHeader(
       "Content-Type",
       "application/zip"
     );

     const safeName=String(
       row.folder_name||"folder"
     )
       .replace(/[\\/:*?"<>|]/g,"_")
       .trim()||"folder";

     res.setHeader(
       "Content-Disposition",
       `attachment; filename="${safeName}.zip"`
     );

     const archive=archiver(
       "zip",
       {zlib:{level:6}}
     );

     archive.on("error",err=>{
       console.error(
         "folder share ZIP error",
         err
       );

       if(!res.headersSent)
         res.status(500).json({
           error:"Could not create ZIP"
         });
       else if(!res.destroyed)
         res.destroy(err);
     });

     archive.pipe(res);

     try{appendManagedFiles(archive,files,res)}catch(error){archive.abort();if(!res.headersSent)res.status(404).json({error:"A shared file is unavailable"});else res.destroy(error);return;}
     return archive.finalize();
   }

   // ---------------- FILE SHARE ----------------

   try{pendingFileStream=managedFiles.createReadStreamOwned(row,{area:'active'})}
   catch{return res.status(404).json({error:"File is missing"})}

   const claimed=claimPublicDownload(db,row,req,audit);
   if(!claimed.changes){pendingFileStream.destroy();pendingFileStream=null;return res.status(410).json({error:"Download limit reached"});}
   const stream=pendingFileStream;
   pendingFileStream=null;
   return sendManagedFile(req,res,managedFiles,row.stored_name,{openedStream:stream,row,
     filename:row.original_name,mimeType:row.mime||'application/octet-stream',cacheControl:'no-store'});

 }catch(e){
   pendingFileStream?.destroy();

   console.error(
     "public download error",
     e
   );

   if(!res.headersSent)
   res.status(e.status||500).json({
     error:e.status===503?"Security audit is temporarily unavailable":"Download failed"
     });
 }
}

app.get(
 ["/api/public/share/:token/download", "/api/v1/public/shares/:token/download", "/api/v1/public/shares/:token/content"],
 publicDownload
);

app.post(
 ["/api/public/share/:token/download", "/api/v1/public/shares/:token/download", "/api/v1/public/shares/:token/content"],
 express.json(),
 publicDownload
);

async function publicPreview(req,res){
   let pendingFileStream=null;
   try{

     const row=shareRow(req.params.token);

     const check=shareAvailable(row);

     if(!check.ok)
       return res.status(check.status).json({
         error:check.error
       });

     if(row.share_type==="folder")
       return res.status(400).json({
         error:"Folders do not have a preview"
       });

     if(row.password_hash){

       const attempt=passwordAttemptState(req,row);

       if(attempt.blocked)
         return res.status(429).json({
           error:"Too many password attempts. Try again later."
         });

       const supplied=
         typeof req.body?.password==="string"
           ? req.body.password
           : "";

       if(!(await verifyStoredPassword(bcrypt,supplied,row.password_hash))){
         throttle.recordFailure(attempt.bucket);
         recordAudit(req,{action:"share.preview_password_failure",targetType:"share",targetId:row.id,result:"failure"});
         return res.status(401).json({
           error:"Password required or incorrect"
         });
       }

       throttle.recordSuccess(attempt.bucket);
     }

     try{pendingFileStream=managedFiles.createReadStreamOwned(row,{area:'active'})}
     catch{return res.status(404).json({error:"File is missing"})}

     // C-03 policy: an inline preview is a view, not a download. It is gated
      // by shareAvailable() (so exhausted shares cannot preview) but never
      // consumes a download credit; only download endpoints atomically claim
      // a credit via claimPublicDownload().
      recordAudit(req,{action:"share.preview",targetType:"share",targetId:row.id,result:"success"});
     const stream=pendingFileStream;
     pendingFileStream=null;
     const publicHeaders = { 'X-Frame-Options': 'SAMEORIGIN' };
     const csp = activeContentCspForMime(row.mime);
     if (csp) publicHeaders['Content-Security-Policy'] = csp;
     return sendManagedFile(req,res,managedFiles,row.stored_name,{openedStream:stream,row,
       filename:row.original_name,mimeType:row.mime||'application/octet-stream',inline:true,cacheControl:'no-store',headers:publicHeaders});

   }catch(e){
     pendingFileStream?.destroy();

     console.error(
       "public preview error",
       e
     );

     if(!res.headersSent)
       res.status(e.status||500).json({
         error:e.status===503?"Security audit is temporarily unavailable":"Preview failed"
       });
   }
}

app.get(["/api/public/share/:token/preview", "/api/v1/public/shares/:token/preview"],publicPreview);
app.post(["/api/public/share/:token/preview", "/api/v1/public/shares/:token/preview"],express.json(),publicPreview);

  return { parseShareOptions };
};

module.exports.claimPublicDownload=claimPublicDownload;
