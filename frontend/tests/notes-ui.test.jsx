import React from "react";
import{describe,it,expect,beforeAll,beforeEach,afterEach,vi}from"vitest";
import{render,screen,waitFor,fireEvent,act,cleanup,within}from"@testing-library/react";
import Notes from"../src/notes/Notes.jsx";
import{drafts}from"../src/notes/api.js";

const call=async(method,path,json)=>{
 const r=await fetch("/dumpbox/api"+path,{method,headers:json?{"Content-Type":"application/json"}:undefined,body:json?JSON.stringify(json):undefined});
 return{status:r.status,body:await r.json().catch(()=>null)};
};
const toast=vi.fn();
const editorOf=()=>document.querySelector(".ProseMirror").editor;
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const status=()=>document.querySelector(".nt-status")?.textContent||"";
const open=async()=>{render(<Notes toast={toast}/>);await waitFor(()=>expect(document.querySelector(".nt-list")).toBeTruthy())};
const serverNote=async id=>(await call("GET","/notes/"+id)).body.note;
const wipe=async()=>{
 const l=(await call("GET","/notes?limit=100")).body.notes;for(const n of l)await call("DELETE","/notes/"+n.id);
 await call("POST","/notes/trash/empty");
 for(const b of (await call("GET","/notebooks")).body.notebooks)await call("DELETE","/notebooks/"+b.id);
 for(const t of (await call("GET","/note-tags")).body.tags)await call("DELETE","/note-tags/"+t.id);
 for(const id of drafts.ids())drafts.clear(id);
};

beforeAll(async()=>{const r=await call("POST","/login",{username:"tester",password:"pw-tester-123"});expect(r.status).toBe(200)});
beforeEach(async()=>{await wipe();toast.mockClear();globalThis.__net.failWrites=false;globalThis.__net.log=[];globalThis.__width=1300});
afterEach(()=>{cleanup()});

describe("empty + create",()=>{
 it("shows an empty state, then creates a note and a writing surface",async()=>{
  await open();
  await screen.findByText("No notes yet");
  fireEvent.click(screen.getAllByText("New note")[0]);
  const title=await screen.findByLabelText("Note title",{}, {timeout:10000});
  await waitFor(()=>expect(document.activeElement).toBe(title)); // focus after note loading
  await waitFor(()=>expect(document.querySelector(".ProseMirror")).toBeTruthy());
  expect((await call("GET","/notes")).body.total).toBe(1);
 });
});

describe("autosave",()=>{
 it("debounces edits into one save and shows Saved",async()=>{
  const n=(await call("POST","/notes",{title:"",body:""})).body.note;
  await open();fireEvent.click(await screen.findByText("Untitled"));
  const title=await screen.findByLabelText("Note title");
  await waitFor(()=>expect(document.querySelector(".ProseMirror")).toBeTruthy());
  globalThis.__net.log=[];
  for(const v of ["H","Ha","Hap","Happy","Happy d","Happy day"])fireEvent.change(title,{target:{value:v}});
  act(()=>{editorOf().commands.insertContent({type:"text",text:"Some bold words",marks:[{type:"bold"}]})});
  await waitFor(()=>expect(status()).toMatch(/Unsaved/));
  await waitFor(()=>expect(status()).toMatch(/Saved/),{timeout:6000});
  const puts=globalThis.__net.log.filter(l=>l.startsWith("PUT /api/notes/"+n.id));
  expect(puts.length).toBe(1);                         // 7 edits -> a single request
  const s=await serverNote(n.id);
  expect(s.title).toBe("Happy day");expect(s.body).toContain("**Some bold words**");
  expect(drafts.get(n.id)).toBeNull();                 // draft cleared after server confirmed
 });

 it("Ctrl+S saves immediately and creates a version",async()=>{
  const n=(await call("POST","/notes",{title:"S",body:"a"})).body.note;
  await open();fireEvent.click(await screen.findByText("S"));
  await waitFor(()=>expect(document.querySelector(".ProseMirror")).toBeTruthy());
  await screen.findByLabelText("Note title");await wait(100);
  act(()=>{editorOf().commands.setContent("changed text",{contentType:"markdown"})});
  fireEvent.keyDown(window,{key:"s",ctrlKey:true});
  await waitFor(async()=>expect((await serverNote(n.id)).body).toContain("changed text"),{timeout:3000});
  const v=(await call("GET",`/notes/${n.id}/versions`)).body.versions;
  expect(v.some(x=>x.reason==="manual")).toBe(true);
 });
});

