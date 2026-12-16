const LISTEN=require('./core/runtime-config').resolveListenConfig();
const serverSettings=require('./core/server-settings');
require('./core/pending-restore').applyPendingRestore();
const express=require('express');const session=require('express-session');const bcrypt=require('bcryptjs');
// Keep unknown-account login checks on the same bcrypt work factor as real accounts.
const DUMMY_LOGIN_HASH = '$2b$12$PvlwIXLogYZJJ07O.Ndg9OZpwRS9l4Yc5FOVKnH7MtDOvg773Oinu';
const { verifyLoginPassword } = require('./core/login-verification');
const { accountPasswordError } = require('./core/password-policy');
const {
  db,
  DUMP_FOLDER,
  cleanFolderPath,
  folderNameFromPath,
  folderParent,
  ensureFolderTree,
  inDumpTree,
  folderExists,
  uniqueStoredName
}=require('./core/db');const multer=require('multer');const path=require('path');const fs=require('fs');
const { ROOM_FILE_LIMIT_BYTES }=require('./core/room-upload-limits');
const featureSettingsRecovery=require('./core/settings-audit-journal').createSettingsAuditJournal({
  db,dataDir:serverSettings.DATA,settings:serverSettings
}).recover();
if(featureSettingsRecovery.status!=='none') console.warn(`[DumpBox feature settings] Startup recovery: ${featureSettingsRecovery.status}`);
const crypto=require('crypto');const archiverModule = require("archiver");
const archiver = typeof archiverModule === "function"
  ? archiverModule
  : (archiverModule?.default || archiverModule?.archiver);
if(typeof archiver!=="function") throw new Error("archiver package could not be loaded");
const {setupSession,closeSessionStores,createAuth,getSessionSecret,authError}=require('./core/auth');
const sessionsApi=require('./core/sessions');
const {requireAccountOwner,accountOwnerId,accountOwnerUsername,accountOwnerSessionId}=require('./core/account-principal');
const createAuthThrottle=require('./core/auth-throttle').createAuthThrottle;
const authThrottle=createAuthThrottle(db);
const shareThrottle=createAuthThrottle(db,{windowMs:10*60*1000,maxFailures:10,blockMs:10*60*1000});
const noteThrottle=createAuthThrottle(db,{windowMs:10*60*1000,maxFailures:10,blockMs:10*60*1000});
const uploadThrottle=createAuthThrottle(db,{windowMs:15*60*1000,maxFailures:8,blockMs:15*60*1000});
const publicUploadThrottle=createAuthThrottle(db,{windowMs:10*60*1000,maxFailures:50,blockMs:10*60*1000});
const roomThrottle=createAuthThrottle(db,{windowMs:10*60*1000,maxFailures:20,blockMs:10*60*1000});
const passwordVerifyThrottle=createAuthThrottle(db,{windowMs:10*60*1000,maxFailures:5,blockMs:10*60*1000});
const webdavThrottle=createAuthThrottle(db,{windowMs:15*60*1000,maxFailures:10,blockMs:15*60*1000});
const audit=require('./core/audit').createAudit(db);
const security=require('./core/security');
const PORT=LISTEN.port,HOST=LISTEN.host;
const hostPort=require('./core/host-adapter').getHostPort();
console.info(`[DumpBox host adapter] Selected ${hostPort.id}`);
const app=express();const maintenance=require('./core/server-maintenance');const {ROOT,DATA,ACTIVE,TRASH,ROOMS}=require('./core/storage');
app.set('trust proxy', require('./core/trusted-proxy').parseTrustedProxies());
const roomStorage=require('./core/storage-engine').createStorageEngine({roomsRoot:ROOMS});
// DUMPBOX_V2
const VERSION='1.1.3';
// Tailscale serves DumpBox under /dumpbox while the app itself uses root-relative routes.
app.use((req,res,next)=>{
  if(req.url==="/dumpbox") req.url="/";
  else if(req.url.startsWith("/dumpbox/")) req.url=req.url.slice("/dumpbox".length);
  next();
});

app.use(require('./core/audit').assignRequestId);
app.use(security.securityHeaders);
app.use(security.sameOriginMutations);

require('./core/health').mountHealthRoutes({
  app,
  db,
  storageRoots: [ACTIVE, TRASH, ROOMS],
  expectedSchemaVersion: require('./core/migrations').migrations.at(-1).version
});

app.use(express.json({limit:'2mb'}));
// A bearer credential must never inherit or mutate an unrelated browser session.
app.use((req,res,next)=>{
 if(req.get('Authorization')){
  req.headers.cookie=String(req.headers.cookie||'').split(';')
   .map(part=>part.trim()).filter(part=>part&&!/^connect\.sid=/i.test(part)).join('; ');
 }
 next();
});
setupSession(app,db);
app.use(maintenance.middleware);
const uploadMaxGb=Number(serverSettings.get().uploadMaxGb||20);
const upload=multer({fileFilter:(req,file,cb)=>{try{file.originalname=Buffer.from(file.originalname,'latin1').toString('utf8')}catch(e){}cb(null,true)},storage:multer.diskStorage({destination:ACTIVE,filename:(req,file,cb)=>cb(null,`.dumpbox-upload-pending-${Date.now()}-${crypto.randomBytes(16).toString('hex')}`)}),limits:{fileSize:uploadMaxGb*1024*1024*1024,files:100}});
const {auth,admin}=createAuth(db,{throttle:authThrottle});

