import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, beforeAll } from "vitest";
import {
  BASE, uniq, rawFetch, setupUsers, uploadOk, mkdir, createShare, basicAuth,
} from "./helpers/ownership.js";

/*
 * Ownership tests for the modules that sit next to shares: Notes attachments,
 * WebDAV and Local Files import. Users A and B are separate sessions created in
 * helpers/ownership.js; nothing here uses the shared cookie from setup.js.
 */
let admin, A, B, anon;
const a = {};
const b = {};

beforeAll(async () => {
  ({ admin, A, B, anon } = await setupUsers());
  a.name = `a-notes-file-${uniq}.txt`;
  a.body = `A notes file ${uniq}`;
  a.file = await uploadOk(A.client, a.name, a.body);
  b.name = `b-notes-file-${uniq}.txt`;
  b.body = `B private notes file ${uniq}`;
  b.file = await uploadOk(B.client, b.name, b.body);
});

describe("notes cannot reference another user's files", () => {
  it("rejects attaching a foreign file but accepts an owned one", async () => {
    const note = (await A.client.request("POST", "/api/notes", { title: "att", body: "x" })).body.note;
    const foreign = await A.client.request("POST", `/api/notes/${note.id}/attachments`, { fileId: b.file });
    expect(foreign.status).toBe(404);
    const own = await A.client.request("POST", `/api/notes/${note.id}/attachments`, { fileId: a.file });
    expect(own.status).toBe(200);
    const ids = own.body.attachments.map((x) => x.id);
    expect(ids).toContain(a.file);
    expect(ids).not.toContain(b.file);
  });

  it("does not turn an inline reference to a foreign file into an attachment", async () => {
    const body = `![x](/dumpbox/api/files/${b.file}/preview)`;
    const note = (await A.client.request("POST", "/api/notes", { title: "inline-foreign", body })).body.note;
    const list = await A.client.request("GET", `/api/notes/${note.id}/attachments`);
    expect(list.body.attachments.map((x) => x.id)).not.toContain(b.file);

    const shared = await A.client.request("POST", `/api/notes/${note.id}/share`, {});
    expect(shared.status).toBe(200);
    const open = await anon.request("POST", `/api/public/note/${shared.body.token}/open`, {});
    expect(open.status).toBe(200);
    expect(open.body.note.html).not.toContain(`/file/${b.file}`);
  });

  it("still serves the note owner's own inline file through a public note link", async () => {
    const body = `![x](/dumpbox/api/files/${a.file}/preview)`;
    const note = (await A.client.request("POST", "/api/notes", { title: "inline-own", body })).body.note;
    const shared = await A.client.request("POST", `/api/notes/${note.id}/share`, {});
    const open = await anon.request("POST", `/api/public/note/${shared.body.token}/open`, {});
    expect(open.status).toBe(200);
    const m = /src="([^"]*\/file\/\d+[^"]*)"/.exec(open.body.note.html);
    expect(m, "owner's file should be linked in the public note").toBeTruthy();
    const url = m[1].replace(/&amp;/g, "&").replace(/^\/dumpbox/, "");
    const file = await anon.request("GET", url);
    expect(file.status).toBe(200);
    expect(file.body.toString()).toContain(a.body);
  });

  it("files uploaded from the note editor belong to the uploader", async () => {
    const note = (await A.client.request("POST", "/api/notes", { title: "up", body: "x" })).body.note;
    const boundary = "NoteUp" + uniq;
    const content =
      `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="note-up-${uniq}.txt"\r\n` +
      `Content-Type: text/plain\r\n\r\nnote upload ${uniq}\r\n--${boundary}--\r\n`;
    const up = await A.client.request("POST", `/api/notes/${note.id}/upload`, undefined, {
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
      body: Buffer.from(content),
    });
    expect(up.status).toBe(200);
    const id = up.body.files[0].id;
    expect((await A.client.request("GET", `/api/files/${id}/download`)).status).toBe(200);
    expect((await B.client.request("GET", `/api/files/${id}/download`)).status).toBe(404);
  });
});

