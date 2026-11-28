import { describe, it, expect, beforeAll } from "vitest";
import {
  uniq, setupUsers, uploadOk, mkdir, createShare, listTokens, zipHas,
} from "./helpers/ownership.js";

/*
 * Two-user share ownership tests (file shares, folder shares, bundles, revocation,
 * public links, wildcard folder names and the shared "@dump" folder row).
 */
let A, B, anon;
const a = {};
const b = {};

beforeAll(async () => {
  ({ A, B, anon } = await setupUsers());

  for (const [u, o, tag] of [[A, a, "a"], [B, b, "b"]]) {
    o.name1 = `${tag}-one-${uniq}.txt`;
    o.name2 = `${tag}-two-${uniq}.txt`;
    o.inName = `${tag}-in-dir-${uniq}.txt`;
    o.body1 = `${tag} content one ${uniq}`;
    o.file1 = await uploadOk(u.client, o.name1, o.body1);
    o.file2 = await uploadOk(u.client, o.name2, `${tag} content two ${uniq}`);
    o.folder = await mkdir(u.client, `${tag}-dir-${uniq}`);
    await uploadOk(u.client, o.inName, `${tag} inside ${uniq}`, o.folder.path);
  }

  // B's own shares (file, folder, bundle) and A's own file share.
  const bf = await createShare(B.client, { fileId: b.file1 });
  const bd = await createShare(B.client, { folderId: b.folder.id });
  const bb = await createShare(B.client, { files: [b.file1, b.file2] });
  for (const r of [bf, bd, bb]) expect(r.status).toBe(200);
  b.fileToken = bf.body.share.token;
  b.folderToken = bd.body.share.token;
  b.bundleToken = bb.body.share.token;
  expect(bb.body.share.type).toBe("bundle");

  const af = await createShare(A.client, { fileId: a.file1 });
  expect(af.status).toBe(200);
  a.fileToken = af.body.share.token;
});

// POST /api/shares answers 404 whenever any requested id does not resolve for
// the caller (foreign files/folders included). Non-2xx reveals nothing about
// whether the foreign id exists; v1 behaves identically (ITEM_NOT_FOUND).
describe("share creation is scoped to the logged-in owner", () => {
  it("rejects sharing another user's file", async () => {
    expect((await createShare(A.client, { fileId: b.file1 })).status).toBe(404);
  });

  it("rejects sharing another user's folder", async () => {
    expect((await createShare(A.client, { folderId: b.folder.id })).status).toBe(404);
  });

  it("rejects a bundle that mixes own and foreign items", async () => {
    expect((await createShare(A.client, { files: [a.file1, b.file1] })).status).toBe(404);
    expect(
      (await createShare(A.client, { files: [a.file1], folders: [b.folder.id] })).status
    ).toBe(404);
  });

  it("answers a foreign id exactly like a nonexistent id (no existence oracle)", async () => {
    const foreign = await createShare(A.client, { fileId: b.file1 });
    const missing = await createShare(A.client, { fileId: 2147480000 });
    expect(foreign.status).toBe(missing.status);
    expect(foreign.body).toEqual(missing.body);
  });
});

describe("listing is scoped to the logged-in owner", () => {
  it("does not return another user's file, folder or bundle shares", async () => {
    const seenByA = await listTokens(A.client);
    for (const t of [b.fileToken, b.folderToken, b.bundleToken]) {
      expect(seenByA).not.toContain(t);
    }
    expect(seenByA).toContain(a.fileToken);
  });

  it("still returns the owner's own shares", async () => {
    const seenByB = await listTokens(B.client);
    for (const t of [b.fileToken, b.folderToken, b.bundleToken]) {
      expect(seenByB).toContain(t);
    }
    expect(seenByB).not.toContain(a.fileToken);
  });
});

describe("revocation is scoped to the logged-in owner", () => {
  it("does not let A revoke B's shares; B's public links keep working", async () => {
    for (const t of [b.fileToken, b.folderToken, b.bundleToken]) {
      const del = await A.client.request("DELETE", `/api/shares/${t}`);
      expect(del.status).toBe(404);
      const pub = await anon.request("GET", `/api/public/share/${t}`);
      expect(pub.status).toBe(200);
    }
  });

  it("lets the owner revoke their own share (public link then answers 410)", async () => {
    const created = await createShare(B.client, { fileId: b.file2 });
    expect(created.status).toBe(200);
    const t = created.body.share.token;

    expect((await A.client.request("DELETE", `/api/shares/${t}`)).status).toBe(404);
    expect((await anon.request("GET", `/api/public/share/${t}`)).status).toBe(200);

    expect((await B.client.request("DELETE", `/api/shares/${t}`)).status).toBe(200);
    expect((await anon.request("GET", `/api/public/share/${t}`)).status).toBe(410);
  });
});

