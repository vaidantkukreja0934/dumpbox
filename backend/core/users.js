const bcrypt = require('bcryptjs');
const { setPasswordAndRevokeOtherSessions } = require('./sessions');
const { deleteUser } = require('./user-admin-service');
const { requireAccountOwner, accountOwnerId, accountOwnerSessionId } = require('./account-principal');
const { accountPasswordError } = require('./password-policy');

module.exports = function usersDomain({app, db, auth, admin, audit, DATA, passwordThrottle}) {
  const recordProfileAudit = (req, action, userId, targetType = 'user') => {
   if(typeof audit?.record!=='function')throw Object.assign(new Error('Security audit service is unavailable'),{status:503,code:'AUDIT_UNAVAILABLE'});
   try{return audit.record(req,{action,targetType,targetId:userId,result:'success'})}
   catch(error){throw Object.assign(new Error('Security audit service is unavailable'),{status:503,code:'AUDIT_UNAVAILABLE',cause:error})}
  };
  const recordAdminUserAudit = (req, action, userId) => {
   if(typeof audit?.record!=='function')throw Object.assign(new Error('Security audit service is unavailable'),{status:503,code:'AUDIT_UNAVAILABLE'});
   try{return audit.record(req,{action,targetType:'user',targetId:userId,result:'success'})}
   catch(error){throw Object.assign(new Error('Security audit service is unavailable'),{status:503,code:'AUDIT_UNAVAILABLE',cause:error})}
  };
  const recordAdminReadAudit = (req, action, targetType, targetId = null) => {
   if(typeof audit?.record!=='function')throw Object.assign(new Error('Security audit service is unavailable'),{status:503,code:'AUDIT_UNAVAILABLE'});
   try{return audit.record(req,{action,targetType,targetId,result:'success'})}
   catch(error){throw Object.assign(new Error('Security audit service is unavailable'),{status:503,code:'AUDIT_UNAVAILABLE',cause:error})}
  };
app.get('/api/profile',auth,(req,res)=>{
   const userId=Number(req.authPrincipal?.user?.id??req.session?.user?.id);
   const u=db.prepare('SELECT id,username,avatar,role,enabled,quota_bytes,created_at,last_login FROM users WHERE id=?').get(userId);
   if(!u)return res.status(404).json({error:'User not found'});
   res.json(u);
  });
  
  app.post('/api/profile/avatar',auth,(req,res)=>{
   const userId=Number(req.authPrincipal?.user?.id??req.session?.user?.id);
   const avatar=String(req.body?.avatar||'');
   if(!avatar)return res.status(400).json({error:'No image provided'});
   if(avatar.length>900000)return res.status(400).json({error:'Image is too large'});
   if(!/^data:image\/(png|jpeg|jpg|webp);base64,/.test(avatar))
     return res.status(400).json({error:'Unsupported image'});
   try{db.transaction(()=>{
    const changed=db.prepare('UPDATE users SET avatar=? WHERE id=? AND enabled=1').run(avatar,userId).changes;
    if(!changed)throw Object.assign(new Error('User not found'),{status:404});
    recordProfileAudit(req,'account.avatar_change',userId);
   }).immediate()}catch(error){return res.status(error.status||503).json({error:error.status===404?error.message:'Could not save avatar'})}
   res.json({ok:true,avatar});
  });
  
  app.post('/api/profile/username',auth,requireAccountOwner,async(req,res)=>{
   const username=String(req.body?.username||'').trim();
   const password=String(req.body?.password||'');
   if(!username||username.length<3||username.length>32)
     return res.status(400).json({error:'Username must be 3–32 characters'});
   if(!password)return res.status(400).json({error:'Current password required'});
   const u=db.prepare('SELECT * FROM users WHERE id=?').get(accountOwnerId(req));
   const verification=passwordThrottle?.check(`username-change:${u?.id}:${req.ip}`);
   if(verification?.blocked){res.set('Retry-After',String(verification.retryAfterSeconds));return res.status(429).json({error:'Too many password verification attempts. Try again later'});}
   if(!u||!(await bcrypt.compare(password,u.password))){
    if(verification)passwordThrottle?.recordFailure(verification.bucket);
    audit?.record(req,{action:'account.username_change',result:'failure'});
     return res.status(401).json({error:'Current password is incorrect'});
   }
   passwordThrottle?.recordSuccess(verification?.bucket);
   let result;
   try{result=db.transaction(()=>{
    const current=db.prepare('SELECT password,enabled FROM users WHERE id=?').get(u.id);
    if(!current||!current.enabled||current.password!==u.password)return 'account-changed';
    if(db.prepare('SELECT id FROM users WHERE username=? AND id<>?').get(username,u.id))return 'username-exists';
    if(db.prepare('UPDATE users SET username=? WHERE id=? AND enabled=1').run(username,u.id).changes!==1)return 'account-changed';
    recordProfileAudit(req,'account.username_change',u.id);
    return 'changed';
   }).immediate()}catch(error){
    if(/SQLITE_CONSTRAINT_(UNIQUE|PRIMARYKEY)/.test(error.code||''))return res.status(409).json({error:'Username already exists'});
    return res.status(error.status||503).json({error:'Could not update username'});
   }
   if(result==='username-exists')return res.status(409).json({error:'Username already exists'});
   if(result!=='changed')return res.status(409).json({error:'Account changed during this request'});
   if(req.authPrincipal?.type==='session')req.session.user.username=username;
   res.json({ok:true,username});
  });
  
  app.post('/api/profile/password',auth,requireAccountOwner,async(req,res)=>{
   const current=String(req.body?.currentPassword||'');
   const next=String(req.body?.newPassword||'');
   const nextError=accountPasswordError(next);
   if(nextError)return res.status(400).json({error:`New ${nextError[0].toLowerCase()}${nextError.slice(1)}.`});
   if(next===current)return res.status(400).json({error:'Choose a new password different from the current password'});
   const u=db.prepare('SELECT * FROM users WHERE id=?').get(accountOwnerId(req));
   const verification=passwordThrottle?.check(`profile-password:${u?.id}:${req.ip}`);
   if(verification?.blocked){res.set('Retry-After',String(verification.retryAfterSeconds));return res.status(429).json({error:'Too many password verification attempts. Try again later'});}
   if(!u||!(await bcrypt.compare(current,u.password))){
    if(verification)passwordThrottle?.recordFailure(verification.bucket);
    audit?.record(req,{action:'account.password_change',result:'failure'});
     return res.status(401).json({error:'Current password is incorrect'});
   }
   passwordThrottle?.recordSuccess(verification?.bucket);
   const hash=await bcrypt.hash(next,12);
   let update;
   try{update=setPasswordAndRevokeOtherSessions(db,{userId:u.id,expectedHash:u.password,nextHash:hash,currentSid:accountOwnerSessionId(req),
    onChanged:({revoked})=>{
     recordProfileAudit(req,'account.password_change',u.id);
     if(revoked)recordProfileAudit(req,'auth.sessions.revoke_password_change',String(revoked),'session');
    }});}catch(error){return res.status(error.status||503).json({error:'Could not change password'})}
   if(!update.changed)return res.status(409).json({error:'Password changed elsewhere. Reload and try again.'});
   res.json({ok:true});
  });
  
  app.delete('/api/profile/avatar',auth,(req,res)=>{
   const userId=Number(req.authPrincipal?.user?.id??req.session?.user?.id);
   try{db.transaction(()=>{
    const changed=db.prepare('UPDATE users SET avatar=NULL WHERE id=? AND enabled=1').run(userId).changes;
    if(!changed)throw Object.assign(new Error('User not found'),{status:404});
    recordProfileAudit(req,'account.avatar_remove',userId);
   }).immediate();res.json({ok:true})}
   catch(error){res.status(error.status||503).json({error:error.status===404?error.message:'Could not remove avatar'})}
  });
  
  function adminUserRow(u){
   return {
    id:u.id,
    username:u.username,
    role:u.role,
    enabled:!!u.enabled,
    quotaBytes:u.quota_bytes,
    createdAt:u.created_at,
    lastLogin:u.last_login,
    avatar:u.avatar||null
   };
  }
  
  app.get('/api/admin/overview',admin,(req,res)=>{
   try{
    const data=db.transaction(()=>{
     const users=db.prepare('SELECT COUNT(*) c FROM users').get().c;
     const enabled=db.prepare('SELECT COUNT(*) c FROM users WHERE enabled=1').get().c;
     const admins=db.prepare("SELECT COUNT(*) c FROM users WHERE role='ADMIN' AND enabled=1").get().c;
     const files=db.prepare('SELECT COUNT(*) c,COALESCE(SUM(size),0) n FROM files WHERE trashed_at IS NULL').get();
     const trash=db.prepare('SELECT COUNT(*) c,COALESCE(SUM(size),0) n FROM files WHERE trashed_at IS NOT NULL').get();
     const shares=db.prepare('SELECT COUNT(*) c FROM shares WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)').get(new Date().toISOString()).c;
     recordAdminReadAudit(req,'admin.overview.read','admin_overview','summary');
     return {users,enabled,admins,activeFiles:{count:files.c,bytes:files.n},trash:{count:trash.c,bytes:trash.n},activeShares:shares};
    }).immediate();
    res.json(data);
   }catch(e){
    console.error('admin overview error',String(e.message||e).slice(0,200));
    res.status(e.status||500).json({error:'Could not load admin overview',...(e.code?{code:e.code}:{})});
   }
  });
  
  app.get('/api/admin/users',admin,(req,res)=>{
   try{
    const rows=db.transaction(()=>{
     const users=db.prepare('SELECT * FROM users ORDER BY id ASC').all();
     recordAdminReadAudit(req,'admin.users.list','user');
     return users;
    }).immediate();
    res.json({users:rows.map(adminUserRow)});
   }catch(e){
    res.status(e.status||500).json({error:'Could not load users',...(e.code?{code:e.code}:{})});
   }
  });
  
  app.post('/api/admin/users',admin,async(req,res)=>{
   try{
    const username=String(req.body?.username||'').trim();
    const password=String(req.body?.password||'');
    const role=req.body?.role==='ADMIN'?'ADMIN':'USER';
    const quotaGb=Number(req.body?.quotaGb??50);
  
    if(!/^[A-Za-z0-9_.-]{3,32}$/.test(username))
     return res.status(400).json({error:'Username must be 3–32 characters and use letters, numbers, dot, dash or underscore'});
    const passwordError=accountPasswordError(password);
    if(passwordError)
     return res.status(400).json({error:`${passwordError}.`});
    if(!Number.isFinite(quotaGb)||quotaGb<1||quotaGb>10000)
     return res.status(400).json({error:'Quota must be between 1 GB and 10000 GB'});
    if(db.prepare('SELECT id FROM users WHERE username=?').get(username))
     return res.status(409).json({error:'Username already exists'});
  
    const hash=await bcrypt.hash(password,12);
    const quota=Math.round(quotaGb*1024*1024*1024);
    const u=db.transaction(()=>{
     const info=db.prepare(`
      INSERT INTO users(username,password,role,enabled,quota_bytes,created_at)
      VALUES(?,?,?,?,?,?)
     `).run(username,hash,role,1,quota,new Date().toISOString());
     const created=db.prepare('SELECT * FROM users WHERE id=?').get(info.lastInsertRowid);
     recordAdminUserAudit(req,'admin.user.create',created.id);
     return created;
    }).immediate();
    res.json({ok:true,user:adminUserRow(u)});
   }catch(e){
    if(e.code==='SQLITE_CONSTRAINT_UNIQUE')return res.status(409).json({error:'Username already exists'});
    console.error('admin create user error',e);
    const status=e.status||500;
    res.status(status).json({error:status>=500?'Could not create user':e.message,...(e.code?{code:e.code}:{})});
   }
  });
  
  app.patch('/api/admin/users/:id',admin,async(req,res)=>{
   try{
    const id=Number(req.params.id);
    if(!Number.isInteger(id)||id<1)return res.status(400).json({error:'Invalid user'});
    const changes=req.body||{};
    if(!changes||typeof changes!=='object'||Array.isArray(changes))return res.status(400).json({error:'Invalid user changes'});
    const allowed=new Set(['role','enabled','quotaGb','password']);
    if(Object.keys(changes).some(key=>!allowed.has(key)))return res.status(400).json({error:'Unsupported user change'});
    if(changes.role!==undefined&&!['ADMIN','USER'].includes(changes.role))return res.status(400).json({error:'Invalid role'});
    if(changes.enabled!==undefined&&typeof changes.enabled!=='boolean'&&changes.enabled!==0&&changes.enabled!==1)return res.status(400).json({error:'Invalid enabled state'});
    if(changes.password!==undefined){
     const pwd=String(changes.password);
     const pwdError=accountPasswordError(pwd);
     if(pwdError)return res.status(400).json({error:`New ${pwdError[0].toLowerCase()}${pwdError.slice(1)}.`});
    }
    let quotaBytes;
    if(changes.quotaGb!==undefined){
     const gb=Number(changes.quotaGb);
     if(!Number.isFinite(gb)||gb<1||gb>10000)return res.status(400).json({error:'Quota must be between 1 GB and 10000 GB'});
     quotaBytes=Math.round(gb*1024*1024*1024);
    }
    const nextHash=changes.password===undefined?null:await bcrypt.hash(String(changes.password),12);
    const updated=db.transaction(()=>{
     const current=db.prepare('SELECT * FROM users WHERE id=?').get(id);
     if(!current)throw Object.assign(new Error('User not found'),{status:404});
     if(nextHash!==null){
      const result=setPasswordAndRevokeOtherSessions(db,{userId:id,expectedHash:current.password,nextHash,currentSid:req.sessionID,
       onChanged:()=>recordAdminUserAudit(req,'admin.user.password_reset',id)});
      if(!result.changed)throw Object.assign(new Error('Could not update password'),{status:409});
     }
     const role=changes.role===undefined?current.role:changes.role;
     const enabled=changes.enabled===undefined?Number(current.enabled):(changes.enabled?1:0);
     if(id===Number(req.session.user.id)&&!enabled)throw Object.assign(new Error('You cannot disable your own account'),{status:400});
     const otherAdmins=db.prepare("SELECT COUNT(*) c FROM users WHERE id<>? AND role='ADMIN' AND enabled=1").get(id).c;
     if(Number(otherAdmins)+(role==='ADMIN'&&enabled?1:0)<1)throw Object.assign(new Error('Cannot remove the last active admin'),{status:400});
     db.prepare('UPDATE users SET role=?,enabled=?,quota_bytes=? WHERE id=?')
      .run(role,enabled,quotaBytes===undefined?current.quota_bytes:quotaBytes,id);
     if(Number(current.enabled)===1&&enabled===0)require('./sessions').revokeUserCredentials(db,id);
     recordAdminUserAudit(req,'admin.user.update',id);
     return db.prepare('SELECT * FROM users WHERE id=?').get(id);
    }).immediate();
    res.json({ok:true,user:adminUserRow(updated)});
   }catch(e){
    if(e.status)return res.status(e.status).json({error:e.status>=500?'Could not update user':e.message,...(e.code?{code:e.code}:{})});
    console.error('admin update user error',e);
    res.status(500).json({error:'Could not update user'});
   }
  });
  
  app.delete(['/api/admin/users/:id', '/api/v1/admin/users/:id'],admin,(req,res)=>{
   try{
    let victimUsername = null;
    try {
      const victim = db.prepare('SELECT username FROM users WHERE id=?').get(req.params.id);
      victimUsername = victim ? victim.username : null;
    } catch {}
    deleteUser(db, req.params.id, {
     actorUserId: req.session.user.id,
     recordAudit: id => recordAdminUserAudit(req,'admin.user.delete',id)
    });
    try { require('./appearance').cleanupUserFonts(DATA, req.params.id); } catch (err) {
      console.error('Font cleanup failed for deleted account:', err.message);
    }
    if (victimUsername) {
      try {
        require('./smb-controller').queueSmbRevocation(db, victimUsername, 'account deleted');
      } catch (revocationError) {
        console.error('SMB revocation queue failed for deleted account:', revocationError.message);
      }
    }
    res.json({ok:true});
   }catch(e){
    if(e.status)return res.status(e.status).json({
      error:e.message,
      ...(e.code?{code:e.code}:{}),
      ...(e.owned?{owned:e.owned}:{})
    });
    console.error('admin delete user error',e);
    res.status(500).json({error:'Could not delete user'});
   }
  });
  
  
};