describe("WebDAV is scoped to the authenticated user", () => {
  const enc = encodeURIComponent;
  let tokA, tokB;
  const bDir = `dav-b-${uniq}`;
  const bFile = `b-dav-${uniq}.txt`;
  const bRoot = `b-dav-root-${uniq}.txt`;
  const dav = (user, tok, method, p, extra = {}, body) =>
    rawFetch()(`${BASE}/webdav/${p}`, {
      method,
      headers: { Authorization: basicAuth(user.username, tok), ...extra },
      body,
    });

  beforeAll(async () => {
    tokA = (await A.client.request("POST", "/api/webdav/credentials", { label: "own-a" })).body.token;
    tokB = (await B.client.request("POST", "/api/webdav/credentials", { label: "own-b" })).body.token;
    expect(tokA && tokB).toBeTruthy();
    expect((await dav(B, tokB, "MKCOL", enc(bDir))).status).toBe(201);
    expect((await dav(B, tokB, "PUT", `${enc(bDir)}/${enc(bFile)}`, { "Content-Type": "text/plain" }, "B dav secret")).status).toBe(201);
    expect((await dav(B, tokB, "PUT", enc(bRoot), { "Content-Type": "text/plain" }, "B root secret")).status).toBe(201);
  });

  it("does not list another user's folders or files", async () => {
    const mine = await (await dav(A, tokA, "PROPFIND", "", { Depth: "1" })).text();
    expect(mine).not.toContain(bDir);
    expect(mine).not.toContain(bRoot);
    // Root PROPFIND now lists only the two virtual roots (DUMP + FILES);
    // top-level files, including bRoot, live under FILES.
    const theirs = await (await dav(B, tokB, "PROPFIND", "FILES/", { Depth: "1" })).text();
    expect(theirs).toContain(bDir);
    expect(theirs).toContain(bRoot);
  });

  it("does not let A read, write into, overwrite, move or delete B's data", async () => {
    expect((await dav(A, tokA, "GET", `${enc(bDir)}/${enc(bFile)}`)).status).toBe(404);
    expect((await dav(A, tokA, "GET", enc(bRoot))).status).toBe(404);
    expect((await dav(A, tokA, "PUT", `${enc(bDir)}/${enc(bFile)}`, {}, "A overwrite")).status).toBe(409);
    expect((await dav(A, tokA, "DELETE", `${enc(bDir)}/${enc(bFile)}`)).status).toBe(404);
    expect((await dav(A, tokA, "MKCOL", enc(bDir))).status).toBe(201);
    expect((await dav(A, tokA, "MOVE", enc(bRoot), { Destination: `${BASE}/webdav/${enc("stolen-" + bRoot)}` })).status).toBe(404);

    // A same-named file at the root is A's own file and must not touch B's.
    expect((await dav(A, tokA, "PUT", enc(bRoot), { "Content-Type": "text/plain" }, "A root")).status).toBe(201);
    expect(await (await dav(A, tokA, "GET", enc(bRoot))).text()).toBe("A root");
    expect(await (await dav(B, tokB, "GET", enc(bRoot))).text()).toBe("B root secret");
    expect(await (await dav(B, tokB, "GET", `${enc(bDir)}/${enc(bFile)}`)).text()).toBe("B dav secret");
  });

  it("creates owned records, so the owner sees WebDAV uploads in the file manager", async () => {
    const mineB = await B.client.request("GET", "/api/files");
    expect(mineB.body.some((f) => f.original_name === bFile && f.folder === bDir)).toBe(true);
    const mineA = await A.client.request("GET", "/api/files");
    expect(mineA.body.some((f) => f.folder === bDir)).toBe(false);
    expect((await B.client.request("GET", "/api/folders/all")).body.folders.some((f) => f.path === bDir)).toBe(true);
  });
});

describe("Local Files import creates files the importer owns (admin only)", () => {
  it("imports into the importer's account so the import-then-share flow works", async () => {
    const dir = process.env.DUMPBOX_TEST_LOCAL_DIR;
    expect(dir, "scripts/test-isolated.sh must export DUMPBOX_TEST_LOCAL_DIR").toBeTruthy();
    const name = `local-import-${uniq}.txt`;
    fs.writeFileSync(path.join(dir, name), `local import ${uniq}`);

    expect((await A.client.request("GET", "/api/local-files/roots")).status).toBe(403);
    const roots = await admin.request("GET", "/api/local-files/roots");
    expect(roots.status).toBe(200);
    const root = roots.body.roots.find((r) => r.name === "Test");
    expect(root, "test local root must be registered").toBeTruthy();

    const imp = await admin.request("POST", "/api/local-files/import", { root: root.id, path: name });
    expect(imp.status).toBe(200);
    const share = await createShare(admin, { fileId: imp.body.file.id });
    expect(share.status).toBe(200);
    const dl = await anon.request("GET", `/api/public/share/${share.body.share.token}/download`);
    expect(dl.status).toBe(200);
    expect(dl.body.toString()).toBe(`local import ${uniq}`);
    expect((await admin.request("GET", "/api/files")).body.some((f) => f.id === imp.body.file.id)).toBe(true);
  });

  it("will not import into a folder that belongs to another user", async () => {
    const dir = process.env.DUMPBOX_TEST_LOCAL_DIR;
    const name = `local-import-b-${uniq}.txt`;
    fs.writeFileSync(path.join(dir, name), "x");
    const folder = await mkdir(B.client, `b-local-dest-${uniq}`);
    const root = (await admin.request("GET", "/api/local-files/roots")).body.roots.find((r) => r.name === "Test");
    const imp = await admin.request("POST", "/api/local-files/import", { root: root.id, path: name, folder: folder.path });
    expect(imp.status).toBe(404);
  });
});
