'use strict';
/* DumpBox Notes — schema, API, sharing, versions, export.
 * Mounted from server.js:  require('./notes')({app,db,auth,bcrypt,parseShareOptions,upload,ensureFolderTree,ACTIVE,TRASH})
 * Notes are stored as Markdown (the source of truth). HTML is only ever produced on the server
 * by rendering Markdown and then sanitising it. */
const crypto=require('crypto');
const fs=require('fs');
const path=require('path');
const {Marked}=require('marked');
const sanitizeHtml=require('sanitize-html');
const {verifyStoredPassword}=require('./core/password-verification');
const {sendManagedFile}=require('./core/managed-file-http');
const {parseExpirySeconds}=require('./core/share-expiry');

const TITLE_MAX=200,BODY_MAX=300000,VERSION_KEEP=100,VERSION_GAP_MS=10*60*1000,ACTIVITY_GAP_MS=5*60*1000;
const ATTACH_FOLDER='Note attachments';
const SORTS={
 updated_desc:'n.updated_at DESC,n.id DESC',updated_asc:'n.updated_at ASC,n.id ASC',
 created_desc:'n.created_at DESC,n.id DESC',created_asc:'n.created_at ASC,n.id ASC',
 title_asc:"n.title COLLATE NOCASE ASC,n.id ASC",title_desc:"n.title COLLATE NOCASE DESC,n.id DESC"
};

class HttpError extends Error{constructor(status,message,extra){super(message);this.status=status;this.extra=extra||{}}}
const bad=(m)=>new HttpError(400,m);

