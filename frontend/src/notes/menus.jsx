import React,{useContext,useState}from"react";
import{Pin,PinOff,Star,Pencil,CopyPlus,FolderOpen,Tag,Share2,Download,History,Archive,ArchiveRestore,Trash2,RotateCcw,FileText,Files,ChevronLeft,Printer}from"lucide-react";
import{NotesCtx}from"./ctx.js";
import{Pop,MI,Sep}from"./parts.jsx";

const EXPORTS=[["md","Markdown (.md)",FileText],["txt","Plain text (.txt)",FileText],["html","Web page (.html)",FileText],["docx","Word document (.docx)",FileText],["pdf","PDF (opens print dialog)",Printer]];

/* Context menu shared by the note list and the editor header. Only actions that work for the note's state are shown. */
export function NoteMenu({note,anchor,align="start",onClose,inEditor}){
 const{act,meta}=useContext(NotesCtx),[view,setView]=useState("main");
 const run=fn=>()=>{onClose();fn()};
 if(view==="move")return <Pop anchor={anchor} align={align} onClose={onClose}>
  <MI icon={ChevronLeft} onClick={()=>setView("main")}>Move to…</MI><Sep/>
  <MI on={!note.notebookId} onClick={run(()=>act.move(note,null))}>Inbox</MI>
  {meta.notebooks.map(b=><MI key={b.id} on={note.notebookId===b.id} onClick={run(()=>act.move(note,b.id))}>{b.name}</MI>)}
  <Sep/><MI onClick={run(()=>act.newNotebook(nb=>act.move(note,nb.id)))}>New notebook…</MI>
 </Pop>;
 if(view==="export")return <Pop anchor={anchor} align={align} onClose={onClose}>
  <MI icon={ChevronLeft} onClick={()=>setView("main")}>Export</MI><Sep/>
  {EXPORTS.map(([f,l,I])=><MI key={f} icon={I} onClick={run(()=>act.exportAs(note,f))}>{l}</MI>)}
 </Pop>;
 if(note.trashedAt)return <Pop anchor={anchor} align={align} onClose={onClose}>
  <MI icon={RotateCcw} onClick={run(()=>act.restore(note))}>Restore</MI>
  <MI icon={Download} onClick={()=>setView("export")}>Export…</MI><Sep/>
  <MI icon={Trash2} danger onClick={run(()=>act.purge(note))}>Delete permanently…</MI>
 </Pop>;
 return <Pop anchor={anchor} align={align} onClose={onClose}>
  <MI icon={note.pinned?PinOff:Pin} onClick={run(()=>act.pin(note))}>{note.pinned?"Unpin":"Pin"}</MI>
  <MI icon={Star} on={note.favorite} onClick={run(()=>act.favorite(note))}>Favorite</MI><Sep/>
  <MI icon={Pencil} onClick={run(()=>act.rename(note))}>Rename…</MI>
  <MI icon={CopyPlus} onClick={run(()=>act.duplicate(note))}>Duplicate</MI>
  <MI icon={FolderOpen} onClick={()=>setView("move")}>Move to…</MI>
  <MI icon={Tag} onClick={run(()=>act.editTags(note))}>Tags…</MI><Sep/>
  <MI icon={Share2} onClick={run(()=>act.share(note))}>Share…</MI>
  <MI icon={Download} onClick={()=>setView("export")}>Export…</MI>
  <MI icon={History} onClick={run(()=>act.history(note))}>Version history</MI>
  {inEditor&&<MI icon={Files} onClick={run(()=>act.saveTemplate(note))}>Save as template…</MI>}<Sep/>
  <MI icon={note.archived?ArchiveRestore:Archive} onClick={run(()=>act.archive(note))}>{note.archived?"Unarchive":"Archive"}</MI>
  <MI icon={Trash2} danger onClick={run(()=>act.trash(note))}>Move to Trash</MI>
 </Pop>;
}