const nativeAuth=require('./core/native-auth').mountNativeAuth({app,db,bcrypt,throttle:authThrottle,audit,dummyHash:DUMMY_LOGIN_HASH});
nativeAuth.mountSessionRoutes(auth,admin);
const {createJobQueue,mountJobAdminApi,cleanupStagedUploads,cleanupAuditEvents,inspectManagedStorage,parseAuditRetentionDays,createMaintenanceHandlers,ensureMaintenanceJobs}=require('./core/jobs');
const auditRetentionDays=parseAuditRetentionDays(process.env.DUMPBOX_AUDIT_RETENTION_DAYS || 365);
const jobQueue=createJobQueue(db);
const realtime=require('./core/realtime')({app,auth,db});
const {broadcast: broadcastEvent}=realtime;
let smbView = null;
let smbSyncTimer = null;
// Coalesce view refreshes: many API mutations may fire within one tick, and a
// full projection walk is expensive. 250ms matches the watcher debounce.
function requestSmbSync() {
  if (!smbView) return;
  clearTimeout(smbSyncTimer);
  smbSyncTimer = setTimeout(() => {
    smbView.sync().catch(error => console.error('[DumpBox SMB view] sync failed:', error.message));
  }, 250);
}
function broadcast(kind, uid) {
  broadcastEvent(kind, uid);
  if (kind === 'files') requestSmbSync();
}
const folderLifecycle=require('./core/folder-lifecycle').createFolderLifecycle({db,
  managedFiles:require('./core/managed-file-store').createManagedFileStore({activeRoot:ACTIVE,trashRoot:TRASH}),
  activeRoot:ACTIVE,trashRoot:TRASH,audit,dumpFolder:DUMP_FOLDER,
  onMutation:()=>requestSmbSync(),
  onPermanentDelete:items=>smbView?.notePermanentDeletes?.(items),
  onTrashStart:items=>smbView?.tombstones?.(items),
  onTrashed:id=>smbView?.forgetRow?.(id)});
const serverManagedFiles=require('./core/managed-file-store').createManagedFileStore({activeRoot:ACTIVE,trashRoot:TRASH});
const fileLifecycle=require('./core/file-lifecycle').createFileLifecycle({db,
  managedFiles:serverManagedFiles,
  activeRoot:ACTIVE,trashRoot:TRASH,audit,
  onMutation:()=>requestSmbSync(),
  onPermanentDelete:items=>smbView?.notePermanentDeletes?.(items),
  onTrashStart:items=>smbView?.tombstones?.(items),
  onTrashed:id=>smbView?.forgetRow?.(id)});
const {createAdminRateLimitMiddleware,createRequestLimiter}=require('./core/request-limiter');
const setupLimiter=createRequestLimiter(db,{windowMs:15*60*1000,maxRequests:8,blockMs:15*60*1000});
const adminRateLimit=createAdminRateLimitMiddleware(db,{
  maxRequests:Number(process.env.DUMPBOX_ADMIN_RATE_MAX)||120,
  windowMs:Number(process.env.DUMPBOX_ADMIN_RATE_WINDOW_MS)||60000
});
app.use(['/api/admin','/api/v1/admin'], adminRateLimit);
require('./core/data-migration').mountMigrationStatusApi({ app, admin, db });
require('./core/migration-admin').mountMigrationAdminApi({ app, admin, db, audit, ACTIVE, TRASH });
// SMB/storage admin v1 aliases must mount BEFORE api-v1's legacy adapter,
// which answers any not-yet-registered /api/v1/* path with 404.
require('./core/smb-admin')({
  app,
  admin,
  auth,
  db,
  audit,
  ACTIVE
});

require('./core/storage-admin')({
  app,
  admin,
  db,
  audit,
  ACTIVE
});

// fanotify listener lifecycle: only started when explicitly enabled; health is
// reported through the app in all states (disabled, degraded, kernel-running).
const { FanotifyListener } = require('./core/fanotify-listener');
const fanotifyListener = new FanotifyListener({
  activeRoot: ACTIVE,
  onRequestRescan: () => {
    // Overflow/event bursts request a reconciliation rescan (throttled by the
    // reconciler's own busy guard); events are never acted on destructively.
    try {
      const reconciler = require('./core/storage-reconciler');
      if (reconciler && reconciler.requestRescan) reconciler.requestRescan();
    } catch {}
  },
});
if (process.env.DUMPBOX_FANOTIFY_ENABLED === '1') {
  fanotifyListener.start();
}
app.locals.fanotify = fanotifyListener;
app.use(['/api/v1/admin/fanotify'], (req, res, next) =>
  require('./core/v1-envelope').wrapV1Envelope()(req, res, next));
