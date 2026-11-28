/* TipTap configuration shared by the editor and read-only previews. Markdown is the stored format. */
import StarterKit from "@tiptap/starter-kit";
import{Underline}from"@tiptap/extension-underline";
import Highlight from "@tiptap/extension-highlight";
import Image from "@tiptap/extension-image";
import{TaskList,TaskItem}from"@tiptap/extension-list";
import{Table,TableRow,TableCell,TableHeader}from"@tiptap/extension-table";
import{Placeholder}from"@tiptap/extensions";
import{Markdown}from"@tiptap/markdown";
import{Extension}from"@tiptap/core";
import{Plugin,PluginKey}from"@tiptap/pm/state";
import{Decoration,DecorationSet}from"@tiptap/pm/view";

const WIKI=/\[\[([^\[\]\n]{1,200})\]\]/g;

/* Highlights [[Note Title]] and lets Ctrl/Cmd+click open it. */
const WikiLinks=Extension.create({
 name:"wikiLinks",
 addOptions(){return{onOpen:null}},
 addProseMirrorPlugins(){
  const opts=this.options;
  return[new Plugin({
   key:new PluginKey("wikiLinks"),
   props:{
    decorations(state){
     const out=[];
     state.doc.descendants((node,pos,parent)=>{
      if(!node.isText||(parent&&parent.type.name==="codeBlock")||node.marks.some(m=>m.type.name==="code"))return;
      WIKI.lastIndex=0;let m;
      while((m=WIKI.exec(node.text)))out.push(Decoration.inline(pos+m.index,pos+m.index+m[0].length,{class:"wikilink","data-title":m[1].trim()}));
     });
     return DecorationSet.create(state.doc,out);
    },
    handleClick(view,pos,event){
     if(!(event.metaKey||event.ctrlKey)||!opts.onOpen)return false;
     const el=event.target&&event.target.closest&&event.target.closest(".wikilink");
     if(!el)return false;
     opts.onOpen(el.getAttribute("data-title"));return true;
    }
   }
  })];
 }
});

/* Ctrl/Cmd+K opens the host's link dialog. */
const Hotkeys=Extension.create({
 name:"noteHotkeys",
 addOptions(){return{onLink:null}},
 addKeyboardShortcuts(){
  return{"Mod-k":()=>{if(this.options.onLink)this.options.onLink();return true}};
 }
});

/* Underline is stored as <u>…</u> (portable); the editor's native ++x++ is still accepted when reading. */
const PortableUnderline=Underline.extend({
 renderMarkdown(node,helpers){return `<u>${helpers.renderChildren(node)}</u>`}
});

export function makeExtensions({placeholder,onWikiOpen,onLink}={}){
 return[
  StarterKit.configure({
   underline:false,
   heading:{levels:[1,2,3,4]},
   link:{openOnClick:false,autolink:true,linkOnPaste:true,HTMLAttributes:{rel:"noopener noreferrer nofollow",target:"_blank"}}
  }),
  PortableUnderline,
  Highlight,
  Image.configure({inline:false,allowBase64:false}),
  TaskList,TaskItem.configure({nested:true}),
  Table.configure({resizable:false}),TableRow,TableHeader,TableCell,
  Placeholder.configure({placeholder:placeholder||"Start writing…"}),
  Markdown,
  WikiLinks.configure({onOpen:onWikiOpen}),
  Hotkeys.configure({onLink})
 ];
}

/* Markdown out of the editor, with wiki links un-escaped (\[\[x\]\] → [[x]]). */
export function getMarkdown(editor){
 return editor.getMarkdown().replace(/\\\[\\\[/g,"[[").replace(/\\\]\\\]/g,"]]");
}
export function setMarkdown(editor,md,emit=false){
 editor.commands.setContent(md||"",{contentType:"markdown",emitUpdate:emit});
}