/* ---------- text helpers ---------- */
function unescapeWiki(s){return String(s||'').replace(/\\\[\\\[/g,'[[').replace(/\\\]\\\]/g,']]')}
function plainText(md,keepLines){
 let t=unescapeWiki(md);
 t=t.replace(/```[^\n]*\n([\s\S]*?)```/g,'$1');
 t=t.replace(/!\[([^\]]*)\]\([^)]*\)/g,'$1');
 t=t.replace(/\[([^\]]*)\]\([^)]*\)/g,'$1');
 t=t.replace(/\[\[([^\]\n]+)\]\]/g,'$1');
 t=t.replace(/<\/?[a-zA-Z][^>]*>/g,'');
 t=t.replace(/^\s{0,3}#{1,6}\s+/gm,'').replace(/^\s*>\s?/gm,'');
 t=t.replace(/^\s*([-*+]|\d+\.)\s+(\[[ xX]\]\s+)?/gm,(m,a,b)=>b?(/x/i.test(b)?'[x] ':'[ ] '):'');
 t=t.replace(/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/gm,'');
 t=t.replace(/\|/g,' ').replace(/(\*\*|__|~~|==|\+\+|`)/g,'').replace(/(^|[\s(])[*_]+|[*_]+(?=[\s).,;:!?]|$)/g,'$1');
 t=t.replace(/^\s*(-{3,}|\*{3,}|_{3,})\s*$/gm,'');
 return keepLines?t.replace(/[ \t]+\n/g,'\n').replace(/\n{3,}/g,'\n\n').trim():t.replace(/\s+/g,' ').trim();
}
const wordCount=t=>{const m=String(t).match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu);return m?m.length:0};
function extractLinks(body){
 const out=new Set(),re=/\[\[([^\[\]\n]{1,200})\]\]/g;let m;const src=unescapeWiki(body);
 while((m=re.exec(src)))out.add(m[1].trim().toLowerCase());
 out.delete('');return [...out].slice(0,200);
}
function extractFileIds(body){
 const out=new Set(),re=/\/api\/files\/(\d+)\/(?:preview|download)/g;let m;
 while((m=re.exec(body)))out.add(Number(m[1]));
 return [...out].slice(0,200);
}
const cleanName=(v,max,label)=>{
 const s=String(v==null?'':v).replace(/[\u0000-\u001f]/g,' ').replace(/\s+/g,' ').trim();
 if(!s)throw bad(label+' cannot be empty');
 if(s.length>max)throw bad(label+' is too long (max '+max+' characters)');
 return s;
};
const cleanTag=v=>{
 const s=String(v==null?'':v).replace(/[\u0000-\u001f,]/g,' ').replace(/^#+/,'').replace(/\s+/g,' ').trim();
 if(!s)throw bad('Tag cannot be empty');
 if(s.length>40)throw bad('Tag is too long (max 40 characters)');
 return s;
};
const validDate=s=>{
 if(typeof s!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(s))return false;
 const [y,m,d]=s.split('-').map(Number),dt=new Date(Date.UTC(y,m-1,d));
 return dt.getUTCFullYear()===y&&dt.getUTCMonth()===m-1&&dt.getUTCDate()===d;
};

/* ---------- built-in templates ---------- */
const BUILTIN_TEMPLATES=[
 {id:'builtin:blank',name:'Blank',description:'Start with an empty note',title:'',body:''},
 {id:'builtin:meeting',name:'Meeting Notes',description:'Agenda, discussion and action items',title:'Meeting — {{date}}',
  body:'**Date:** {{date}}\n**Attendees:** \n\n## Agenda\n\n- \n\n## Discussion\n\n\n\n## Decisions\n\n- \n\n## Action items\n\n- [ ] \n'},
 {id:'builtin:todo',name:'Todo List',description:'A simple checklist',title:'Todo',
  body:'## Today\n\n- [ ] \n- [ ] \n- [ ] \n\n## Later\n\n- [ ] \n'},
 {id:'builtin:project',name:'Project Notes',description:'Goal, scope, milestones and open questions',title:'Project — ',
  body:'## Goal\n\n\n\n## Scope\n\n- \n\n## Milestones\n\n- [ ] \n\n## Open questions\n\n- \n\n## Log\n\n'},
 {id:'builtin:study',name:'Study Notes',description:'Topic, key points, questions and review',title:'Study — ',
  body:'**Topic:** \n**Source:** \n\n## Key points\n\n- \n\n## Details\n\n\n\n## Questions\n\n- \n\n## Quick review\n\n- [ ] \n'},
 {id:'builtin:daily',name:'Daily Note',description:'A page for today: plan, notes and reflection',title:'{{date}}',
  body:'Plan the day, capture notes as you go, then reflect. Edit or delete any of this text.\n\n## Plan for {{date}}\nWhat do you want to get done?\n\n- [ ] First task\n\n## Notes\nAnything worth remembering as the day goes on.\n\n\n\n## Reflection\nWhat went well, and what would you change?\n\n'},
 {id:'builtin:tech',name:'Technical Documentation',description:'Overview, setup, usage and reference',title:'Docs — ',
  body:'## Overview\n\n\n\n## Requirements\n\n- \n\n## Setup\n\n```bash\n\n```\n\n## Usage\n\n\n\n## Reference\n\n| Name | Description |\n| --- | --- |\n|  |  |\n\n## Troubleshooting\n\n'}
];
const fillTemplate=(s,date)=>String(s||'').replace(/\{\{date\}\}/g,date);

/* ---------- Markdown → safe HTML ---------- */
const md=new Marked({gfm:true,breaks:false});
md.use({extensions:[
 {name:'mark',level:'inline',start:s=>s.indexOf('=='),
  tokenizer(src){const m=/^==(?!=)([^\n]+?)==(?!=)/.exec(src);if(m)return{type:'mark',raw:m[0],tokens:this.lexer.inlineTokens(m[1])}},
  renderer(t){return '<mark>'+this.parser.parseInline(t.tokens)+'</mark>'}},
 {name:'wikilink',level:'inline',start:s=>s.indexOf('[['),
  tokenizer(src){const m=/^\\?\[\\?\[([^\[\]\n]{1,200}?)\\?\]\\?\]/.exec(src);if(m)return{type:'wikilink',raw:m[0],text:m[1].trim()}},
  renderer(t){return '<span class="wikilink">'+t.text.replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))+'</span>'}}
]});
const FILE_URL=/^(?:\/dumpbox)?\/api\/(?:files\/\d+\/(?:preview|download)|public\/note\/[A-Za-z0-9_-]{20,100}\/file\/\d+\?[A-Za-z0-9=&_%.-]{1,200})$/;
function sanitize(html){
 return sanitizeHtml(html,{
  allowedTags:['h1','h2','h3','h4','h5','h6','p','br','hr','ul','ol','li','blockquote','pre','code','em','strong','del','s','u','mark','a','img','table','thead','tbody','tr','th','td','input','span','sup','sub'],
  allowedAttributes:{a:['href','title','rel','target'],img:['src','alt','title'],input:['type','checked','disabled'],code:['class'],th:['align'],td:['align'],span:['class'],ol:['start']},
  allowedClasses:{code:[/^language-[\w+-]{1,20}$/],span:['wikilink']},
  allowedSchemes:['http','https','mailto'],allowedSchemesByTag:{img:[]},allowProtocolRelative:false,
  allowedSchemesAppliedToAttributes:['href'],
  transformTags:{a:(tag,attribs)=>({tagName:'a',attribs:{...attribs,rel:'noopener noreferrer nofollow',target:'_blank'}}),
   input:(tag,attribs)=>({tagName:'input',attribs:{type:'checkbox',disabled:'disabled',...(attribs.checked!==undefined?{checked:'checked'}:{})}})},
  exclusiveFilter:f=>f.tag==='img'&&!FILE_URL.test(f.attribs.src||'')
 });
}
const renderMarkdown=src=>sanitize(md.parse(unescapeWiki(src)));

/* ---------- mount ---------- */
module.exports=function mountNotes({app,db,auth,bcrypt,parseShareOptions,upload,ensureFolderTree,ACTIVE,TRASH,throttle,audit,uploadMaxBytes=2*1024**3,uniqueStoredName}){
 const auditEvent=(req,event)=>{
  if(typeof audit?.record!=='function')throw new HttpError(503,'Security audit is temporarily unavailable');
  try{return audit.record(req,event)}
  catch(error){throw new HttpError(503,'Security audit is temporarily unavailable',{code:'AUDIT_UNAVAILABLE'})}
 };
 const {createManagedFileStore}=require('./core/managed-file-store');
 const {createUploadQuotaMiddleware,releaseQuotaReservation}=require('./core/quota');
 const {commitUploadedFiles}=require('./core/file-upload');
 const managedFiles=createManagedFileStore({activeRoot:ACTIVE,trashRoot:TRASH});
 const reserveNoteUpload=createUploadQuotaMiddleware(db,{
  userId:req=>req.session?.user?.id,operation:'note-attachment-upload',
  maxBodyBytes:Number(uploadMaxBytes)*10+1024*1024
 });
 /* The notes tables and indexes are installed by the versioned database migrations. */

 let hasFts=true;
 try{db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(title,body_text,tags,tokenize='trigram')")}
 catch(e){hasFts=false;console.warn('[notes] FTS5 trigram unavailable, falling back to LIKE search:',e.message)}

 const tagsOf=id=>db.prepare('SELECT t.name FROM note_tag_map m JOIN note_tags_def t ON t.id=m.tag_id WHERE m.note_id=? ORDER BY t.name COLLATE NOCASE').all(id).map(r=>r.name);
 function ftsSet(id){
  if(!hasFts)return;
  const n=db.prepare('SELECT id,title,body_text FROM notes WHERE id=?').get(id);
  db.prepare('DELETE FROM notes_fts WHERE rowid=?').run(id);
  if(n)db.prepare('INSERT INTO notes_fts(rowid,title,body_text,tags) VALUES(?,?,?,?)').run(id,n.title,n.body_text,tagsOf(id).join(' '));
 }
 function ftsDelete(id){if(hasFts)db.prepare('DELETE FROM notes_fts WHERE rowid=?').run(id)}

 // One-time backfill for notes created by the old plain-text Notes feature.
 db.transaction(()=>{
  const rows=db.prepare('SELECT id,body,updated_at FROM notes WHERE activity_at IS NULL').all();
  for(const r of rows){
   // Legacy notes were plain text where a single newline mattered; keep those as Markdown hard breaks.
   const body=r.body.replace(/(?<![\n ])\n(?!\n)/g,'  \n'),t=plainText(body);
   db.prepare('UPDATE notes SET body=?,body_text=?,word_count=?,activity_at=? WHERE id=?').run(body,t,wordCount(t),r.updated_at,r.id);
  }
 })();
 if(hasFts){
  const a=db.prepare('SELECT COUNT(*) c FROM notes').get().c,b=db.prepare('SELECT COUNT(*) c FROM notes_fts').get().c;
  if(a!==b)db.transaction(()=>{db.exec('DELETE FROM notes_fts');for(const r of db.prepare('SELECT id FROM notes').all())ftsSet(r.id)})();
 }

 /* per-install secret for signed public file links */
 let SECRET=db.prepare("SELECT value FROM note_settings WHERE key='file_secret'").get()?.value;
 if(!SECRET){SECRET=crypto.randomBytes(32).toString('hex');db.prepare("INSERT OR IGNORE INTO note_settings(key,value) VALUES('file_secret',?)").run(SECRET);SECRET=db.prepare("SELECT value FROM note_settings WHERE key='file_secret'").get().value}
 const sign=(token,what,exp)=>crypto.createHmac('sha256',SECRET).update(token+'|'+what+'|'+exp).digest('base64url').slice(0,32);
 const signOk=(token,what,exp,k)=>{
  const e=Number(exp);if(!Number.isFinite(e)||e<Date.now()||typeof k!=='string'||k.length!==32)return false;
  const a=Buffer.from(sign(token,what,e)),b=Buffer.from(k);return a.length===b.length&&crypto.timingSafeEqual(a,b);
 };

 /* ----- helpers ----- */
 const route=fn=>async(req,res)=>{
  try{await fn(req,res)}
  catch(e){
   if(e instanceof HttpError)return res.status(e.status).json({error:e.message,...e.extra});
   console.error('[notes]',req.method,req.path,e&&e.stack||e);
   if(!res.headersSent)res.status(500).json({error:'Something went wrong. Please try again.'});
  }
 };
 const uid=req=>Number(req.authPrincipal?.user?.id??req.session?.user?.id);
 const idParam=(v,label)=>{const n=Number(v);if(!Number.isInteger(n)||n<1)throw new HttpError(404,(label||'Note')+' not found');return n};
 function own(req,{trashed}={}){
  const n=db.prepare('SELECT * FROM notes WHERE id=? AND user_id=?').get(idParam(req.params.id),uid(req));
  if(!n)throw new HttpError(404,'Note not found');
  if(n.trashed_at&&!trashed)throw new HttpError(409,'This note is in the Trash. Restore it to edit.',{code:'trashed'});
  return n;
 }
 const SHARE_ACTIVE="EXISTS(SELECT 1 FROM note_shares s WHERE s.note_id=n.id AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at>@now) AND (s.max_views IS NULL OR s.view_count<s.max_views))";
 const nowIso=()=>new Date().toISOString();
 const notebookOwned=(userId,id)=>{
  if(id===null||id===undefined||id==='')return null;
  const n=Number(id);
  if(!Number.isInteger(n)||!db.prepare('SELECT 1 FROM notebooks WHERE id=? AND user_id=?').get(n,userId))throw bad('Notebook not found');
  return n;
 };
 function fullNote(n){
  const shared=!!db.prepare("SELECT 1 FROM note_shares s WHERE s.note_id=? AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at>?) AND (s.max_views IS NULL OR s.view_count<s.max_views)").get(n.id,nowIso());
  return {id:n.id,title:n.title,body:n.body,notebookId:n.notebook_id,pinned:!!n.pinned,favorite:!!n.favorite,archived:!!n.archived,trashedAt:n.trashed_at,
   revision:n.revision,createdAt:n.created_at,updatedAt:n.updated_at,dailyDate:n.daily_date,wordCount:n.word_count,charCount:n.body_text.length,
   readingMinutes:Math.max(1,Math.round(n.word_count/220)),tags:tagsOf(n.id),shared,
   versionCount:db.prepare('SELECT COUNT(*) c FROM note_versions WHERE note_id=?').get(n.id).c,
   attachmentCount:db.prepare('SELECT COUNT(*) c FROM note_attachments WHERE note_id=?').get(n.id).c};
 }
 function listRows(rows,userId){
  if(!rows.length)return [];
  const ids=rows.map(r=>r.id),ph=ids.map(()=>'?').join(',');
  const tagMap=new Map();
  for(const r of db.prepare(`SELECT m.note_id,t.name FROM note_tag_map m JOIN note_tags_def t ON t.id=m.tag_id WHERE m.note_id IN (${ph}) ORDER BY t.name COLLATE NOCASE`).all(...ids)){
   if(!tagMap.has(r.note_id))tagMap.set(r.note_id,[]);tagMap.get(r.note_id).push(r.name);
  }
  const sharedSet=new Set(db.prepare(`SELECT DISTINCT note_id FROM note_shares WHERE note_id IN (${ph}) AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?) AND (max_views IS NULL OR view_count<max_views)`).all(...ids,nowIso()).map(r=>r.note_id));
  return rows.map(r=>({id:r.id,title:r.title,preview:r.preview,createdAt:r.created_at,updatedAt:r.updated_at,trashedAt:r.trashed_at,
   pinned:!!r.pinned,favorite:!!r.favorite,archived:!!r.archived,notebookId:r.notebook_id,dailyDate:r.daily_date,wordCount:r.word_count,
   tags:tagMap.get(r.id)||[],shared:sharedSet.has(r.id)}));
 }
 function snapshot(n,reason,rev,title,body){
  const t=title!==undefined?title:n.title,b=body!==undefined?body:n.body;
  db.prepare('INSERT INTO note_versions(note_id,revision,title,body,word_count,reason,created_at) VALUES(?,?,?,?,?,?,?)').run(n.id,rev!==undefined?rev:n.revision,t,b,wordCount(plainText(b)),reason,nowIso());
  db.prepare("DELETE FROM note_versions WHERE note_id=? AND id NOT IN (SELECT id FROM note_versions WHERE note_id=? ORDER BY id DESC LIMIT ?)").run(n.id,n.id,VERSION_KEEP);
 }
 function syncDerived(id,body){
  db.prepare('DELETE FROM note_links WHERE note_id=?').run(id);
  for(const t of extractLinks(body))db.prepare('INSERT OR IGNORE INTO note_links(note_id,target) VALUES(?,?)').run(id,t);
  const ids=extractFileIds(body),now=nowIso();
  const owner=db.prepare('SELECT user_id FROM notes WHERE id=?').get(id)?.user_id??null;
  const existing=ids.length?db.prepare(`SELECT id,user_id FROM files WHERE id IN (${ids.map(()=>'?').join(',')})`).all(...ids):[];
  const keep=new Set(existing.map(r=>r.id));
  for(const r of db.prepare("SELECT file_id FROM note_attachments WHERE note_id=? AND source='inline'").all(id))
   if(!keep.has(r.file_id))db.prepare('DELETE FROM note_attachments WHERE note_id=? AND file_id=?').run(id,r.file_id);
  for(const r of existing)if(r.user_id===owner)db.prepare("INSERT OR IGNORE INTO note_attachments(note_id,file_id,source,created_at) VALUES(?,?,'inline',?)").run(id,r.id,now);
  ftsSet(id);
 }
 function applyContent(n,{title,body},{snapshotNow,noAutoSnapshot}={}){
  const t=title!==undefined?title:n.title,b=body!==undefined?body:n.body,changed=t!==n.title||b!==n.body,now=Date.now(),iso=new Date(now).toISOString();
  if(!changed&&!snapshotNow)return n;
  let lastV=n.last_version_at;
  if(changed&&!noAutoSnapshot&&(!db.prepare('SELECT 1 FROM note_versions WHERE note_id=? LIMIT 1').get(n.id)||now-(lastV?Date.parse(lastV):0)>=VERSION_GAP_MS)){
   snapshot(n,'auto');lastV=iso;
  }
  const text=plainText(b);
  const bump=changed&&(!n.activity_at||now-Date.parse(n.activity_at)>=ACTIVITY_GAP_MS);
  db.prepare('UPDATE notes SET title=?,body=?,body_text=?,word_count=?,revision=?,updated_at=?,activity_at=?,last_version_at=? WHERE id=?')
   .run(t,b,text,wordCount(text),n.revision+(changed?1:0),changed?iso:n.updated_at,bump?iso:n.activity_at,snapshotNow?iso:lastV,n.id);
  syncDerived(n.id,b);
  const fresh=db.prepare('SELECT * FROM notes WHERE id=?').get(n.id);
  if(snapshotNow)snapshot(fresh,'manual');
  return fresh;
 }
 function validateContent(src){
  const out={};
  if(src.title!==undefined){
   if(typeof src.title!=='string')throw bad('Title must be text');
   const t=src.title.replace(/\u0000/g,'').replace(/[\r\n]+/g,' ').trim();
   if(t.length>TITLE_MAX)throw bad('Title is too long (max '+TITLE_MAX+' characters)');
   out.title=t;
  }
  if(src.body!==undefined){
   if(typeof src.body!=='string')throw bad('Note text must be text');
   const b=src.body.replace(/\u0000/g,'');
   if(b.length>BODY_MAX)throw bad('Note is too long (max '+BODY_MAX.toLocaleString('en')+' characters)');
   out.body=b;
  }
  return out;
 }
 function createNote(userId,{title,body,notebookId,dailyDate,tags}){
  const now=nowIso(),text=plainText(body||'');
  const info=db.prepare('INSERT INTO notes(user_id,title,body,body_text,word_count,notebook_id,daily_date,created_at,updated_at,activity_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
   .run(userId,title||'',body||'',text,wordCount(text),notebookId||null,dailyDate||null,now,now,now);
  const id=Number(info.lastInsertRowid);
  if(tags&&tags.length)setTags(userId,id,tags);
  syncDerived(id,body||'');
  return db.prepare('SELECT * FROM notes WHERE id=?').get(id);
 }
 function setTags(userId,noteId,names){
  const clean=[],seen=new Set();
  for(const raw of names){const t=cleanTag(raw),k=t.toLowerCase();if(!seen.has(k)){seen.add(k);clean.push(t)}}
  if(clean.length>30)throw bad('A note can have at most 30 tags');
  db.prepare('DELETE FROM note_tag_map WHERE note_id=?').run(noteId);
  for(const t of clean){
   let row=db.prepare('SELECT id FROM note_tags_def WHERE user_id=? AND name=? COLLATE NOCASE').get(userId,t);
   if(!row)row={id:Number(db.prepare('INSERT INTO note_tags_def(user_id,name,created_at) VALUES(?,?,?)').run(userId,t,nowIso()).lastInsertRowid)};
   db.prepare('INSERT OR IGNORE INTO note_tag_map(note_id,tag_id) VALUES(?,?)').run(noteId,row.id);
  }
  ftsSet(noteId);
 }
 function purge(id){
  db.prepare('DELETE FROM note_versions WHERE note_id=?').run(id);
  db.prepare('DELETE FROM note_shares WHERE note_id=?').run(id);
  db.prepare('DELETE FROM note_tag_map WHERE note_id=?').run(id);
  db.prepare('DELETE FROM note_attachments WHERE note_id=?').run(id);
  db.prepare('DELETE FROM note_links WHERE note_id=?').run(id);
  ftsDelete(id);
  db.prepare('DELETE FROM notes WHERE id=?').run(id);
 }

 /* ----- list / meta ----- */
 const VIEWS={
  all:"n.trashed_at IS NULL AND n.archived=0",
  pinned:"n.trashed_at IS NULL AND n.pinned=1",
  favorites:"n.trashed_at IS NULL AND n.favorite=1",
  recent:"n.trashed_at IS NULL AND n.archived=0",
  shared:"n.trashed_at IS NULL AND "+SHARE_ACTIVE,
  trash:"n.trashed_at IS NOT NULL",
  archive:"n.trashed_at IS NULL AND n.archived=1",
  daily:"n.trashed_at IS NULL AND n.daily_date IS NOT NULL"
 };
 app.get('/api/notes',auth,route((req,res)=>{
  const view=VIEWS[req.query.view]?String(req.query.view):'all';
  const limit=Math.min(100,Math.max(1,parseInt(req.query.limit,10)||50)),offset=Math.max(0,parseInt(req.query.offset,10)||0);
  const params={uid:uid(req),now:nowIso()};
  let where='n.user_id=@uid AND '+VIEWS[view];
  if(req.query.notebook!==undefined&&req.query.notebook!==''){
   if(req.query.notebook==='none')where+=' AND n.notebook_id IS NULL';
   else{params.nb=idParam(req.query.notebook,'Notebook');where+=' AND n.notebook_id=@nb'}
  }
  if(req.query.tag){
   params.tag=String(req.query.tag).slice(0,60);
   where+=' AND EXISTS(SELECT 1 FROM note_tag_map m JOIN note_tags_def t ON t.id=m.tag_id WHERE m.note_id=n.id AND t.name=@tag COLLATE NOCASE)';
  }
  const q=String(req.query.q||'').trim().slice(0,100);
  if(q){
   if(hasFts&&[...q].length>=3){params.fts='"'+q.replace(/"/g,'""')+'"';where+=' AND n.id IN (SELECT rowid FROM notes_fts WHERE notes_fts MATCH @fts)'}
   else{params.like='%'+q.replace(/[\\%_]/g,m=>'\\'+m)+"%";where+=" AND (n.title LIKE @like ESCAPE '\\' OR n.body_text LIKE @like ESCAPE '\\' OR EXISTS(SELECT 1 FROM note_tag_map m JOIN note_tags_def t ON t.id=m.tag_id WHERE m.note_id=n.id AND t.name LIKE @like ESCAPE '\\'))"}
  }
  let order=SORTS[req.query.sort]||SORTS.updated_desc;
  if(view==='recent'&&!req.query.sort)order='n.activity_at DESC,n.id DESC';
  if(view==='trash'&&!req.query.sort)order='n.trashed_at DESC,n.id DESC';
  if(view==='daily'&&!req.query.sort)order='n.daily_date DESC';
  const total=db.prepare(`SELECT COUNT(*) c FROM notes n WHERE ${where}`).get(params).c;
  const rows=db.prepare(`SELECT n.id,n.title,substr(n.body_text,1,180) AS preview,n.created_at,n.updated_at,n.trashed_at,n.pinned,n.favorite,n.archived,n.notebook_id,n.daily_date,n.word_count
   FROM notes n WHERE ${where} ORDER BY ${order} LIMIT @limit OFFSET @offset`).all({...params,limit:view==='recent'?Math.min(limit,Math.max(0,30-offset)):limit,offset});
  const cap=view==='recent'?Math.min(total,30):total;
  res.set('Cache-Control','no-store');
  res.json({notes:listRows(rows,uid(req)),total:cap,hasMore:offset+rows.length<cap});
 }));
 app.get('/api/notes/meta',auth,route((req,res)=>{
  const p={uid:uid(req),now:nowIso()},c=v=>db.prepare(`SELECT COUNT(*) c FROM notes n WHERE n.user_id=@uid AND ${VIEWS[v]}`).get(p).c;
  res.set('Cache-Control','no-store');
  res.json({
   counts:{all:c('all'),pinned:c('pinned'),favorites:c('favorites'),shared:c('shared'),trash:c('trash'),archive:c('archive'),daily:c('daily')},
   notebooks:db.prepare("SELECT b.id,b.name,(SELECT COUNT(*) FROM notes n WHERE n.notebook_id=b.id AND n.trashed_at IS NULL AND n.archived=0) AS count FROM notebooks b WHERE b.user_id=? ORDER BY b.name COLLATE NOCASE").all(p.uid),
   unfiled:db.prepare('SELECT COUNT(*) c FROM notes n WHERE n.user_id=? AND n.notebook_id IS NULL AND n.trashed_at IS NULL AND n.archived=0').get(p.uid).c,
   tags:db.prepare("SELECT t.id,t.name,(SELECT COUNT(*) FROM note_tag_map m JOIN notes n ON n.id=m.note_id WHERE m.tag_id=t.id AND n.trashed_at IS NULL) AS count FROM note_tags_def t WHERE t.user_id=? ORDER BY t.name COLLATE NOCASE").all(p.uid),
   pinned:db.prepare("SELECT id,title FROM notes WHERE user_id=? AND pinned=1 AND trashed_at IS NULL ORDER BY updated_at DESC LIMIT 12").all(p.uid)
  });
 }));
 app.get('/api/notes/templates',auth,route((req,res)=>{
  res.json({templates:[...BUILTIN_TEMPLATES.map(t=>({id:t.id,name:t.name,description:t.description,builtin:true})),
   ...db.prepare('SELECT id,name FROM note_templates WHERE user_id=? ORDER BY name COLLATE NOCASE').all(uid(req)).map(t=>({id:'user:'+t.id,name:t.name,description:'Your template',builtin:false}))]});
 }));
 app.get('/api/notes/titles',auth,route((req,res)=>{
  const q=String(req.query.q||'').trim().slice(0,100),like='%'+q.replace(/[\\%_]/g,m=>'\\'+m)+'%';
  res.json({notes:db.prepare("SELECT id,title FROM notes WHERE user_id=? AND trashed_at IS NULL AND title!='' AND title LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT 8").all(uid(req),like)});
 }));

 app.get('/api/notes/resolve',auth,route((req,res)=>{
  const t=db.prepare("SELECT id,title FROM notes WHERE user_id=? AND trashed_at IS NULL AND lower(title)=? ORDER BY updated_at DESC LIMIT 1").get(uid(req),String(req.query.title||'').trim().toLowerCase().slice(0,200));
  if(!t)throw new HttpError(404,'No note with that title');
  res.json({note:t});
 }));

 /* ----- create / daily / empty trash ----- */
 function resolveTemplate(userId,id,date){
  if(!id)return null;
  if(String(id).startsWith('builtin:')){const t=BUILTIN_TEMPLATES.find(x=>x.id===id);if(!t)throw bad('Template not found');return {title:fillTemplate(t.title,date),body:fillTemplate(t.body,date)}}
  if(String(id).startsWith('user:')){
   const t=db.prepare('SELECT * FROM note_templates WHERE id=? AND user_id=?').get(Number(String(id).slice(5)),userId);
   if(!t)throw bad('Template not found');return {title:fillTemplate(t.title,date),body:fillTemplate(t.body,date)};
  }
  throw bad('Template not found');
 }
 const dateFromReq=v=>validDate(v)?v:new Date().toISOString().slice(0,10);
 app.post('/api/notes',auth,route((req,res)=>{
  const b=req.body||{},v=validateContent(b),nb=notebookOwned(uid(req),b.notebookId);
  const tpl=resolveTemplate(uid(req),b.templateId,dateFromReq(b.date));
  const note=db.transaction(()=>createNote(uid(req),{title:v.title!==undefined&&v.title!==''?v.title:(tpl?tpl.title:''),body:v.body!==undefined&&v.body!==''?v.body:(tpl?tpl.body:''),notebookId:nb,tags:Array.isArray(b.tags)?b.tags:null}))();
  res.status(201).json({note:fullNote(note)});
 }));
 app.post('/api/notes/daily',auth,route((req,res)=>{
  const date=req.body&&req.body.date;if(!validDate(date))throw bad('Invalid date');
  const note=db.transaction(()=>{
   let n=db.prepare('SELECT * FROM notes WHERE user_id=? AND daily_date=?').get(uid(req),date);
   if(n&&n.trashed_at){db.prepare('UPDATE notes SET trashed_at=NULL,activity_at=? WHERE id=?').run(nowIso(),n.id);n=db.prepare('SELECT * FROM notes WHERE id=?').get(n.id)}
   if(!n){const t=resolveTemplate(uid(req),'builtin:daily',date);n=createNote(uid(req),{title:t.title,body:t.body,dailyDate:date})}
   return n;
  })();
  res.json({note:fullNote(note)});
 }));
 app.post('/api/notes/trash/empty',auth,route((req,res)=>{
  const ids=db.prepare('SELECT id FROM notes WHERE user_id=? AND trashed_at IS NOT NULL').all(uid(req)).map(r=>r.id);
  db.transaction(()=>ids.forEach(purge))();
  res.json({ok:true,deleted:ids.length});
 }));

 /* ----- single note ----- */
 app.get('/api/notes/:id',auth,route((req,res)=>{res.set('Cache-Control','no-store');res.json({note:fullNote(own(req,{trashed:true}))})}));
 app.put('/api/notes/:id',auth,route((req,res)=>{
  const b=req.body||{},v=validateContent(b);
  const out=db.transaction(()=>{
   const n=own(req);
   if(!b.force){
    const base=Number(b.baseRevision);
    if(!Number.isInteger(base))throw bad('Missing revision');
    if(base!==n.revision)throw new HttpError(409,'This note was changed somewhere else.',{code:'conflict',current:fullNote(n)});
   }
   return applyContent(n,v,{snapshotNow:b.snapshot===true});
  })();
  res.json({note:fullNote(out)});
 }));
 app.delete('/api/notes/:id',auth,route((req,res)=>{
  const n=own(req,{trashed:true});
  if(req.query.permanent==='1'){
   if(!n.trashed_at)throw new HttpError(409,'Move the note to Trash before deleting it permanently.');
   db.transaction(()=>purge(n.id))();return res.json({ok:true});
  }
  if(!n.trashed_at)db.prepare('UPDATE notes SET trashed_at=?,pinned=0 WHERE id=?').run(nowIso(),n.id);
  res.json({ok:true});
 }));
 app.post('/api/notes/:id/restore',auth,route((req,res)=>{
  const n=own(req,{trashed:true});
  if(n.trashed_at){
   const nb=n.notebook_id&&db.prepare('SELECT 1 FROM notebooks WHERE id=?').get(n.notebook_id)?n.notebook_id:null;
   db.prepare('UPDATE notes SET trashed_at=NULL,notebook_id=?,activity_at=? WHERE id=?').run(nb,nowIso(),n.id);
  }
  res.json({note:fullNote(db.prepare('SELECT * FROM notes WHERE id=?').get(n.id))});
 }));
 const flag=(col)=>route((req,res)=>{
  const n=own(req),val=req.body&&req.body.value!==undefined?(req.body.value?1:0):(n[col]?0:1);
  db.prepare(`UPDATE notes SET ${col}=?,activity_at=? WHERE id=?`).run(val,nowIso(),n.id);
  res.json({note:fullNote(db.prepare('SELECT * FROM notes WHERE id=?').get(n.id))});
 });
 app.post('/api/notes/:id/pin',auth,flag('pinned'));
 app.post('/api/notes/:id/favorite',auth,flag('favorite'));
 app.post('/api/notes/:id/archive',auth,flag('archived'));
 app.post('/api/notes/:id/move',auth,route((req,res)=>{
  const n=own(req),nb=notebookOwned(uid(req),req.body&&req.body.notebookId);
  db.prepare('UPDATE notes SET notebook_id=?,activity_at=? WHERE id=?').run(nb,nowIso(),n.id);
  res.json({note:fullNote(db.prepare('SELECT * FROM notes WHERE id=?').get(n.id))});
 }));
 app.post('/api/notes/:id/duplicate',auth,route((req,res)=>{
  const n=own(req);
  const copy=db.transaction(()=>createNote(uid(req),{title:((n.title||'Untitled')+' (copy)').slice(0,TITLE_MAX),body:n.body,notebookId:n.notebook_id,tags:tagsOf(n.id)}))();
  res.status(201).json({note:fullNote(copy)});
 }));
 app.put('/api/notes/:id/tags',auth,route((req,res)=>{
  const n=own(req);if(!Array.isArray(req.body&&req.body.tags))throw bad('Tags must be a list');
  db.transaction(()=>setTags(uid(req),n.id,req.body.tags))();
  res.json({note:fullNote(db.prepare('SELECT * FROM notes WHERE id=?').get(n.id))});
 }));
 app.get('/api/notes/:id/backlinks',auth,route((req,res)=>{
  const n=own(req,{trashed:true});
  const rows=n.title?db.prepare("SELECT x.id,x.title FROM note_links l JOIN notes x ON x.id=l.note_id WHERE l.target=? AND x.user_id=? AND x.trashed_at IS NULL AND x.id!=? ORDER BY x.updated_at DESC LIMIT 50").all(n.title.trim().toLowerCase(),uid(req),n.id):[];
  const outgoing=db.prepare("SELECT l.target FROM note_links l WHERE l.note_id=?").all(n.id).map(r=>{
   const t=db.prepare("SELECT id,title FROM notes WHERE user_id=? AND trashed_at IS NULL AND lower(title)=? ORDER BY updated_at DESC LIMIT 1").get(uid(req),r.target);
   return {target:r.target,note:t||null};
  });
  res.json({backlinks:rows,outgoing});
 }));

 /* ----- versions ----- */
 app.get('/api/notes/:id/versions',auth,route((req,res)=>{
  const n=own(req,{trashed:true});
  res.json({currentRevision:n.revision,versions:db.prepare('SELECT id,revision,title,word_count,reason,created_at FROM note_versions WHERE note_id=? ORDER BY id DESC').all(n.id).map(v=>({id:v.id,revision:v.revision,title:v.title,wordCount:v.word_count,reason:v.reason,createdAt:v.created_at}))});
 }));
 const versionOf=(req,n)=>{
  const v=db.prepare('SELECT * FROM note_versions WHERE id=? AND note_id=?').get(idParam(req.params.vid,'Version'),n.id);
  if(!v)throw new HttpError(404,'Version not found');return v;
 };
 app.get('/api/notes/:id/versions/:vid',auth,route((req,res)=>{
  const n=own(req,{trashed:true}),v=versionOf(req,n);
  res.json({version:{id:v.id,revision:v.revision,title:v.title,body:v.body,wordCount:v.word_count,reason:v.reason,createdAt:v.created_at}});
 }));
 app.post('/api/notes/:id/versions/:vid/restore',auth,route((req,res)=>{
  const out=db.transaction(()=>{
   const n=own(req),v=versionOf(req,n);
   snapshot(n,'pre-restore');           // current state stays recoverable
   const fresh=applyContent(db.prepare('SELECT * FROM notes WHERE id=?').get(n.id),{title:v.title,body:v.body},{noAutoSnapshot:true});
   return fresh;
  })();
  res.json({note:fullNote(out)});
 }));

 /* ----- notebooks ----- */
 app.get('/api/notebooks',auth,route((req,res)=>res.json({notebooks:db.prepare('SELECT id,name FROM notebooks WHERE user_id=? ORDER BY name COLLATE NOCASE').all(uid(req))})));
 const dupMsg=e=>{if(e&&/UNIQUE/.test(e.message))throw new HttpError(409,'That name is already in use');throw e};
 app.post('/api/notebooks',auth,route((req,res)=>{
  const name=cleanName(req.body&&req.body.name,80,'Notebook name');
  try{const id=db.prepare('INSERT INTO notebooks(user_id,name,created_at) VALUES(?,?,?)').run(uid(req),name,nowIso()).lastInsertRowid;res.status(201).json({notebook:{id:Number(id),name}})}catch(e){dupMsg(e)}
 }));
 const ownNb=req=>{const id=idParam(req.params.id,'Notebook'),b=db.prepare('SELECT * FROM notebooks WHERE id=? AND user_id=?').get(id,uid(req));if(!b)throw new HttpError(404,'Notebook not found');return b};
 app.patch('/api/notebooks/:id',auth,route((req,res)=>{
  const b=ownNb(req),name=cleanName(req.body&&req.body.name,80,'Notebook name');
  try{db.prepare('UPDATE notebooks SET name=? WHERE id=?').run(name,b.id)}catch(e){dupMsg(e)}
  res.json({notebook:{id:b.id,name}});
 }));
 app.delete('/api/notebooks/:id',auth,route((req,res)=>{
  const b=ownNb(req);
  const moved=db.transaction(()=>{const r=db.prepare('UPDATE notes SET notebook_id=NULL WHERE notebook_id=? AND user_id=?').run(b.id,uid(req));db.prepare('DELETE FROM notebooks WHERE id=?').run(b.id);return r.changes})();
  res.json({ok:true,unfiled:moved});
 }));

 /* ----- tags ----- */
 const ownTag=req=>{const id=idParam(req.params.id,'Tag'),t=db.prepare('SELECT * FROM note_tags_def WHERE id=? AND user_id=?').get(id,uid(req));if(!t)throw new HttpError(404,'Tag not found');return t};
 const tagNotes=id=>db.prepare('SELECT note_id FROM note_tag_map WHERE tag_id=?').all(id).map(r=>r.note_id);
 app.get('/api/note-tags',auth,route((req,res)=>res.json({tags:db.prepare("SELECT t.id,t.name,(SELECT COUNT(*) FROM note_tag_map m JOIN notes n ON n.id=m.note_id WHERE m.tag_id=t.id AND n.trashed_at IS NULL) AS count FROM note_tags_def t WHERE t.user_id=? ORDER BY t.name COLLATE NOCASE").all(uid(req))})));
 app.post('/api/note-tags',auth,route((req,res)=>{
  const name=cleanTag(req.body&&req.body.name);
  const ex=db.prepare('SELECT id,name FROM note_tags_def WHERE user_id=? AND name=? COLLATE NOCASE').get(uid(req),name);
  if(ex)return res.json({tag:ex,existing:true});
  const id=db.prepare('INSERT INTO note_tags_def(user_id,name,created_at) VALUES(?,?,?)').run(uid(req),name,nowIso()).lastInsertRowid;
  res.status(201).json({tag:{id:Number(id),name}});
 }));
 app.patch('/api/note-tags/:id',auth,route((req,res)=>{
  const t=ownTag(req),name=cleanTag(req.body&&req.body.name);
  db.transaction(()=>{
   try{db.prepare('UPDATE note_tags_def SET name=? WHERE id=?').run(name,t.id)}catch(e){dupMsg(e)}
   tagNotes(t.id).forEach(ftsSet);
  })();
  res.json({tag:{id:t.id,name}});
 }));
 app.delete('/api/note-tags/:id',auth,route((req,res)=>{
  const t=ownTag(req);
  db.transaction(()=>{const ids=tagNotes(t.id);db.prepare('DELETE FROM note_tag_map WHERE tag_id=?').run(t.id);db.prepare('DELETE FROM note_tags_def WHERE id=?').run(t.id);ids.forEach(ftsSet)})();
  res.json({ok:true});
 }));

 /* ----- user templates ----- */
 app.post('/api/note-templates',auth,route((req,res)=>{
  const n=own(req.body&&req.body.noteId!==undefined?{params:{id:req.body.noteId},session:req.session}:req);
  const name=cleanName(req.body.name||n.title||'Untitled template',80,'Template name');
  if(db.prepare('SELECT COUNT(*) c FROM note_templates WHERE user_id=?').get(uid(req)).c>=50)throw bad('You can save up to 50 templates');
  const id=db.prepare('INSERT INTO note_templates(user_id,name,title,body,created_at) VALUES(?,?,?,?,?)').run(uid(req),name,n.title,n.body,nowIso()).lastInsertRowid;
  res.status(201).json({template:{id:'user:'+id,name}});
 }));
 app.delete('/api/note-templates/:id',auth,route((req,res)=>{
  const r=db.prepare('DELETE FROM note_templates WHERE id=? AND user_id=?').run(idParam(req.params.id,'Template'),uid(req));
  if(!r.changes)throw new HttpError(404,'Template not found');res.json({ok:true});
 }));

 /* ----- attachments (references to existing DumpBox files; nothing is duplicated) ----- */
 const attachRows=noteId=>db.prepare(`SELECT a.file_id AS id,a.source,a.created_at AS attached_at,f.original_name,f.size,f.mime,f.folder,f.trashed_at FROM note_attachments a JOIN files f ON f.id=a.file_id JOIN notes n ON n.id=a.note_id AND f.user_id=n.user_id WHERE a.note_id=? ORDER BY a.id`).all(noteId)
  .map(r=>({id:r.id,name:r.original_name,size:r.size,mime:r.mime,folder:r.folder,trashed:!!r.trashed_at,source:r.source,attachedAt:r.attached_at}));
 app.get('/api/notes/:id/attachments',auth,route((req,res)=>res.json({attachments:attachRows(own(req,{trashed:true}).id)})));
 app.post('/api/notes/:id/attachments',auth,route((req,res)=>{
  const n=own(req),fid=idParam(req.body&&req.body.fileId,'File');
  const f=db.prepare('SELECT id FROM files WHERE id=? AND user_id=? AND trashed_at IS NULL').get(fid,uid(req));
  if(!f)throw new HttpError(404,'File not found');
  db.prepare("INSERT OR IGNORE INTO note_attachments(note_id,file_id,source,created_at) VALUES(?,?,'manual',?)").run(n.id,fid,nowIso());
  db.prepare('UPDATE notes SET activity_at=? WHERE id=?').run(nowIso(),n.id);
  res.json({attachments:attachRows(n.id)});
 }));
 app.delete('/api/notes/:id/attachments/:fileId',auth,route((req,res)=>{
  const n=own(req),fid=idParam(req.params.fileId,'File');
  const a=db.prepare('SELECT source FROM note_attachments WHERE note_id=? AND file_id=?').get(n.id,fid);
  if(!a)throw new HttpError(404,'Attachment not found');
  if(extractFileIds(n.body).includes(fid))throw new HttpError(409,'This file is used inside the note text. Remove it from the text first.');
  db.prepare('DELETE FROM note_attachments WHERE note_id=? AND file_id=?').run(n.id,fid);
  res.json({attachments:attachRows(n.id)});
 }));
 // Upload straight from the editor: ownership is checked BEFORE anything is written to disk.
  app.post('/api/notes/:id/upload',auth,(req,res,next)=>{
  try{own(req)}catch(e){return res.status(e.status||404).json({error:e.message})}
  next();
 },reserveNoteUpload,upload.array('files',10),route((req,res)=>{
  const files=req.files||[];
  let committed=false;
  try{
   const note=own(req);
   if(!files.length)throw bad('No file received');
   if(typeof uniqueStoredName!=='function')throw new Error('Managed upload naming is unavailable');
   ensureFolderTree(ATTACH_FOLDER,uid(req));
   const now=nowIso();
   const result=commitUploadedFiles({
    db,managedFiles,userId:uid(req),uploads:files,folder:ATTACH_FOLDER,uniqueStoredName,
    reservation:req.dumpboxQuotaReservation||null,
    beforeCommit:()=>{own(req);},
    afterRowsInserted:entries=>{
     const attach=db.prepare("INSERT OR IGNORE INTO note_attachments(note_id,file_id,source,created_at) VALUES(?,?,'manual',?)");
     for(const entry of entries){
      attach.run(note.id,entry.id,now);
      auditEvent(req,{action:'file.upload',targetType:'file',targetId:entry.id,result:'success'});
     }
     db.prepare('UPDATE notes SET activity_at=? WHERE id=?').run(now,note.id);
    }
   });
   if(req.dumpboxQuotaReservation)req.dumpboxQuotaReservationConsumed=true;
   committed=true;
   res.json({files:result.entries.map(entry=>({id:entry.id,name:entry.name,size:entry.size,mime:entry.mimeType})),attachments:attachRows(note.id)});
  }finally{
   if(!committed){
    for(const f of files){
     try{fs.unlinkSync(managedFiles.resolve(f.filename,'active'))}
     catch(error){if(error.code!=='ENOENT')console.error('[notes] upload cleanup failed:',error)}
    }
    if(req.dumpboxQuotaReservation&&!req.dumpboxQuotaReservationReleased){
     req.dumpboxQuotaReservationReleased=true;
     try{releaseQuotaReservation(db,req.dumpboxQuotaReservation.id,uid(req))}
     catch(error){console.error('[notes] upload quota reservation cleanup failed:',error)}
    }
   }
  }
 }));

 /* ----- sharing (note_shares: same token/password/expiry model as DumpBox file shares) ----- */
 const shareState=r=>r.revoked_at?'revoked':(r.expires_at&&new Date(r.expires_at)<=new Date())?'expired':(r.max_views!==null&&r.view_count>=r.max_views)?'used up':'active';
 const shareJson=r=>({token:r.token,createdAt:r.created_at,expiresAt:r.expires_at,maxViews:r.max_views,viewCount:r.view_count,passwordRequired:!!r.password_hash,allowDownload:!!r.allow_download,state:shareState(r)});
 app.post('/api/notes/:id/share',auth,route(async(req,res)=>{
  const b=req.body||{};
  let o;try{o=parseShareOptions({expiresIn:b.expiresIn,password:b.password,maxDownloads:b.maxViews})}catch(e){throw bad(e.message==='Invalid download limit'?'Invalid view limit':e.message)}
  const hash=o.password?await bcrypt.hash(o.password,12):null;
  const token=crypto.randomBytes(32).toString('base64url');
  db.transaction(()=>{
   const n=own(req);
   db.prepare('INSERT INTO note_shares(token,note_id,created_at,expires_at,password_hash,max_views,view_count,revoked_at,allow_download) VALUES(?,?,?,?,?,?,0,NULL,?)')
    .run(token,n.id,nowIso(),o.expiresAt,hash,o.maxDownloads,b.allowDownload===false?0:1);
   auditEvent(req,{action:'note.share.create',targetType:'note',targetId:n.id,result:'success'});
   return n.id;
  }).immediate();
  res.json({token,url:'/n/'+token});
 }));
 app.get('/api/notes/:id/shares',auth,route((req,res)=>{
  const n=own(req,{trashed:true});
  res.json({shares:db.prepare('SELECT * FROM note_shares WHERE note_id=? ORDER BY created_at DESC').all(n.id).map(shareJson)});
 }));
 const ownShare=req=>{
  const r=db.prepare('SELECT s.* FROM note_shares s JOIN notes n ON n.id=s.note_id WHERE s.token=? AND n.user_id=?').get(String(req.params.token||'').slice(0,100),uid(req));
  if(!r)throw new HttpError(404,'Share not found');return r;
 };
 app.patch('/api/note-shares/:token',auth,route((req,res)=>{
  const b=req.body||{};
  let exp;
  if(b.expiresIn!==undefined){
   try{exp=parseExpirySeconds(b.expiresIn)}catch(e){throw bad(e.message)}
  }
  const updated=db.transaction(()=>{
   const r=ownShare(req);
   if(r.revoked_at)throw new HttpError(409,'This share has been revoked');
   if(b.allowDownload!==undefined)db.prepare('UPDATE note_shares SET allow_download=? WHERE token=?').run(b.allowDownload?1:0,r.token);
   if(b.expiresIn!==undefined)db.prepare('UPDATE note_shares SET expires_at=? WHERE token=?').run(exp,r.token);
   auditEvent(req,{action:'note.share.update',targetType:'note',targetId:r.note_id,result:'success'});
   return db.prepare('SELECT * FROM note_shares WHERE token=?').get(r.token);
  }).immediate();
  res.json({share:shareJson(updated)});
 }));
 app.delete('/api/note-shares/:token',auth,route((req,res)=>{
  const changed=db.transaction(()=>{
   const r=ownShare(req);
   const update=db.prepare('UPDATE note_shares SET revoked_at=? WHERE token=? AND revoked_at IS NULL').run(nowIso(),r.token);
   if(update.changes)auditEvent(req,{action:'note.share.revoke',targetType:'note',targetId:r.note_id,result:'success'});
   return update.changes;
  }).immediate();
  if(!changed)throw new HttpError(409,'This share has already been revoked');
  res.json({ok:true});
 }));

 /* ----- public (no login) ----- */
 const publicRow=token=>(typeof token!=='string'||token.length>100)?null:db.prepare('SELECT s.*,n.title,n.body,n.updated_at AS note_updated,n.trashed_at,n.id AS nid FROM note_shares s JOIN notes n ON n.id=s.note_id WHERE s.token=?').get(token)||null;
 const publicCheck=r=>{
  if(!r)return {status:404,error:'Share not found'};
  if(r.revoked_at)return {status:410,error:'This share has expired or been revoked'};
  if(r.trashed_at)return {status:410,error:'This note is no longer available'};
  if(r.expires_at&&new Date(r.expires_at)<=new Date())return {status:410,error:'This share has expired'};
  if(r.max_views!==null&&r.view_count>=r.max_views)return {status:410,error:'This share has reached its view limit'};
  return null;
 };
 const publicUrl=(token,what,id)=>{const exp=Date.now()+3600*1000;return `/dumpbox/api/public/note/${token}/${what}${id!==undefined?'/'+id:''}`+`?e=${exp}&k=${sign(token,what+(id!==undefined?':'+id:''),exp)}`};
 function publicHtml(r){
  const attached=new Set(db.prepare('SELECT file_id FROM note_attachments WHERE note_id=?').all(r.nid).map(x=>x.file_id));
  const html=md.parse(unescapeWiki(r.body)).replace(/(?:\/dumpbox)?\/api\/files\/(\d+)\/(?:preview|download)/g,(m,id)=>attached.has(Number(id))?publicUrl(r.token,'file',Number(id)).replace(/&/g,'&amp;'):'#');
  return sanitize(html);
 }
 app.get('/api/public/note/:token',(req,res)=>{
  res.set('Cache-Control','no-store');
  const r=publicRow(req.params.token),b=publicCheck(r);
  if(b)return res.status(b.status).json({error:b.error});
  res.json({passwordRequired:!!r.password_hash,title:r.password_hash?'':r.title,expiresAt:r.expires_at});
 });
 app.post('/api/public/note/:token/open',async(req,res)=>{
  try{
   res.set('Cache-Control','no-store');
   const r=publicRow(req.params.token),b=publicCheck(r);
   if(b)return res.status(b.status).json({error:b.error});
   if(r.password_hash){
    const attempts=throttle.check(`note-share:${r.token}|${req.ip}`);
    if(attempts.blocked){res.set('Retry-After',String(attempts.retryAfterSeconds));return res.status(429).json({error:'Too many attempts. Try again later.'});}
    const pw=typeof req.body?.password==='string'?req.body.password:'';
    if(!(await verifyStoredPassword(bcrypt,pw,r.password_hash))){
     throttle.recordFailure(attempts.bucket);
     try{auditEvent(req,{action:'note.share.open',targetType:'note',targetId:r.nid,result:'failure'});}
     catch(error){console.error('[notes] password failure audit unavailable',error.message);return res.status(503).json({error:'Security audit is temporarily unavailable'});}
     return res.status(401).json({error:'Password required or incorrect'});
    }
    throttle.recordSuccess(attempts.bucket);
   }
   const opened=db.transaction(()=>{
    const current=publicRow(r.token),invalid=publicCheck(current);
    if(invalid)return {error:invalid};
    const claimed=db.prepare(`UPDATE note_shares SET view_count=view_count+1 WHERE token=? AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at>?) AND (max_views IS NULL OR view_count<max_views)
      AND EXISTS(SELECT 1 FROM notes n WHERE n.id=note_shares.note_id AND n.trashed_at IS NULL)`).run(r.token,nowIso());
    if(!claimed.changes)return {error:{status:410,error:'This share has reached its view limit'}};
    auditEvent(req,{action:'note.share.open',targetType:'note',targetId:current.nid,result:'success'});
    return {row:current};
   }).immediate();
   if(opened.error)return res.status(opened.error.status).json({error:opened.error.error});
   const current=opened.row;
   const exports=current.allow_download?Object.fromEntries(['md','txt','html','docx'].map(f=>[f,publicUrl(current.token,'export',f)])):null;
   res.json({note:{title:current.title,html:publicHtml(current),updatedAt:current.note_updated},allowDownload:!!current.allow_download,exports});
  }catch(e){console.error('[notes] public open',e);res.status(e instanceof HttpError?e.status:500).json({error:e instanceof HttpError?e.message:'Could not open this note'})}
 });
 app.get('/api/public/note/:token/file/:fileId',(req,res)=>{
  const r=publicRow(req.params.token),bd=publicCheck(r),fid=Number(req.params.fileId);
  if(bd||!Number.isInteger(fid)||!signOk(r.token,'file:'+fid,req.query.e,req.query.k))return res.status(404).end();
  const f=db.prepare('SELECT f.* FROM files f JOIN note_attachments a ON a.file_id=f.id JOIN notes n ON n.id=a.note_id AND f.user_id=n.user_id WHERE a.note_id=? AND f.id=? AND f.trashed_at IS NULL').get(r.nid,fid);
  if(!f)return res.status(404).end();
  const inline=/^image\/(png|jpe?g|gif|webp|avif)$/.test(f.mime||'');
  try{return sendManagedFile(req,res,managedFiles,f.stored_name,{filename:f.original_name,mimeType:f.mime||'application/octet-stream',row:f,
   inline,cacheControl:'private, max-age=300',headers:{'Content-Security-Policy':"sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'"}})}
  catch(error){return res.status(error.status===503?503:404).end()}
 });

 /* ----- export ----- */
 const EXPORT_CSS='body{font:16px/1.7 -apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;color:#1b1c20}h1,h2,h3,h4{line-height:1.25;margin:1.6em 0 .5em}h1{font-size:2em}pre{background:#f3f4f6;padding:12px 14px;border-radius:6px;overflow:auto}code{background:#f3f4f6;padding:.1em .35em;border-radius:4px;font-size:.92em}pre code{background:none;padding:0}blockquote{margin:1em 0;padding:.1em 1em;border-left:3px solid #c9ccd4;color:#555}table{border-collapse:collapse}td,th{border:1px solid #d6d8de;padding:6px 10px}img{max-width:100%}mark{background:#fff3a3}.wikilink{color:#2563eb}hr{border:0;border-top:1px solid #d6d8de}@media print{body{margin:0;max-width:none}}';
 const safeFile=s=>(String(s||'Untitled').replace(/[\\/:*?"<>|\u0000-\u001f]+/g,' ').replace(/\s+/g,' ').trim().slice(0,80)||'Untitled');
 const MAX_INLINE_IMAGE_BYTES=4*1024*1024;
  function inlineImages(html,noteId,{attachedOnly=false}={}){
  const attached=new Set(db.prepare('SELECT file_id FROM note_attachments WHERE note_id=?').all(noteId).map(x=>x.file_id));
   const owner=db.prepare('SELECT user_id FROM notes WHERE id=?').get(noteId)?.user_id;
   if(!owner)return html;
  return html.replace(/<img([^>]*?)src="(?:\/dumpbox)?\/api\/files\/(\d+)\/(?:preview|download)"([^>]*)>/g,(m,a,id,b)=>{
   const fileId=Number(id);
    if(attachedOnly&&!attached.has(fileId))return '';
    const f=db.prepare('SELECT * FROM files WHERE id=? AND trashed_at IS NULL AND user_id=?').get(fileId,owner);
   if(!f||!/^image\/(png|jpeg|gif|webp)$/.test(f.mime||''))return '';
    if(Number(f.size)>MAX_INLINE_IMAGE_BYTES)return '<p>[Image omitted: larger than 4 MB]</p>';
   try{return `<img${a}src="data:${f.mime};base64,${managedFiles.readBufferOwned(f,{area:'active',maxBytes:MAX_INLINE_IMAGE_BYTES}).toString('base64')}"${b}>`}catch(e){return ''}
  });
 }
 async function buildExport(n,format,{html:preRendered,publicExport=false}={}){
  const title=n.title||'Untitled';
  if(format==='md')return {type:'text/markdown; charset=utf-8',ext:'md',data:Buffer.from((n.title?'# '+n.title+'\n\n':'')+unescapeWiki(n.body)+'\n')};
  if(format==='txt')return {type:'text/plain; charset=utf-8',ext:'txt',data:Buffer.from((n.title?n.title+'\n'+'='.repeat(Math.min(n.title.length,60))+'\n\n':'')+plainText(n.body,true)+'\n')};
  const body=inlineImages(preRendered!==undefined?preRendered:renderMarkdown(n.body),n.id,{attachedOnly:publicExport});
  const esc=title.replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  if(format==='html'||format==='pdf'){
   const nonce=crypto.randomBytes(12).toString('base64');
   const doc=`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc}</title><style>${EXPORT_CSS}</style></head><body>${n.title?`<h1>${esc}</h1>`:''}${body}${format==='pdf'?`<script nonce="${nonce}">addEventListener('load',function(){setTimeout(function(){print()},300)})</script>`:''}</body></html>`;
   return {type:'text/html; charset=utf-8',ext:'html',data:Buffer.from(doc),nonce,inline:format==='pdf'};
  }
  if(format==='docx'){
   const {buildDocx}=require('./core/html-to-docx');
   const h=`<!doctype html><html><head><meta charset="utf-8"><title>${esc}</title></head><body>${n.title?`<h1>${esc}</h1>`:''}${body}</body></html>`;
   const out=await buildDocx(h);
   return {type:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',ext:'docx',data:out};
  }
  throw bad('Unsupported export format');
 }
 function sendExport(res,out,name){
  const h={'Content-Type':out.type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
  if(out.ext==='html')h['Content-Security-Policy']=out.nonce?`default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-${out.nonce}'`:"default-src 'none'; img-src data:; style-src 'unsafe-inline'";
  h['Content-Disposition']=(out.inline?'inline':'attachment')+`; filename="${safeFile(name).replace(/[^\x20-\x7e]/g,'_')}.${out.ext}"; filename*=UTF-8''${encodeURIComponent(safeFile(name))}.${out.ext}`;
  res.set(h).send(out.data);
 }
 app.get('/api/notes/:id/export',auth,route(async(req,res)=>{
  const n=own(req,{trashed:true});
  sendExport(res,await buildExport(n,String(req.query.format||'md')),n.title);
 }));
 app.get('/api/public/note/:token/export/:format',route(async(req,res)=>{
  const r=publicRow(req.params.token),bd=publicCheck(r),fmt=String(req.params.format||'');
  if(bd||!r.allow_download||!['md','txt','html','docx'].includes(fmt)||!signOk(r.token,'export:'+fmt,req.query.e,req.query.k))return res.status(404).json({error:'Not found'});
  sendExport(res,await buildExport({id:r.nid,title:r.title,body:r.body},fmt,{publicExport:true}),r.title);
 }));
 app.use('/api',(err,req,res,next)=>{ // malformed JSON etc.
  if(res.headersSent)return next(err);
  if(err&&err.type==='entity.too.large')return res.status(413).json({error:'That is too large to save'});
  if(err&&err.type==='entity.parse.failed')return res.status(400).json({error:'Invalid request'});
  next(err);
 });
};