app.get(['/api/admin/fanotify/health', '/api/v1/admin/fanotify/health'], admin, (req, res) => {
  res.set('Cache-Control', 'no-store').json({ fanotify: fanotifyListener.health });
});

require('./core/api-v1')({app,db,auth,admin,audit,queue:jobQueue,bcrypt,passwordThrottle:passwordVerifyThrottle,authThrottle,roomThrottle,upload,ACTIVE,TRASH,hostPort,cleanFolderPath,DUMP_FOLDER,uniqueStoredName,broadcast,VERSION,maxUploadBytes:uploadMaxGb*1024*1024*1024,folderLifecycle});
require('./core/audit-mutations').installMutationAudit({ app, db, audit });
mountJobAdminApi({app,db,admin,queue:jobQueue,audit});
sessionsApi({ app, db, auth, admin, audit });
require('./core/users')({app,db,auth,admin,bcrypt,audit,DATA,passwordThrottle:passwordVerifyThrottle});
require('./core/appearance')({app,db,auth,audit,DATA,broadcast});
require('./core/system')({app,db,auth,admin,ACTIVE,ROOT,VERSION,audit});
require('./core/folders')({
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
});
require('./core/files')({
  app,
  db,
  auth,
  upload,
  uploadMaxBytes:uploadMaxGb*1024*1024*1024,
  cleanFolderPath,
  DUMP_FOLDER,
  ensureFolderTree,
  uniqueStoredName,
  audit,
  ACTIVE,
  TRASH
});
require('./core/upload-requests')({ app, db, auth, bcrypt, upload, ACTIVE, throttle:uploadThrottle, publicUploadThrottle, audit, uploadMaxBytes:uploadMaxGb*1024*1024*1024, uniqueStoredName });
// Owner-facing Universal Drop. Public senders use the isolated receiver process instead.
const universalDrop = require('./core/universal-drop')({ app, db, auth, audit });

// ===== DUMPBOX_REALTIME: live updates over Server-Sent Events =====
// One tiny open connection per browser tab. Mutating requests that succeed
// broadcast a "change" event; clients debounce and re-fetch what they show.
const LIVE_PATHS=[
  [/^\/api\/files\/zip$/,null],
  [/^\/api\/(upload|files|folders|trash)(\/|$)/,'files'],
  [/^\/api\/local-files\/import$/,'files'],
  [/^\/api\/(notes|notebooks|note-tags|note-templates|note-shares)(\/|$)/,'notes'],
  [/^\/api\/shares(\/|$)/,'shares'],
  [/^\/api\/upload-requests(\/|$)/,'files'],
  [/^\/api\/universal-drop(\/|$)/,'files']
];
app.use((req,res,next)=>{
  if(req.method==='GET'||req.method==='HEAD'||req.method==='OPTIONS')return next();
  const hit=LIVE_PATHS.find(([re])=>re.test(req.path));
  if(hit&&hit[1]){
    res.on('finish',()=>{
      const uid=Number(req.authPrincipal?.user?.id??req.session?.user?.id);
      if(res.statusCode<400&&Number.isSafeInteger(uid)&&uid>0)broadcast(hit[1],uid);
    });
  }
  next();
});

const roomUpload=multer({
  storage:multer.diskStorage({
    destination:(req,file,cb)=>{
      const code=String(req.params.code||"").toUpperCase();
      if(!/^[A-HJ-NP-Z2-9]{6}$/.test(code)){
        return cb(new Error("Invalid Drop Room code"));
      }
      try{
        const dir=roomStorage.ensureDirectory(code,{area:'rooms'});
        cb(null,dir);
      }catch(error){
        cb(error);
      }
    },
    filename:(req,file,cb)=>{
      try{file.originalname=Buffer.from(file.originalname,'latin1').toString('utf8')}catch(e){}
      cb(null,Date.now()+"-"+crypto.randomBytes(16).toString("hex")+path.extname(file.originalname));
    }
  }),
  limits:{
    fileSize:ROOM_FILE_LIMIT_BYTES,
    files:50
  }
});

const {parseShareOptions}=require('./core/shares')({
  app,
  db,
  auth,
  bcrypt,
  ACTIVE,
  archiver,
  express,
  throttle:shareThrottle,
  audit
});

// ===== DUMPBOX_NOTES: full Notes system lives in ./notes.js =====
require('./notes')({app,db,auth,bcrypt,parseShareOptions,upload,ensureFolderTree,ACTIVE,TRASH,throttle:noteThrottle,audit,uploadMaxBytes:uploadMaxGb*1024*1024*1024,uniqueStoredName});

require('./core/file-operations')({
  app,
  db,
  auth,
  cleanFolderPath,
  folderExists,
  ACTIVE,
  uniqueStoredName,
  archiver,
  audit
});

const cleanupExpiredRooms=require('./core/rooms')({
  app,
  db,
  auth,
  roomUpload,
  ROOMS,
  throttle:roomThrottle,
  audit
});

