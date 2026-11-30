const fs = require('fs');
const path = require('path');

module.exports = function systemDomain({app, db, auth, admin, ACTIVE, ROOT, VERSION, audit = null}) {
  const recordAdminRead = (req, action, targetType, targetId = null) => {
   if(typeof audit?.record!=='function')throw Object.assign(new Error('Security audit service is unavailable'),{status:503,code:'AUDIT_UNAVAILABLE'});
   try{audit.record(req,{action,targetType,targetId,result:'success'})}
   catch(error){throw Object.assign(new Error('Security audit service is unavailable'),{status:503,code:'AUDIT_UNAVAILABLE',cause:error})}
  };
  app.get('/api/system',auth,(req,res)=>{let disk=null;try{const s=fs.statfsSync(ACTIVE);disk={total:s.blocks*s.bsize,free:s.bavail*s.bsize}}catch(e){}res.json({version:VERSION,node:process.version,platform:process.platform+' '+process.arch,uptime:Math.round(process.uptime()),storagePath:path.dirname(ACTIVE),disk})});
  
  app.get(['/api/storage', '/api/v1/storage'],auth,(req,res)=>{
   // System-wide totals are reserved for administrators. Ordinary users only
   // receive totals for files they own.
   const principal=req.authPrincipal?.user||req.session?.user;
   const isAdmin=String(principal?.role||'').toUpperCase()==='ADMIN';
   const uid=principal?.id;
   const scope=isAdmin?'':' AND user_id=?';
   const args=isAdmin?[]:[uid];
   const active=db.prepare(`SELECT COALESCE(SUM(size),0) n,COUNT(*) c FROM files WHERE trashed_at IS NULL${scope}`).get(...args);
   const trash=db.prepare(`SELECT COALESCE(SUM(size),0) n,COUNT(*) c FROM files WHERE trashed_at IS NOT NULL${scope}`).get(...args);
   const byType=db.prepare(`SELECT CASE WHEN mime LIKE 'image/%' THEN 'image' WHEN mime LIKE 'video/%' THEN 'video' WHEN mime LIKE 'audio/%' THEN 'audio' WHEN mime='application/pdf' THEN 'pdf' ELSE 'other' END type,COUNT(*) c,COALESCE(SUM(size),0) n FROM files WHERE trashed_at IS NULL${scope} GROUP BY type`).all(...args);
   // Mirror quota.js accounting: external provider bytes and live reservations
   // count against quota, so they must appear in storage reporting too.
   const provider=db.prepare(`SELECT COALESCE(SUM(size),0) n FROM storage_provider_usage WHERE 1=1${scope}`).get(...args);
   const reserved=db.prepare(`SELECT COALESCE(SUM(bytes),0) n FROM quota_reservations WHERE expires_at>?${scope}`).get(Date.now(),...args);
   res.json({active,trash,byType,provider,reserved});
  });

  app.get('/api/admin/storage/volumes',admin,async (req,res)=>{
   try{
    const host=require('./host-adapter');
    const port=host.getHostPort();
    const settings=require('./server-settings');
    const managedRoot={name:'DumpBox managed storage',path:path.dirname(ACTIVE)};
    const data={
     host:{id:port.id,info:await port.info(),paths:port.paths},
     mounts:host.discoverMounts(),
     roots:host.configuredRootStatus([managedRoot]),
     mutations:[]
    };
    recordAdminRead(req,'admin.storage.volumes.read','storage','volumes');
    res.json(data);
   }catch(error){
    res.status(error.status||503).json({error:'Could not inspect storage volumes',code:error.code||'STORAGE_INVENTORY_UNAVAILABLE'});
   }
  });

  app.get('/api/admin/host/capabilities',admin,(req,res)=>{
   try{
    const port=require('./host-adapter').getHostPort();
    const data={id:port.id,capabilities:port.capabilities(),paths:port.paths};
    recordAdminRead(req,'admin.host.capabilities.read','host',port.id);
    res.set('Cache-Control','no-store').json(data);
   }catch(error){
    res.status(error.status||503).json({error:'Could not inspect host capabilities',code:error.code||'HOST_CAPABILITIES_UNAVAILABLE'});
   }
  });
  
  
  
};
