import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

import { FileManagerApp } from "../src/main.jsx";

/* Live disposable backend (:3072 via tests/setup.js) — same pattern as the other
 * isolated frontend tests. This file verifies the main file manager's loading,
 * empty and error states (Phase 1). */

const API="http://127.0.0.1:3072/api";
const ROOT=path.resolve(import.meta.dirname??path.dirname(new URL(import.meta.url).pathname),"../..");

function portOpen(port){
  return new Promise(ok=>{
    const s=net.connect({port,host:"127.0.0.1"});
    s.once("connect",()=>{s.destroy();ok(true)});
    s.once("error",()=>ok(false));
  });
}

let backend=null;
beforeAll(async()=>{
  // Reuse a backend already listening on :3072 (test-isolated.sh) or spawn one.
  if(!(await portOpen(3072))){
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"dumpbox-fsstates-"));
    backend=spawn(process.execPath,[path.join(ROOT,"backend/server.js")],{
      env:{...process.env,PORT:"3072",HOST:"127.0.0.1",DUMPBOX_DATA_DIR:path.join(dir,"data"),DUMPBOX_STORAGE_DIR:path.join(dir,"storage"),DUMPBOX_SESSION_SECRET:"fsstates-test-secret"},
      stdio:["ignore","ignore","pipe"]
    });
    let attempts=0;
    while(attempts<40&&!(await portOpen(3072))){await new Promise(r=>setTimeout(r,250));attempts++}
    if(!(await portOpen(3072)))throw new Error("disposable backend did not come up");
  }
  // First admin setup is one-shot; ignore if it already happened.
  const adminUser=process.env.DUMPBOX_TEST_USER||"tester";
  const adminPass=process.env.DUMPBOX_TEST_PASSWORD||"pw-tester-123";
  try{
    await fetch(API+"/setup",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username:adminUser,password:adminPass})});
  }catch{}
  let r=await fetch(API+"/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username:adminUser,password:adminPass})});
  if(!r.ok)throw new Error("login failed in beforeAll: "+r.status);
  // Use a dedicated fresh account so the empty state is deterministic even
  // when the shared suite backend already has files under the admin account.
  const fresh="st-empty-"+Date.now().toString(36);
  const mk=await fetch(API+"/admin/users",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username:fresh,password:"FreshPass123!",role:"USER",quotaGb:1})});
  if(mk.status!==200&&mk.status!==201)throw new Error("create fresh user failed: "+mk.status);
  r=await fetch(API+"/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username:fresh,password:"FreshPass123!"})});
  if(!r.ok)throw new Error("fresh login failed in beforeAll: "+r.status);
  return r;
},30000);

afterAll(()=>{ if(backend){try{backend.kill("SIGTERM")}catch{}} });

afterEach(()=>{ cleanup(); });

describe("main file list states",()=>{

  it("shows the empty state when the account has no files",async()=>{
    const {container}=render(<FileManagerApp/>);
    await waitFor(()=>expect(container.innerHTML).toContain("This folder is empty"),{timeout:8000});
    // The empty state guides the user (upload/new-folder actions exist).
    expect(container.innerHTML).toContain("Upload files");
    expect(container.innerHTML).toContain("New Folder");
  },15000);

  it("shows an error state with retry when loading files fails, not a silent empty list",async()=>{
    const realFetch=globalThis.fetch;
    // Fail only the file/storage reads; let session/profile/system succeed.
    globalThis.fetch=async(url,opts={})=>{
      const u=String(url);
      if(u.includes("/api/files?")||u.includes("/api/storage")){
        return new Response(JSON.stringify({error:"Simulated storage outage"}),{status:500,headers:{"Content-Type":"application/json"}});
      }
      return realFetch(url,opts);
    };
    try{
      const {container}=render(<FileManagerApp/>);
      await waitFor(()=>expect(container.innerHTML).toContain("Could not load files"),{timeout:8000});
      expect(container.innerHTML).toContain("Simulated storage outage");
      expect(container.innerHTML).toContain("Try again");
      // The empty state must not be shown in place of the error.
      expect(container.innerHTML).not.toContain("This folder is empty");
      // Retry re-runs the load; with fetch restored (success), files appear.
      globalThis.fetch=realFetch;
      fireEvent.click(screen.getByRole("button",{name:/Try again/i}));
      await waitFor(()=>expect(container.innerHTML).toContain("This folder is empty"),{timeout:8000});
    }finally{
      globalThis.fetch=realFetch;
    }
  },20000);

  it("shows a loading placeholder while the first file request is in flight",async()=>{
    const realFetch=globalThis.fetch;
    let release;
    const gate=new Promise(r=>{release=r});
    globalThis.fetch=async(url,opts={})=>{
      const u=String(url);
      if(u.includes("/api/files?")||u.includes("/api/storage"))await gate;
      return realFetch(url,opts);
    };
    try{
      const {container}=render(<FileManagerApp/>);
      await waitFor(()=>expect(container.innerHTML).toContain("Loading…"),{timeout:8000});
      release();
      await waitFor(()=>expect(container.innerHTML).toContain("This folder is empty"),{timeout:8000});
    }finally{
      release&&release();
      globalThis.fetch=realFetch;
    }
  },20000);
});