// The durable worker starts after every production handler service is wired.
const trashLifecycle=require('./core/file-lifecycle').createFileLifecycle({db,
  managedFiles:require('./core/managed-file-store').createManagedFileStore({activeRoot:ACTIVE,trashRoot:TRASH}),
  activeRoot:ACTIVE,trashRoot:TRASH,dumpFolder:DUMP_FOLDER,
  onPermanentDelete:items=>smbView?.notePermanentDeletes?.(items),
  onTrashStart:items=>smbView?.tombstones?.(items),
  onTrashed:id=>smbView?.forgetRow?.(id)
});
const maintenanceHandlers=createMaintenanceHandlers({db,audit,cleanupExpiredRooms,cleanupOrphanedRoomFiles:signal=>cleanupExpiredRooms.cleanupOrphanedRoomFiles({signal}),cleanupStagedUploads:signal=>cleanupStagedUploads(db,ACTIVE,{signal}),
  cleanupResumableUploads:signal=>require('./core/resumable-uploads').cleanupResumableUploads({db,stagingRoot:path.join(DATA,'upload-sessions'),signal}),
  cleanupPendingDeletes:signal=>require('./core/file-lifecycle').cleanupPendingFileDeletes(db,ACTIVE,TRASH,{signal}),
  cleanupAudit:()=>cleanupAuditEvents(db,{retentionDays:auditRetentionDays}),
  cleanupTrash:signal=>{
    const retentionDays=require('./core/server-settings').get().trashRetentionDays;
    const files=trashLifecycle.deleteExpiredTrash({retentionDays,signal});
    const folders=folderLifecycle.deleteExpired({retentionDays});
    return {...files,folderCount:folders.count};
  },
  inspectStorage:signal=>inspectManagedStorage(db,{activeRoot:ACTIVE,trashRoot:TRASH,signal}),
  cleanupUniversalDrop:()=>universalDrop.service.expireSessions()});
let jobWorkerBusy=false;
let activeJobRun=null;
async function runMaintenanceJobs(){
  if(jobWorkerBusy)return;
  jobWorkerBusy=true;
  try{
    ensureMaintenanceJobs(jobQueue);
    activeJobRun=jobQueue.runOne(maintenanceHandlers);
    await activeJobRun;
  }catch(error){console.error('[DumpBox background jobs]',String(error.message||error).slice(0,300))}
  finally{activeJobRun=null;jobWorkerBusy=false}
}
runMaintenanceJobs();
const jobWorkerTimer=setInterval(runMaintenanceJobs,5000);
jobWorkerTimer.unref();

require('./core/localdrop')({
  app,
  db,
  throttle:roomThrottle,
  audit
});

require('./core/local-files')({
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
  audit
});

// The physical filesystem is the source of truth for every client (website,
// WebDAV, SMB). Reconcile external writes regardless of whether SMB is enabled;
// only an explicit opt-out disables it.
let reconciler = null;
if (process.env.DUMPBOX_SMB_VIRTUAL_NAMES === '1' && process.env.DUMPBOX_SMB_VIEW_ROOT) {
  const viewRoot = process.env.DUMPBOX_SMB_VIEW_ROOT;
  if (path.isAbsolute(viewRoot)) {
    const { createSmbView, MARKER } = require('./core/smb-view');
    try {
      fs.mkdirSync(viewRoot, { recursive: true, mode: 0o700 });
      const marker = path.join(viewRoot, MARKER);
      if (!fs.existsSync(marker)) fs.writeFileSync(marker, 'DumpBox SMB virtual-name view\n', { mode: 0o600, flag: 'wx' });
      const createdView = createSmbView({ db, activeRoot: ACTIVE, trashRoot: TRASH, viewRoot, audit, managedFiles: serverManagedFiles });
      // Only expose the view once the first projection fully succeeds. A
      // failed projection (e.g. EXDEV from a wrong view-root filesystem) must
      // not leave the server reporting the view as enabled.
      createdView.sync().then(result => {
        if (!result.ok) {
          console.error('[DumpBox SMB view] initial projection failed; view disabled:', result.reason || result.summary.errors.join('; '));
          return;
        }
        smbView = createdView;
        const started = smbView.start();
        if (!started.ok) { console.error('[DumpBox SMB view] watcher not started:', started.reason); }
        app.locals.smbView = smbView;
        app.locals.requestSmbSync = requestSmbSync;
      }).catch(error => console.error('[DumpBox SMB view] initial sync failed; view disabled:', error.message));
    } catch (error) { console.error('[DumpBox SMB view] could not initialize; view disabled:', error.message); }
  } else {
    console.error('[DumpBox SMB view] DUMPBOX_SMB_VIEW_ROOT must be an absolute path; view disabled');
  }
}
if (process.env.DUMPBOX_RECONCILE_DISABLED !== '1') {
  const { StorageReconciler } = require('./core/storage-reconciler');
  reconciler = new StorageReconciler({
    db,
    audit,
    activeRoot: ACTIVE,
    // External SMB changes are metadata commits too: push the same live event
    // website mutations use so open Files tabs refresh without a manual reload.
    onChange: userIds => { for (const uid of userIds) broadcast('files', uid); }
  }).start();
}