describe("bundles record and enforce their owner", () => {
  it("are listed and revocable only by the creator", async () => {
    const created = await createShare(A.client, { files: [a.file1, a.file2] });
    expect(created.status).toBe(200);
    expect(created.body.share.type).toBe("bundle");
    const t = created.body.share.token;

    expect(await listTokens(A.client)).toContain(t);
    expect(await listTokens(B.client)).not.toContain(t);
    expect((await B.client.request("DELETE", `/api/shares/${t}`)).status).toBe(404);
    expect((await anon.request("GET", `/api/public/share/${t}`)).status).toBe(200);
    expect((await A.client.request("DELETE", `/api/shares/${t}`)).status).toBe(200);
    expect((await anon.request("GET", `/api/public/share/${t}`)).status).toBe(410);
  });
});

describe("public links keep working without a login", () => {
  it("serves a file share to an anonymous recipient", async () => {
    const meta = await anon.request("GET", `/api/public/share/${b.fileToken}`);
    expect(meta.status).toBe(200);
    expect(meta.body.share.type).toBe("file");
    const dl = await anon.request("GET", `/api/public/share/${b.fileToken}/download`);
    expect(dl.status).toBe(200);
    expect(dl.body.toString()).toContain(b.body1);
  });

  it("serves folder and bundle shares as ZIPs containing the owner's files", async () => {
    const folderZip = await anon.request("GET", `/api/public/share/${b.folderToken}/download`);
    expect(folderZip.status).toBe(200);
    expect(zipHas(folderZip.body, b.inName)).toBe(true);

    const bundleZip = await anon.request("GET", `/api/public/share/${b.bundleToken}/download`);
    expect(bundleZip.status).toBe(200);
    expect(zipHas(bundleZip.body, b.name1)).toBe(true);
    expect(zipHas(bundleZip.body, b.name2)).toBe(true);
  });

  it("still enforces the password on protected links", async () => {
    const password = `share-pw-${uniq}`;
    const created = await createShare(B.client, { fileId: b.file1, password });
    expect(created.status).toBe(200);
    const t = created.body.share.token;

    const meta = await anon.request("GET", `/api/public/share/${t}`);
    expect(meta.status).toBe(200);
    expect(meta.body.share.passwordRequired).toBe(true);

    expect((await anon.request("GET", `/api/public/share/${t}/download`)).status).toBe(401);

    // Query-string passwords are deliberately rejected: they leak into proxy
    // logs, browser history and Referer headers.
    expect(
      (await anon.request("GET", `/api/public/share/${t}/download?password=nope`)).status
    ).toBe(401);
    expect(
      (await anon.request(
        "GET",
        `/api/public/share/${t}/download?password=${encodeURIComponent(password)}`
      )).status
    ).toBe(401);

    // Passwords are accepted in the request body, which is what the public page
    // now uses.
    const viaPost = await anon.request("POST", `/api/public/share/${t}/download`, { password });
    expect(viaPost.status).toBe(200);
    expect(viaPost.body.toString()).toContain(b.body1);
  });
});

describe("folder shares never include another owner's files", () => {
  it("ignores B's files when A's folder name contains a LIKE wildcard", async () => {
    const w = "w" + uniq; // unique prefix: folder paths are globally UNIQUE
    const aFolder = await mkdir(A.client, `${w}%`);
    const aName = `a-in-wild-${uniq}.txt`;
    const bName = `b-leak-wild-${uniq}.txt`;
    await uploadOk(A.client, aName, "A data", aFolder.path);
    await uploadOk(B.client, bName, "B private data", `${w}-bdir/inner`);

    const created = await createShare(A.client, { folderId: aFolder.id });
    expect(created.status).toBe(200);
    const zip = await anon.request(
      "GET",
      `/api/public/share/${created.body.share.token}/download`
    );
    expect(zip.status).toBe(200);
    expect(zipHas(zip.body, aName)).toBe(true);
    expect(zipHas(zip.body, bName)).toBe(false);
  });

  it("ignores B's flat dump files when A shares the '@dump' folder row", async () => {
    const aName = `a-dump-${uniq}.txt`;
    const bName = `b-dump-${uniq}.txt`;
    // Precondition: this creates the '@dump' and '@dump/sub' rows owned by A.
    // Folder paths are globally UNIQUE, so if another user already owns an '@dump...'
    // row this upload fails loudly (see the separate "@dump collision" finding).
    await uploadOk(A.client, aName, "A dump", "@dump/sub");
    await uploadOk(B.client, bName, "B dump", "@dump");

    const all = await A.client.request("GET", "/api/folders/all");
    const dumpRow = all.body.folders.find((f) => f.path === "@dump");
    expect(dumpRow, "precondition: A must own the '@dump' folder row").toBeTruthy();

    const created = await createShare(A.client, { folderId: dumpRow.id });
    expect(created.status).toBe(200);
    const zip = await anon.request(
      "GET",
      `/api/public/share/${created.body.share.token}/download`
    );
    expect(zip.status).toBe(200);
    expect(zipHas(zip.body, aName)).toBe(true);
    expect(zipHas(zip.body, bName)).toBe(false);
  });
});