describe("failure handling",()=>{
 it("keeps a local draft when the network drops, then syncs when it returns",async()=>{
  const n=(await call("POST","/notes",{title:"Net",body:"start"})).body.note;
  await open();fireEvent.click(await screen.findByText("Net"));
  await waitFor(()=>expect(document.querySelector(".ProseMirror")).toBeTruthy());
  await screen.findByLabelText("Note title");await wait(100);
  globalThis.__net.failWrites=true;
  act(()=>{editorOf().commands.insertContent(" typed while offline")});
  await waitFor(()=>expect(status()).toMatch(/Offline|failed/i),{timeout:6000});
  expect(status()).not.toMatch(/^Saved/);                // never claims success
  expect((await serverNote(n.id)).body).not.toContain("offline");
  const d=drafts.get(n.id);expect(d.body).toContain("typed while offline");   // protected locally
  globalThis.__net.failWrites=false;
  act(()=>{window.dispatchEvent(new Event("online"))});
  await waitFor(()=>expect(status()).toMatch(/Saved/),{timeout:6000});
  expect((await serverNote(n.id)).body).toContain("typed while offline");
  expect(drafts.get(n.id)).toBeNull();
 });

 it("saves pending edits when you switch to another note (no data loss on unmount)",async()=>{
  const a=(await call("POST","/notes",{title:"Alpha",body:"a"})).body.note;
  const b=(await call("POST","/notes",{title:"Beta",body:"b"})).body.note;
  await open();fireEvent.click(await screen.findByText("Alpha"));
  await waitFor(()=>expect(document.querySelector(".ProseMirror")).toBeTruthy());
  await screen.findByLabelText("Note title");await wait(100);
  act(()=>{editorOf().commands.insertContent(" UNSAVED-EDIT")});
  fireEvent.click(await screen.findByText("Beta"));            // leave immediately, before the debounce
  await waitFor(async()=>expect((await serverNote(a.id)).body).toContain("UNSAVED-EDIT"),{timeout:4000});
  expect((await serverNote(b.id)).body).toBe("b");              // and nothing leaked into the other note
 });

 it("offers recovery of a local draft, and never overwrites silently",async()=>{
  const n=(await call("POST","/notes",{title:"Draft",body:"server text"})).body.note;
  drafts.set(n.id,{title:"Draft",body:"local unsaved text",baseRevision:n.revision});
  await open();fireEvent.click(await screen.findByText("Draft"));
  await screen.findByText(/Unsaved changes from/);
  expect((await serverNote(n.id)).body).toBe("server text");    // untouched until the user chooses
  fireEvent.click(screen.getByText("Restore changes"));
  await waitFor(()=>expect(document.querySelector(".ProseMirror").textContent).toContain("local unsaved text"));
  await waitFor(async()=>expect((await serverNote(n.id)).body).toContain("local unsaved text"),{timeout:6000});
 });

 it("a draft written against an older revision is not applied to the newer server text",async()=>{
  const n=(await call("POST","/notes",{title:"Old",body:"v1"})).body.note;
  drafts.set(n.id,{title:"Old",body:"stale local",baseRevision:n.revision});
  await call("PUT","/notes/"+n.id,{body:"v2 from elsewhere",baseRevision:n.revision});
  await open();fireEvent.click(await screen.findByText("Old"));
  await screen.findByText(/note has changed since/);
  expect(screen.queryByText("Restore changes")).toBeNull();
  expect(document.querySelector(".ProseMirror").textContent).toContain("v2 from elsewhere");
  fireEvent.click(screen.getByText("Keep draft as new note"));
  await waitFor(async()=>expect((await call("GET","/notes?q=recovered")).body.notes.length).toBe(1));
 });

 it("detects a conflict from another window and does not overwrite",async()=>{
  const n=(await call("POST","/notes",{title:"Conf",body:"base"})).body.note;
  await open();fireEvent.click(await screen.findByText("Conf"));
  await waitFor(()=>expect(document.querySelector(".ProseMirror")).toBeTruthy());
  await screen.findByLabelText("Note title");await wait(100);
  await call("PUT","/notes/"+n.id,{body:"changed in other tab",baseRevision:n.revision});
  act(()=>{editorOf().commands.insertContent(" my edit")});
  await screen.findByText(/changed in another window since you opened/,{},{timeout:6000});
  expect((await serverNote(n.id)).body).toBe("changed in other tab");
  fireEvent.click(screen.getByText("Save mine as copy"));
  await waitFor(async()=>expect((await call("GET","/notes?q=my edit")).body.notes.length).toBeGreaterThan(0),{timeout:4000});
  await waitFor(()=>expect(document.querySelector(".ProseMirror").textContent).toContain("changed in other tab"));
 });
});