// WebDAV device credentials are separate from the user's account password.
const webdavDomain = require('./core/webdav').createWebDAV(
  require('./core/db'),
  require('./core/storage'),
  { maxUploadBytes: uploadMaxGb * 1024 * 1024 * 1024, audit, throttle: webdavThrottle, lockTokenKey: getSessionSecret(), publicPrefix: process.env.DUMPBOX_WEBDAV_PUBLIC_PREFIX || '', onMutation: () => requestSmbSync(), onPermanentDelete: items => smbView?.notePermanentDeletes?.(items), onTrashStart: items => smbView?.tombstones?.(items), onTrashed: id => smbView?.forgetRow?.(id) }
);
require('./core/admin-settings')({ app, admin, db, audit, ACTIVE, STORAGE: path.dirname(ACTIVE), runningUploadMaxGb: uploadMaxGb });
require('./core/admin-runtime')({ app, admin, hostPort, audit });

app.get(['/api/webdav/credentials', '/api/v1/webdav/credentials'], auth, requireAccountOwner, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { audit.record(req,{action:'auth.webdav.list',targetType:'user',targetId:accountOwnerId(req),result:'success'}); }
  catch (error) {
    console.error('[DumpBox WebDAV audit] Credential inventory withheld because its access audit failed:', error.message);
    return res.status(503).json({ error: 'Security audit is temporarily unavailable', code: 'AUDIT_UNAVAILABLE' });
  }
  res.json({
    credentials: webdavDomain.listCredentials(accountOwnerUsername(req))
  });
});

app.post(['/api/webdav/credentials', '/api/v1/webdav/credentials'], auth, requireAccountOwner, (req, res) => {
  try {
    const label = String(req.body?.label || 'WebDAV device').trim();
    if (!label || label.length > 100) {
      return res.status(400).json({ error: 'Label must be 1–100 characters' });
    }

    let credentialId = null;
    const token = webdavDomain.createCredential(
      accountOwnerUsername(req),
      label,
      { onCreated: id => {
        credentialId = id;
        try { audit.record(req,{action:'auth.webdav.create',targetType:'credential',targetId:id,result:'success'}); }
        catch (error) { throw Object.assign(new Error('Security audit is temporarily unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE', cause: error }); }
      } }
    );
    res.set('Cache-Control', 'no-store');
    res.status(201).json({
      id: credentialId,
      token,
      username: accountOwnerUsername(req),
      label,
      warning: 'Copy this token now. It cannot be retrieved again.'
    });
  } catch (error) {
    console.error('[DumpBox WebDAV credentials]', error.message);
    res.status(error.status || 400).json({ error: error.status === 503 ? 'Security audit is temporarily unavailable' : 'Could not create WebDAV credential',
      ...(error.code ? { code: error.code } : {}) });
  }
});

app.delete(['/api/webdav/credentials/:id', '/api/v1/webdav/credentials/:id'], auth, requireAccountOwner, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    return res.status(400).json({ error: 'Invalid credential ID' });
  }

  let revoked;
  try {
    revoked = webdavDomain.revokeCredential(id, accountOwnerUsername(req), { onRevoked: () => {
      try { audit.record(req,{action:'auth.webdav.revoke',targetType:'credential',targetId:id,result:'success'}); }
      catch (error) { throw Object.assign(new Error('Security audit is temporarily unavailable'), { status: 503, code: 'AUDIT_UNAVAILABLE', cause: error }); }
    } });
  } catch (error) {
    console.error('[DumpBox WebDAV credentials] Revocation failed:', error.message);
    return res.status(error.status || 503).json({ error: 'Could not revoke WebDAV credential', code: error.code || 'AUDIT_UNAVAILABLE' });
  }
  if (!revoked) return res.status(404).json({ error: 'Credential not found' });

  res.json({ ok: true });
});

// Mounted before the SPA fallback; device clients authenticate with Basic auth.
app.use('/webdav',(req,res,next)=>{
  if(!serverSettings.get().webdavEnabled)return res.status(503).json({error:'WebDAV is disabled by the server administrator'});
  next();
},webdavDomain.router());





function establishSession(req,res,user){
  req.session.regenerate(error=>{
   if(error){console.error('Session regeneration failed:',error);return res.status(500).json({error:'Could not establish session'})}
   req.session.user={...user};
   req.session.save(saveError=>{
    if(saveError){console.error('Session save failed:',saveError);return res.status(500).json({error:'Could not establish session'})}
    res.json({ok:true,user});
   });
  });
 }

function isLoopbackPeer(address){
 const peer=String(address||'');
 return peer.startsWith('127.')||peer==='::1'||peer==='::ffff:127.0.0.1';
}

