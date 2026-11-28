import { describe, it, expect, beforeAll } from "vitest";
import path from "node:path";
import Database from "better-sqlite3";
import {
  setupUsers,
  makeUser,
  makeClient,
  upload,
  uploadOk,
  mkdir,
  createShare,
  uniq,
} from "./helpers/ownership.js";

/*
 * Regression tests for defects found in Phase 1/2.
 *
 * Every case here now asserts the corrected behaviour. If one of these starts
 * failing, a real regression has been introduced. The file keeps its original
 * name so the Phase 2 history stays traceable.
 */

let admin;

beforeAll(async () => {
  ({ admin } = await setupUsers());
});

const MB = 1024 * 1024;

function setQuota(userId, bytes) {
  const file = path.join(process.env.DUMPBOX_DATA_DIR, "dumpbox.db");
  const db = new Database(file);
  try {
    db.prepare("UPDATE users SET quota_bytes=? WHERE id=?").run(bytes, userId);
  } finally {
    db.close();
  }
}

describe("quota accounting", () => {
  it("trashed files do not consume quota", async () => {
    const u = await makeUser(admin, "q-trash");
    setQuota(u.id, 1 * MB);

    const first = await upload(u.client, `trash-${uniq}.txt`, "a".repeat(600 * 1024));
    expect(first.status).toBe(200);
    const fileId = first.body.ids[0];

    const trashed = await u.client.request("POST", `/api/files/${fileId}/trash`);
    expect(trashed.status).toBe(200);

    const second = await upload(u.client, `trash2-${uniq}.txt`, "b".repeat(600 * 1024));
    expect(second.status).toBe(200);
  });

  it("uploads are rejected when the active quota is exhausted", async () => {
    const u = await makeUser(admin, "q-full");
    setQuota(u.id, 1 * MB);

    expect((await upload(u.client, `full1-${uniq}.txt`, "c".repeat(600 * 1024))).status).toBe(200);
    expect((await upload(u.client, `full2-${uniq}.txt`, "d".repeat(600 * 1024))).status).toBe(413);
  });

  it("copying a folder enforces quota", async () => {
    const u = await makeUser(admin, "q-copy");
    setQuota(u.id, 1 * MB);

    const dir = await mkdir(u.client, `copy-${uniq}`);
    await uploadOk(u.client, `copy-src-${uniq}.txt`, "e".repeat(600 * 1024), dir.path);

    const copied = await u.client.request("POST", `/api/folders/${dir.id}/copy`, {});
    expect(copied.status).toBe(413);
  });

  it("copying nested folders enforces quota for all descendants", async () => {
    const u = await makeUser(admin, "q-copy-nested");
    setQuota(u.id, 1 * MB);

    const root = await mkdir(u.client, `nested-${uniq}`);
    const child = await mkdir(u.client, "child", root.path);
    await uploadOk(u.client, `root-${uniq}.txt`, "f".repeat(400 * 1024), root.path);
    await uploadOk(u.client, `child-${uniq}.txt`, "g".repeat(400 * 1024), child.path);

    const copied = await u.client.request("POST", `/api/folders/${root.id}/copy`, {});
    expect(copied.status).toBe(413);
  });

  it("copying a folder within quota succeeds", async () => {
    const u = await makeUser(admin, "q-copy-ok");
    setQuota(u.id, 1 * MB);

    const dir = await mkdir(u.client, `copy-ok-${uniq}`);
    await uploadOk(u.client, `copy-ok-src-${uniq}.txt`, "h".repeat(300 * 1024), dir.path);

    const copied = await u.client.request("POST", `/api/folders/${dir.id}/copy`, {});
    expect(copied.status).toBe(200);
    expect(copied.body.name).toContain("copy");

    const list = await u.client.request("GET", `/api/folders?path=${encodeURIComponent(copied.body.path)}`);
    expect(list.status).toBe(200);
  });

  it("copying a folder into a chosen destination honours the folder field", async () => {
    const u = await makeUser(admin, "q-copy-dest");
    setQuota(u.id, 20 * MB);

    const source = await mkdir(u.client, `copy-dest-src-${uniq}`);
    await uploadOk(u.client, `copy-dest-file-${uniq}.txt`, "z".repeat(4 * 1024), source.path);
    const destination = await mkdir(u.client, `copy-dest-target-${uniq}`);

    const copied = await u.client.request("POST", `/api/folders/${source.id}/copy`, { folder: destination.path });
    expect(copied.status).toBe(200);
    expect(copied.body.path.startsWith(destination.path + "/")).toBe(true);

    const inDestination = await u.client.request("GET", `/api/folders?path=${encodeURIComponent(destination.path)}`);
    expect(inDestination.status).toBe(200);
    expect(JSON.stringify(inDestination.body).includes(`copy-dest-src-${uniq}`)).toBe(true);
  });

  it("a folder cannot be copied into itself", async () => {
    const u = await makeUser(admin, "q-copy-self");
    const source = await mkdir(u.client, `copy-self-${uniq}`);
    const rejected = await u.client.request("POST", `/api/folders/${source.id}/copy`, { folder: source.path });
    expect(rejected.status).toBe(400);
  });

  it("renaming a folder remains quota-neutral", async () => {
    const u = await makeUser(admin, "q-rename");
    setQuota(u.id, 1 * MB);

    const dir = await mkdir(u.client, `rename-${uniq}`);
    await uploadOk(u.client, `inside-${uniq}.txt`, "i".repeat(600 * 1024), dir.path);

    const renamed = await u.client.request("POST", `/api/folders/${dir.id}/rename`, {
      name: `renamed-${uniq}`,
    });
    expect(renamed.status).toBe(200);
  });
});

