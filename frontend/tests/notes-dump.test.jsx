import{describe,it,expect}from"vitest";
import{buildDump,secretBody,secretValue,kindOf,urlIn,hostOf}from"../src/notes/dump.jsx";

describe("dump helpers",()=>{
 it("builds notes from one-line, multi-line and long text",()=>{
  expect(buildDump({kind:"note",text:"Buy milk",name:"",value:""})).toEqual({title:"Buy milk",body:"",tags:[]});
  expect(buildDump({kind:"note",text:"Plan\nline two\nline three",name:"",value:""})).toEqual({title:"Plan",body:"line two\nline three",tags:[]});
  const long="x".repeat(100),r=buildDump({kind:"note",text:long,name:"",value:""});
  expect(r.title.length).toBe(80);expect(r.body).toBe(long);
 });
 it("detects links and rejects bad addresses",()=>{
  expect(buildDump({kind:"note",text:"https://www.docker.com/compose/x",name:"",value:""})).toEqual({title:"docker.com/compose/x",body:"https://www.docker.com/compose/x",tags:["link"]});
  expect(buildDump({kind:"link",text:"example.org",name:"",value:""}).body).toBe("https://example.org");
  expect(()=>buildDump({kind:"link",text:"hello world",name:"",value:""})).toThrow("Enter a web address");
 });
 it("stores secrets in a fence so the value round-trips exactly",()=>{
  const s=buildDump({kind:"secret",text:"",name:" API key ",value:"sk_live_a*b_c#d"});
  expect(s).toEqual({title:"API key",body:"```\nsk_live_a*b_c#d\n```",tags:["secret"]});
  expect(secretValue(s.body)).toBe("sk_live_a*b_c#d");
  expect(secretValue(secretBody("a```b"))).toBe("a```b");
  expect(secretValue("plain text value")).toBe("plain text value");
  expect(()=>buildDump({kind:"secret",text:"",name:"",value:"x"})).toThrow("Give the secret a name");
 });
 it("normalises checklist lines",()=>{
  const c=buildDump({kind:"checklist",text:"- [ ] one\n* two\n\n three ",name:"Move",value:""});
  expect(c).toEqual({title:"Move",body:"- [ ] one\n- [ ] two\n- [ ] three",tags:["checklist"]});
  expect(()=>buildDump({kind:"checklist",text:"  \n ",name:"",value:""})).toThrow("Add at least one item");
 });
 it("reads the kind from reserved tags",()=>{
  expect([kindOf({tags:["Secret","x"]}),kindOf({tags:["link"]}),kindOf({tags:[]}),kindOf({})]).toEqual(["secret","link","note","note"]);
  expect([urlIn("go to https://a.io/x now"),hostOf("https://www.a.io/x")]).toEqual(["https://a.io/x","a.io"]);
 });
});