app.post('/api/setup',(req,res,next)=>{
 // Check completion before any expensive password hashing so a completed
 // instance cannot be used to burn CPU, and so late callers get a cheap 409.
 try{
  if(db.prepare('SELECT id FROM users LIMIT 1').get())
   return res.status(409).json({error:'Setup already completed'});
 }catch(error){console.error('Setup completion check failed:',error);return res.status(500).json({error:'Could not complete setup'})}
 const peer=req.socket?.remoteAddress||req.ip||'unknown';
 if(!isLoopbackPeer(peer)&&process.env.DUMPBOX_ALLOW_REMOTE_SETUP!=='1')
  return res.status(403).json({error:'Initial setup must be completed from this host (loopback). Use SSH or a local console; do not expose setup remotely.'});
 let result;
 try{result=setupLimiter.consume(`setup|${peer.slice(0,160)}`,{windowMs:15*60*1000,maxRequests:8,blockMs:15*60*1000});}
 catch(error){
  console.error('Setup rate limiter unavailable:',error.message);
  res.set('Retry-After','900');
  return res.status(429).json({error:'Too many setup attempts. Try again later.'});
 }
 if(!result.allowed){
  res.set('Retry-After',String(result.retryAfterSeconds));
  return res.status(429).json({error:'Too many setup attempts. Try again later.'});
 }
 next();
},async(req,res)=>{
 const username=String(req.body?.username||'').trim();
 const password=String(req.body?.password||'');
 if(!/^[A-Za-z0-9_.-]{3,32}$/.test(username))
  return res.status(400).json({error:'Username must be 3–32 characters and use letters, numbers, dot, dash or underscore'});
 const passwordError=accountPasswordError(password);
 if(passwordError)
  return res.status(400).json({error:`${passwordError}.`});
 const hash=await bcrypt.hash(password,12);
 let user;
 try{
  const createFirstUser=db.transaction(()=>{
   if(db.prepare('SELECT id FROM users LIMIT 1').get())throw Object.assign(new Error('Setup already completed'),{status:409});
   const info=db.prepare('INSERT INTO users(username,password,role,enabled) VALUES(?,?,?,1)').run(username,hash,'ADMIN');
   const created={id:Number(info.lastInsertRowid),username,role:'ADMIN'};
   audit.record(req,{action:'auth.setup',actorUserId:created.id,targetType:'user',targetId:created.id,result:'success'});
   return created;
  }).immediate;
  user=createFirstUser();
 }catch(error){
  if(error.status===409)return res.status(409).json({error:error.message});
  console.error('Initial setup failed:',error);
  return res.status(500).json({error:'Could not complete setup'});
 }
 establishSession(req,res,user);
});

// Persist login failures so a process restart does not reset brute-force limits.
function loginRateLimit(req, res, next) {
 const key = String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 160);
 const state = authThrottle.check(key);
 if (state.blocked) {
  res.set('Retry-After', String(state.retryAfterSeconds));
  return res.status(429).json({ error: 'Too many failed sign-in attempts. Try again in a few minutes.' });
 }
 req.dumpboxLoginRateBucket = state.bucket;
 next();
}
app.post(['/api/login', '/api/v1/auth/login'],loginRateLimit,async(req,res)=>{
 const username=typeof req.body?.username==='string'?req.body.username.trim():'';
 const password=req.body?.password;
 const u=db.prepare('SELECT * FROM users WHERE username=?').get(username);
 const passwordMatches=await verifyLoginPassword({password,passwordHash:u?.password,accountEnabled:!!u?.enabled,
  compare:(candidate,hash)=>bcrypt.compare(candidate,hash),dummyHash:DUMMY_LOGIN_HASH});
 if(!u||!passwordMatches||!u.enabled) {
  authThrottle.recordFailure(req.dumpboxLoginRateBucket);
  audit.record(req,{action:'auth.login',targetType:'account',targetId:username,result:'failure'});
  return res.status(401).json({error:'Invalid login'});
 }
 authThrottle.recordSuccess(req.dumpboxLoginRateBucket);
 audit.record(req,{action:'auth.login',actorUserId:u.id,targetType:'user',targetId:u.id,result:'success'});
 db.prepare('UPDATE users SET last_login=? WHERE id=?')
   .run(new Date().toISOString(),u.id);
 establishSession(req,res,{id:u.id,username:u.username,role:u.role});
});


app.post('/api/account/password', auth, requireAccountOwner, async (req, res) => {
  try {
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    const newPasswordError = accountPasswordError(newPassword);
    if (newPasswordError) {
      return res.status(400).json({ error: `New ${newPasswordError[0].toLowerCase()}${newPasswordError.slice(1)}.` });
    }
    if (currentPassword === newPassword) {
      return res.status(400).json({ error: 'Choose a new password different from the current password.' });
    }
    const userId = accountOwnerId(req);
    if (!Number.isSafeInteger(userId) || userId < 1) {
      return res.status(401).json({ error: 'Please sign in again.' });
    }
    const verification=passwordVerifyThrottle.check(`account-password:${userId}:${req.ip}`);
    if(verification.blocked){
      res.set('Retry-After',String(verification.retryAfterSeconds));
      return res.status(429).json({error:'Too many password verification attempts. Try again later.'});
    }
    const user = db.prepare('SELECT id, password, enabled FROM users WHERE id = ?').get(userId);
    if (!user || !user.enabled) {
      return res.status(401).json({ error: 'Account is unavailable. Please sign in again.' });
    }
    if (!(await bcrypt.compare(currentPassword, user.password))) {
      passwordVerifyThrottle.recordFailure(verification.bucket);
      audit.record(req,{action:'auth.password_change',result:'failure'});
      return res.status(403).json({ error: 'Current password is incorrect.' });
    }
    passwordVerifyThrottle.recordSuccess(verification.bucket);
    const hash = await bcrypt.hash(newPassword, 12);
    const result = sessionsApi.setPasswordAndRevokeOtherSessions(db, {
      userId, expectedHash: user.password, nextHash: hash, currentSid: accountOwnerSessionId(req),
      onChanged: ({ revoked }) => {
        audit.record(req,{action:'auth.password_change',targetType:'user',targetId:userId,result:'success'});
        if (revoked) audit.record(req,{action:'auth.sessions.revoke_password_change',targetType:'session',targetId:String(revoked),result:'success'});
      }
    });
    if (!result.changed) {
      audit.record(req,{action:'auth.password_change',result:'failure'});
      return res.status(409).json({ error: 'Password changed elsewhere. Reload and try again.' });
    }
    return res.json({ ok: true });
  } catch (error) {
    console.error('Password change failed:', error);
    return res.status(error.status || 500).json({ error: error.status === 503 ? 'Security audit is temporarily unavailable.' : 'Could not change password.' });
  }
});