describe("editor features",()=>{
 it("round-trips rich text through Markdown source mode",async()=>{
  const n=(await call("POST","/notes",{title:"MD",body:"# Head\n\n- [ ] todo\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n"})).body.note;
  await open();fireEvent.click(await screen.findByText("MD"));
  await waitFor(()=>expect(document.querySelector(".ProseMirror h1")).toBeTruthy());
  expect(document.querySelector(".ProseMirror ul[data-type=taskList]")).toBeTruthy();
  expect(document.querySelector(".ProseMirror table")).toBeTruthy();
  fireEvent.click(screen.getByText("Markdown"));
  const src=await screen.findByLabelText("Markdown source");
  expect(src.value).toContain("# Head");expect(src.value).toContain("- [ ] todo");expect(src.value).toContain("| a ");
  fireEvent.change(src,{target:{value:src.value+"\n\n==marked== and <u>under</u>"}});
  fireEvent.click(screen.getByText("Markdown"));
  await waitFor(()=>expect(document.querySelector(".ProseMirror mark")).toBeTruthy());
  expect(document.querySelector(".ProseMirror u")).toBeTruthy();
  await waitFor(async()=>expect((await serverNote(n.id)).body).toContain("==marked=="),{timeout:6000});
 });

 it("toolbar applies formatting",async()=>{
  await call("POST","/notes",{title:"Fmt",body:"hello world"});
  await open();fireEvent.click(await screen.findByText("Fmt"));
  await waitFor(()=>expect(document.querySelector(".ProseMirror")).toBeTruthy());
  await screen.findByLabelText("Note title");await wait(100);
  act(()=>{editorOf().commands.selectAll()});
  fireEvent.click(screen.getByLabelText("Bold"));
  expect(document.querySelector(".ProseMirror strong")).toBeTruthy();
  fireEvent.click(screen.getByLabelText("Bullet list"));
  expect(document.querySelector(".ProseMirror ul")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Text style"),{target:{value:"2"}});
  expect(document.querySelector(".ProseMirror h2")).toBeTruthy();
 });

 it("suggests notes after typing [[ and inserts the link",async()=>{
  await call("POST","/notes",{title:"Target Note",body:"x"});
  await call("POST","/notes",{title:"Writer",body:""});
  await open();fireEvent.click(await screen.findByText("Writer"));
  await waitFor(()=>expect(document.querySelector(".ProseMirror")).toBeTruthy());
  await screen.findByLabelText("Note title");await wait(100);
  act(()=>{editorOf().commands.focus();editorOf().commands.insertContent("see [[Targ")});
  const pop=await screen.findByRole("listbox",{name:"Link to a note"},{timeout:3000});
  fireEvent.mouseDown(await within(pop).findByRole("option",{name:/Target Note/}));
  await waitFor(()=>expect(document.querySelector(".ProseMirror").textContent).toContain("[[Target Note]]"));
 });
});

describe("organisation",()=>{
 it("adds tags, files into a notebook, filters, searches, trashes and restores",async()=>{
  const a=(await call("POST","/notes",{title:"Physics",body:"gravity and motion"})).body.note;
  await call("POST","/notes",{title:"Cooking",body:"pasta"});
  await open();
  fireEvent.click(await screen.findByText("Physics"));
  await screen.findByLabelText("Note title");
  const tagInput=await screen.findByLabelText("Add tag");
  fireEvent.change(tagInput,{target:{value:"neet"}});fireEvent.keyDown(tagInput,{key:"Enter"});
  await waitFor(async()=>expect((await serverNote(a.id)).tags).toEqual(["neet"]));
  await screen.findByText("neet",{selector:".nt-nav .grow"},{timeout:4000});
  // notebook via editor chip
  fireEvent.click(screen.getByTitle("Move to notebook"));fireEvent.click(await screen.findByText("New notebook…"));
  const nameInput=await screen.findByLabelText("Name");fireEvent.change(nameInput,{target:{value:"Study"}});
  fireEvent.click(screen.getByText("Create"));
  await waitFor(async()=>expect((await serverNote(a.id)).notebookId).toBeTruthy(),{timeout:4000});
  // search
  fireEvent.change(screen.getByLabelText("Search notes"),{target:{value:"gravity"}});
  await waitFor(()=>expect(document.querySelectorAll(".nt-row").length).toBe(1),{timeout:3000});
  fireEvent.click(screen.getByLabelText("Clear search"));
  await waitFor(()=>expect(document.querySelectorAll(".nt-row").length).toBe(2));
  // trash via menu then restore from Trash view. Target the note by name,
  // not by row position: the filtered fetch is debounced, so the "Trash"
  // header can appear while the list still holds the previous view's rows,
  // whose menu offers "Move to Trash" instead of "Restore". Trashed notes
  // render with draggable=false, so we can wait for the real trashed row.
  const physicsRow=await waitFor(()=>{
   const row=[...document.querySelectorAll(".nt-row")].find(r=>r.textContent.includes("Physics"));
   expect(row).toBeTruthy();
   return row;
  });
  fireEvent.click(within(physicsRow).getByLabelText("Note actions"));
  fireEvent.click(await screen.findByRole("menuitem",{name:"Move to Trash"}));
  await waitFor(async()=>expect((await call("GET","/notes?view=trash")).body.total).toBe(1));
  fireEvent.click(screen.getByText("Trash",{selector:".nt-nav .grow"}));
  await screen.findByRole("heading",{name:"Trash"}); // wait for the filter change, not the old view's remaining row
  const trashedRow=await waitFor(()=>{
   const row=[...document.querySelectorAll(".nt-row")].find(r=>r.textContent.includes("Physics")&&r.getAttribute("draggable")==="false");
   expect(row).toBeTruthy();
   return row;
  }); // wait for the trashed note itself, not just the view
  fireEvent.click(within(trashedRow).getByLabelText("Note actions"));
  fireEvent.click(await screen.findByRole("menuitem",{name:"Restore"}));
  await waitFor(async()=>expect((await call("GET","/notes?view=trash")).body.total).toBe(0));
 });

 it("opens today's daily note once",async()=>{
  await open();
  fireEvent.click(screen.getByText("Today’s note"));await screen.findByLabelText("Note title");
  cleanup();await open();fireEvent.click(screen.getByText("Today’s note"));
  await waitFor(async()=>expect((await call("GET","/notes?view=daily")).body.total).toBe(1));
 });

 it("opens version history and restores a version",async()=>{
  const n=(await call("POST","/notes",{title:"Hist",body:"first draft"})).body.note;
  await call("PUT","/notes/"+n.id,{body:"second draft",baseRevision:1,snapshot:true});
  await open();fireEvent.click(await screen.findByText("Hist"));
  await screen.findByLabelText("Note title");
  fireEvent.click(screen.getByLabelText("Version history"));
  await screen.findByText("Version history");
  await waitFor(()=>expect(document.querySelectorAll(".nt-vitem").length).toBeGreaterThan(0));
  const items=[...document.querySelectorAll(".nt-vitem")];
  fireEvent.click(items[items.length-1]);
  await waitFor(()=>expect(document.querySelector(".nt-vprose")?.textContent).toContain("first draft"));
  fireEvent.click(screen.getByText("Restore"));fireEvent.click(await screen.findByText("Restore",{selector:".btn.primary"}).catch(()=>screen.getAllByText("Restore").pop()));
  await waitFor(async()=>expect((await serverNote(n.id)).body).toContain("first draft"),{timeout:4000});
  await waitFor(()=>expect(document.querySelector(".ProseMirror").textContent).toContain("first draft"));
 });

 it("share dialog creates and revokes a link",async()=>{
  const n=(await call("POST","/notes",{title:"Pub",body:"public words"})).body.note;
  await open();fireEvent.click(await screen.findByText("Pub"));
  await screen.findByLabelText("Note title");
  fireEvent.click(screen.getByLabelText("Share"));
  fireEvent.click(await screen.findByText("Create link"));
  await waitFor(async()=>expect((await call("GET",`/notes/${n.id}/shares`)).body.shares.length).toBe(1));
  await screen.findByText("Active links");
  fireEvent.click(screen.getByLabelText("Revoke link"));
  await waitFor(async()=>expect((await call("GET",`/notes/${n.id}/shares`)).body.shares[0].state).toBe("revoked"));
 });
});

describe("responsive",()=>{
 it("narrow: shows the list first, then the editor page with a back control",async()=>{
  globalThis.__width=420;
  await call("POST","/notes",{title:"Phone",body:"x"});
  await open();
  expect(document.querySelector(".nt")?.dataset.layout).toBe("narrow");
  expect(document.querySelector(".nt-editor")).toBeNull();
  fireEvent.click(await screen.findByText("Phone"));
  await screen.findByLabelText("Note title");
  expect(document.querySelector(".nt-list").hidden).toBe(true);   // the list stays mounted but is hidden while a note is open
  fireEvent.click(screen.getByLabelText("Back to notes"));
  await waitFor(()=>expect(document.querySelector(".nt-list").hidden).toBe(false));
 });
 it("medium: a note opens as a full page and the library is a drawer",async()=>{
  globalThis.__width=800;await call("POST","/notes",{title:"Tab",body:"x"});await open();
  expect(document.querySelector(".nt")?.dataset.layout).toBe("medium");
  expect(document.querySelector(".nt-nav").hidden).toBe(true);
  fireEvent.click(screen.getByTitle("Library: views, notebooks and tags"));
  await waitFor(()=>expect(document.querySelector(".nt-nav.drawer").hidden).toBe(false));
  fireEvent.click(screen.getByLabelText("Close library"));
  await waitFor(()=>expect(document.querySelector(".nt-nav").hidden).toBe(true));
  fireEvent.click(await screen.findByText("Tab"));await screen.findByLabelText("Note title");
  expect(document.querySelector(".nt-list").hidden).toBe(true);
 });
});

describe("dump bar",()=>{
 it("saves a one-line dump as a note in the Inbox",async()=>{
  await open();
  const box=await screen.findByLabelText("Dump");
  fireEvent.change(box,{target:{value:"Buy milk"}});
  fireEvent.keyDown(box,{key:"Enter"});
  await waitFor(async()=>expect((await call("GET","/notes")).body.notes.map(n=>n.title)).toContain("Buy milk"),{timeout:4000});
  await screen.findByText("Buy milk");
  await waitFor(()=>expect(box.value).toBe(""));
  expect((await call("GET","/notes")).body.notes[0].notebookId).toBeNull();
 });

 it("explains why Save stays disabled while a secret is incomplete",async()=>{
  await open();
  fireEvent.click(await screen.findByRole("radio",{name:/Secret/}));
  fireEvent.change(screen.getByLabelText("Secret value"),{target:{value:"sk_test_123"}});
  await waitFor(()=>expect(screen.getByText("Add a name to save this secret")).toBeTruthy());
  expect(screen.getByText("Save").disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Secret value"),{target:{value:""}});
  fireEvent.change(screen.getByLabelText("Name"),{target:{value:"Token"}});
  await waitFor(()=>expect(screen.getByText("Enter the value to save this secret")).toBeTruthy());
  expect(screen.getByText("Save").disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Secret value"),{target:{value:"sk_test_123"}});
  await waitFor(()=>expect(screen.getByText("Save").disabled).toBe(false));
  // Both fields filled: the inline hint must not claim a value is still missing
  expect(screen.queryByRole("alert")).toBeNull();
  // and the hint must be a plain inline span, not the global .err box
  expect(document.querySelector(".nt-dump-hint.err")).toBeNull();
 });

 it("keeps typed secret input when the Secrets filter changes the default kind",async()=>{
  await open();
  fireEvent.click(await screen.findByRole("radio",{name:/Secret/}));
  fireEvent.change(screen.getByLabelText("Name"),{target:{value:"Keep me"}});
  fireEvent.change(screen.getByLabelText("Secret value"),{target:{value:"sk_keep_123"}});
  // Changing the default kind (the old `key={kindHint}` remounted the form
  // and discarded both fields) must keep the typed input.
  fireEvent.click(screen.getByRole("button",{name:/Secrets/}));
  await waitFor(()=>expect(screen.getByLabelText("Name").value).toBe("Keep me"));
  expect(screen.getByLabelText("Name").value).toBe("Keep me");
  expect(screen.getByLabelText("Secret value").value).toBe("sk_keep_123");
  expect(screen.getByText("Save").disabled).toBe(false);
 });

 it("clears stale errors when switching note kinds",async()=>{
  await open();
  fireEvent.click(await screen.findByRole("radio",{name:/Secret/}));
  fireEvent.change(screen.getByLabelText("Secret value"),{target:{value:"sk_test_123"}});
  await waitFor(()=>expect(screen.getByRole("alert")).toBeTruthy());
  fireEvent.click(screen.getByRole("radio",{name:/Note/}));
  await waitFor(()=>expect(screen.queryByRole("alert")).toBeNull());
 });

 it("keeps a secret hidden in the list and reveals it only on request",async()=>{
  await open();
  fireEvent.click(await screen.findByRole("radio",{name:/Secret/}));
  fireEvent.change(screen.getByLabelText("Name"),{target:{value:"Token"}});
  fireEvent.change(screen.getByLabelText("Secret value"),{target:{value:"sk_test_123"}});
  fireEvent.click(screen.getByText("Save"));
  await screen.findByText("Token");
  expect(document.body.textContent).not.toContain("sk_test_123");
  fireEvent.click(screen.getByLabelText("Reveal value"));
  await screen.findByText("sk_test_123");
  fireEvent.click(screen.getByLabelText("Hide value"));
  await waitFor(()=>expect(document.body.textContent).not.toContain("sk_test_123"));
  const n=(await call("GET","/notes")).body.notes.find(x=>x.title==="Token");
  expect(n.tags).toEqual(["secret"]);
 });

 it("turns a pasted address into a link note",async()=>{
  await open();
  const box=await screen.findByLabelText("Dump");
  fireEvent.change(box,{target:{value:"https://example.org/docs"}});
  fireEvent.keyDown(box,{key:"Enter"});
  await screen.findByLabelText("Open example.org");
  const n=(await call("GET","/notes")).body.notes[0];
  expect(n.tags).toEqual(["link"]);expect(n.title).toBe("example.org/docs");
 });
});
