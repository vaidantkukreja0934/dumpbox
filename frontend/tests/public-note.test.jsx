import React from "react";
import{it,expect,beforeAll,afterEach,vi}from"vitest";
import{render,screen,waitFor,fireEvent,cleanup}from"@testing-library/react";
import PublicNote from"../src/notes/PublicNote.jsx";
const call=async(m,p,j)=>{const r=await fetch("/dumpbox/api"+p,{method:m,headers:j?{"Content-Type":"application/json"}:undefined,body:j?JSON.stringify(j):undefined});return{status:r.status,body:await r.json().catch(()=>null)}};
const Mark=()=><svg/>;
beforeAll(async()=>{await call("POST","/login",{username:"tester",password:"pw-tester-123"})});
afterEach(()=>{cleanup();vi.unstubAllGlobals()});
it("renders an open shared note as sanitised HTML with download links",async()=>{
 const n=(await call("POST","/notes",{title:"Public One",body:"# Hi\n\n**bold** <script>window.__x=1</script> <img src=x onerror=\"window.__x=1\">"})).body.note;
 const{token}=(await call("POST",`/notes/${n.id}/share`,{})).body;
 render(<PublicNote token={token} Mark={Mark}/>);
 await screen.findByText("Public One",{}, {timeout:10000});
 await waitFor(()=>expect(document.querySelector(".nt-public-body strong")?.textContent).toBe("bold"));
 expect(document.querySelector(".nt-public-body script")).toBeNull();
 expect(document.querySelector(".nt-public-body img")).toBeNull();
 expect(window.__x).toBeUndefined();
 expect(screen.getAllByText(/Markdown|Word/).length).toBe(2);
});
it("asks for a password and handles wrong and correct responses deterministically",async()=>{
 const n=(await call("POST","/notes",{title:"Locked",body:"secret body"})).body.note;
 const{token}=(await call("POST",`/notes/${n.id}/share`,{password:"hunter22"})).body;
 const fakeFetch=vi.fn(async(url,options={})=>{
  const root=`/dumpbox/api/public/note/${token}`;
  if(url===root)return new Response(JSON.stringify({passwordRequired:true,title:""}),{status:200,headers:{"Content-Type":"application/json"}});
  if(url===`${root}/open`){
   const body=JSON.parse(options.body||"{}");
   return body.password==="hunter22"
    ?new Response(JSON.stringify({note:{title:"Locked",html:"<p>secret body</p>",updatedAt:new Date().toISOString()},allowDownload:false,exports:null}),{status:200,headers:{"Content-Type":"application/json"}})
    :new Response(JSON.stringify({error:"Password required or incorrect"}),{status:401,headers:{"Content-Type":"application/json"}});
  }
  throw new Error(`Unexpected mocked request: ${url}`);
 });
 vi.stubGlobal("fetch",fakeFetch);
 render(<PublicNote token={token} Mark={Mark}/>);
 await screen.findByText("Protected note");
 expect(document.body.textContent).not.toContain("secret body");
 const input=screen.getByPlaceholderText("Password");
 fireEvent.change(input,{target:{value:"nope"}});fireEvent.click(screen.getByText("Open note"));
 await screen.findByText(/incorrect/i);
 fireEvent.change(input,{target:{value:"hunter22"}});fireEvent.click(screen.getByText("Open note"));
 await screen.findByText("secret body");
 expect(JSON.parse(fakeFetch.mock.calls.at(-1)[1].body).password).toBe("hunter22");
});
it("shows an unavailable page for a revoked link",async()=>{
 const n=(await call("POST","/notes",{title:"Gone",body:"x"})).body.note;
 const{token}=(await call("POST",`/notes/${n.id}/share`,{})).body;
 await call("DELETE","/note-shares/"+token);
 render(<PublicNote token={token} Mark={Mark}/>);
 await screen.findByText("Note unavailable");
});