app.post('/api/logout',(req,res)=>{
 const actorUserId=Number(req.session?.user?.id);
 if(Number.isSafeInteger(actorUserId)&&actorUserId>0){
  try{
   const removed=sessionsApi.removeSessionWithAudit(db,req.sessionID,actorUserId,req,
    {action:'auth.logout',actorUserId,targetType:'user',targetId:actorUserId,result:'success'},audit);
   if(!removed)return res.status(401).json({error:'Session is no longer active'});
  }catch(error){
   console.error('[DumpBox logout] Could not atomically record logout:',error.message);
   return res.status(503).json({error:'Security audit is temporarily unavailable'});
  }
 }else{
  try{db.transaction(()=>audit.record(req,{action:'auth.logout',result:'success'})).immediate()}
  catch(error){
   console.error('[DumpBox logout] Could not record anonymous logout:',error.message);
   return res.status(503).json({error:'Security audit is temporarily unavailable'});
  }
 }
 req.session.destroy(error=>{
 if(error)console.error('Session store cleanup failed after logout:',error.message);
 res.clearCookie('connect.sid');
 res.json({ok:true});
 });
});

app.post('/api/devices',auth,requireAccountOwner,(req,res)=>{
 const deviceName=String(req.body?.name||'').trim();
 if(!deviceName||deviceName.length>80)return res.status(400).json({error:'Device name must be 1–80 characters'});
 let scopes;
 try{scopes=require('./core/device-scopes').normalizeDeviceScopes(req.body?.scopes)}
 catch(error){return res.status(error.status||400).json({error:error.message})}
 const token='dbx_dev_'+crypto.randomBytes(32).toString('base64url');
 const tokenHash=crypto.createHash('sha256').update(token).digest('hex');
 const createdAt=new Date().toISOString();
 try{
  const id=db.transaction(()=>{
   const result=db.prepare(`INSERT INTO device_credentials(user_id,device_name,token_hash,scopes,created_at)
    VALUES(?,?,?,?,?)`).run(accountOwnerId(req),deviceName,tokenHash,JSON.stringify(scopes),createdAt);
   audit.record(req,{action:'auth.device.create',targetType:'device',targetId:result.lastInsertRowid,result:'success'});
   return Number(result.lastInsertRowid);
  }).immediate();
  res.status(201).json({device:{id,name:deviceName,scopes,createdAt},token});
 }catch(error){
  console.error('[DumpBox devices] Creation rolled back:',error.message);
  res.status(error.status||503).json({error:'Could not create device credential'});
 }
});

app.get('/api/devices',auth,requireAccountOwner,(req,res)=>{
 try{
  const devices=db.transaction(()=>{
   const rows=db.prepare(`SELECT id,device_name AS name,scopes,created_at AS createdAt,
    last_used_at AS lastUsedAt,revoked_at AS revokedAt FROM device_credentials
    WHERE user_id=? ORDER BY created_at DESC`).all(accountOwnerId(req));
   audit.record(req,{action:'auth.devices.read',targetType:'device',result:'success'});
   return rows.map(device=>({...device,scopes:(()=>{try{return JSON.parse(device.scopes)}catch{return []}})()}));
  }).immediate();
  res.set('Cache-Control','private, no-store').json({devices});
 }catch(error){
  console.error('[DumpBox devices] Inventory withheld:',String(error.message||error).slice(0,160));
  res.status(503).set('Cache-Control','no-store').json({error:'Could not load device credentials',code:'AUDIT_UNAVAILABLE'});
 }
});

app.delete('/api/devices/:id',auth,requireAccountOwner,(req,res)=>{
 const id=Number(req.params.id);
 if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:'Invalid device ID'});
 const revokedAt=new Date().toISOString();
 try{
  const changed=db.transaction(()=>{
   const result=db.prepare(`UPDATE device_credentials SET revoked_at=?
    WHERE id=? AND user_id=? AND revoked_at IS NULL`).run(revokedAt,id,accountOwnerId(req));
   if(!result.changes)return false;
   audit.record(req,{action:'auth.device.revoke',targetType:'device',targetId:id,result:'success'});
   return true;
  }).immediate();
  if(!changed)return res.status(404).json({error:'Device not found'});
  res.json({ok:true,id,revokedAt});
 }catch(error){
  console.error('[DumpBox devices] Revocation rolled back:',error.message);
  res.status(error.status||503).json({error:'Could not revoke device credential'});
 }
});