describe("user deletion", () => {
  it("refuses to delete a user who still owns files, and keeps the data", async () => {
    const u = await makeUser(admin, "del-user");
    const fileId = await uploadOk(u.client, `owned-${uniq}.txt`, `owned ${uniq}`);

    const deleted = await admin.request("DELETE", `/api/admin/users/${u.id}`);
    expect(deleted.status).toBe(409);
    expect(deleted.body.code).toBe("USER_HAS_DATA");
    expect(deleted.body.owned.files).toBeGreaterThan(0);

    const stillThere = await u.client.request("GET", `/api/files/${fileId}/download`);
    expect(stillThere.status).toBe(200);
    expect((await u.client.request("GET", "/api/session")).body.authenticated).toBe(true);
  });

  it("deletes a user with no owned data and invalidates their session", async () => {
    const u = await makeUser(admin, "del-empty");

    const deleted = await admin.request("DELETE", `/api/admin/users/${u.id}`);
    expect(deleted.status).toBe(200);

    const after = await u.client.request("GET", "/api/session");
    expect(after.body.authenticated).toBeFalsy();
  });
});

describe("folder deletion", () => {
  it("refuses to delete a folder with an active share", async () => {
    const u = await makeUser(admin, "del-folder");
    const dir = await mkdir(u.client, `shared-${uniq}`);
    const share = await createShare(u.client, { folderId: dir.id });
    expect(share.status).toBe(200);
    const token = share.body.share.token;

    const deleted = await u.client.request("DELETE", `/api/folders/${dir.id}`);
    expect(deleted.status).toBe(409);
    expect(deleted.body.code).toBe("FOLDER_HAS_ACTIVE_SHARES");

    // The share and folder must both still work.
    expect((await makeClient().request("GET", `/api/public/share/${token}`)).status).toBe(200);
    expect((await u.client.request("GET", "/api/folders/all")).status).toBe(200);
  });

  it("deletes a folder after its share has been revoked", async () => {
    const u = await makeUser(admin, "del-folder-revoked");
    const dir = await mkdir(u.client, `shared-revoked-${uniq}`);
    const share = await createShare(u.client, { folderId: dir.id });
    expect(share.status).toBe(200);

    const revoked = await u.client.request("DELETE", `/api/shares/${share.body.share.token}`);
    expect(revoked.status).toBe(200);

    const deleted = await u.client.request("DELETE", `/api/folders/${dir.id}`);
    expect(deleted.status).toBe(200);
  });
});

describe("public share passwords", () => {
  it("rejects a password supplied in the query string", async () => {
    const u = await makeUser(admin, "share-query");
    const fileId = await uploadOk(u.client, `secret-${uniq}.txt`, `secret ${uniq}`);
    const share = await createShare(u.client, {
      fileId,
      password: "correct-horse-battery",
    });
    expect(share.status).toBe(200);
    const token = share.body.share.token;

    const res = await u.client.request(
      "GET",
      `/api/public/share/${token}/download?password=correct-horse-battery`
    );
    expect(res.status).toBe(401);
  });

  it("accepts a password supplied in the request body", async () => {
    const u = await makeUser(admin, "share-body");
    const fileId = await uploadOk(u.client, `secret-body-${uniq}.txt`, `secret body ${uniq}`);
    const share = await createShare(u.client, {
      fileId,
      password: "correct-horse-battery",
    });
    const token = share.body.share.token;

    const res = await u.client.request("POST", `/api/public/share/${token}/download`, {
      password: "correct-horse-battery",
    });
    expect(res.status).toBe(200);
  });

  it("throttles repeated wrong passwords", async () => {
    const u = await makeUser(admin, "share-throttle");
    const fileId = await uploadOk(u.client, `throttle-${uniq}.txt`, `throttle ${uniq}`);
    const share = await createShare(u.client, { fileId, password: "right-password" });
    const token = share.body.share.token;

    for (let i = 0; i < 10; i += 1) {
      const res = await u.client.request("POST", `/api/public/share/${token}/download`, {
        password: `wrong-${i}`,
      });
      expect(res.status).toBe(401);
    }

    const blocked = await u.client.request("POST", `/api/public/share/${token}/download`, {
      password: "right-password",
    });
    expect(blocked.status).toBe(429);
  });
});

describe("one-time shares", () => {
  it("HEAD and metadata checks do not consume a one-time share", async () => {
    const u = await makeUser(admin, "share-once");
    const fileId = await uploadOk(u.client, `once-${uniq}.txt`, `once ${uniq}`);
    const share = await createShare(u.client, { fileId, oneTime: true });
    expect(share.status).toBe(200);
    const token = share.body.share.token;

    expect((await u.client.request("GET", `/api/public/share/${token}`)).status).toBe(200);
    expect((await u.client.request("HEAD", `/api/public/share/${token}/download`)).status).toBe(200);

    const real = await u.client.request("GET", `/api/public/share/${token}/download`);
    expect(real.status).toBe(200);

    const second = await u.client.request("GET", `/api/public/share/${token}/download`);
    expect(second.status).toBe(410);
  });

  it("allows exactly one concurrent download", async () => {
    const u = await makeUser(admin, "share-concurrent");
    const fileId = await uploadOk(u.client, `concurrent-${uniq}.txt`, `concurrent ${uniq}`);
    const share = await createShare(u.client, { fileId, oneTime: true });
    const token = share.body.share.token;
    const anon = makeClient();

    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        anon.request("GET", `/api/public/share/${token}/download`)
      )
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 410)).toHaveLength(5);
  });
});