app.get('/api/admin/audit',admin,(req,res)=>{
 const rawBefore=req.query.before;
 const rawLimit=req.query.limit===undefined?'100':String(req.query.limit);
 const beforeId=rawBefore==null?null:(/^[0-9]+$/.test(String(rawBefore))?Number(rawBefore):NaN);
 const limit=/^[0-9]+$/.test(rawLimit)?Number(rawLimit):NaN;
 if((beforeId!==null&&(!Number.isSafeInteger(beforeId)||beforeId<1))||!Number.isSafeInteger(limit)||limit<1||limit>200)
  return res.status(400).json({error:'Invalid audit pagination'});
 try{
  const items=audit.list({beforeId,limit});
  audit.record(req,{action:'admin.audit.read',result:'success'});
  res.set('Cache-Control','no-store').json({items});
 }catch(error){
  console.error('[DumpBox admin audit] Read failed:',String(error.message||error).slice(0,200));
  res.status(503).set('Cache-Control','no-store').json({error:'Could not read administrative audit events',code:'AUDIT_UNAVAILABLE'});
 }
});



app.get('/api/session',(req,res)=>{
 res.set('Cache-Control','no-store');
 const sendSession=()=>{
  const setup=!db.prepare('SELECT id FROM users LIMIT 1').get();
  let user=null;
  if(req.authPrincipal?.type==='device') user=req.authPrincipal.user;
  else if(req.session.user){
   const u=db.prepare('SELECT id,username,role,enabled FROM users WHERE id=?')
    .get(accountOwnerId(req));
   if(u&&u.enabled){
    user={id:u.id,username:u.username,role:u.role};
    req.session.user=user;
   }else{
    req.session.destroy(()=>{});
   }
  }
  res.json({setup,authenticated:!!user,user});
 };
 if(req.get('Authorization'))return auth(req,res,sendSession);
  if(req.headers.cookie?.includes('connect.sid=')&&!req.session.user)return sendSession();
  if(req.headers.cookie?.includes('connect.sid='))return auth(req,res,sendSession);
 sendSession();
});

// Keep unsupported versioned API calls in the machine-readable API contract
// instead of falling through to the single-page app or Express HTML 404.
require('./core/http-errors').mountApiNotFound(app);
app.use(require('./core/http-errors').createHttpErrorHandler());

/* ==================== FILE MANAGER / FOLDERS ==================== */



const DIST=path.join(ROOT,'frontend/dist');if(fs.existsSync(DIST)){const noStore=(req,res,next)=>{res.set('Cache-Control','no-store');next()};app.get(['/admin','/admin/'],noStore,(req,res)=>res.sendFile(path.join(DIST,'index.html')));app.use(express.static(DIST,{setHeaders(res,filePath){if(path.basename(filePath)==='index.html')res.setHeader('Cache-Control','no-store')}}));app.get(/.*/,noStore,(req,res)=>res.sendFile(path.join(DIST,'index.html')))}
const displayHost=HOST.includes(':')?`[${HOST}]`:HOST;
if (require.main === module) {
  const server=app.listen(PORT,HOST,()=>console.log('DUMPBOX running on http://'+displayHost+':'+PORT));
  const shutdown=require('./core/graceful-shutdown').createGracefulShutdown({
   server,
   queue:jobQueue,
   realtime,
   stopWorker:()=>clearInterval(jobWorkerTimer),
   // Stop every resource that can hold PID 1 open: session-store expiry timer,
   // the fanotify helper child (opt-in), and the reconciler's periodic scan.
   closeResources:()=>{
     closeSessionStores();
     fanotifyListener.stop();
     reconciler?.stop?.();
     clearTimeout(smbSyncTimer);
     smbView?.stop?.();
   },
   getActiveJobRun:()=>activeJobRun,
   closeDatabase:()=>db.close(),
   log:message=>console.log(message),
   timeoutMs:30_000
  });
  // Idempotent shutdown: createGracefulShutdown returns the same promise on
  // repeated signals, and keeping the listeners attached (rather than `once`)
  // prevents a second SIGTERM from ending the process mid-teardown.
  const handleSignal = signal => {
    shutdown(signal).then(result => {
      // Previously this handler used `once`, so a second SIGTERM (or SIGINT)
      // fell through to Node's default disposition and killed the process with
      // a non-zero status. Removing both listeners after the first teardown
      // keeps repeated signals from interrupting an in-flight shutdown.
      process.removeAllListeners('SIGTERM');
      process.removeAllListeners('SIGINT');
      return result;
    });
  };
  process.on('SIGTERM',()=>handleSignal('SIGTERM'));
  process.on('SIGINT',()=>handleSignal('SIGINT'));
} else {
  module.exports = { app };
}
