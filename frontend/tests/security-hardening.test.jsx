import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { uniq, setupUsers, uploadOk, mkdir, createShare } from "./helpers/ownership.js";

let admin, A, anon;
let db;
let ownedFile;
let ownedFolder;

beforeAll(async () => {
  ({ admin, A, anon } = await setupUsers());

  ownedFile = await uploadOk(A.client, `legacy-file-${uniq}.txt`, `legacy ${uniq}`);
  ownedFolder = await mkdir(A.client, `legacy-folder-${uniq}`);

  db = new Database(path.join(process.env.DUMPBOX_DATA_DIR, "dumpbox.db"));
});

afterAll(() => {
  if (db) db.close();
});

describe("server administration settings", () => {
  it("shows readiness details only to an administrator", async () => {
    const settings = await admin.request("GET", "/api/admin/settings");
    expect(settings.status).toBe(200);
    expect(settings.body.health).toEqual(expect.objectContaining({
      database: "ready",
      storage: "ready",
    }));
    expect(settings.body).toHaveProperty("volumes");
    expect(settings.body).toHaveProperty("features.webdavEnabled");

    const denied = await A.client.request("GET", "/api/admin/settings");
    expect(denied.status).toBe(403);
    const privateBackup = await A.client.request("GET", "/api/admin/backup");
    expect(privateBackup.status).toBe(403);
    const privateRestore = await A.client.request("POST", "/api/admin/restore");
    expect(privateRestore.status).toBe(403);
  });

  it("rejects unsafe upload limits without changing settings", async () => {
    const before = await admin.request("GET", "/api/admin/settings");
    const invalid = await admin.request("PATCH", "/api/admin/settings/features", { uploadMaxGb: 0 });
    const after = await admin.request("GET", "/api/admin/settings");
    expect(invalid.status).toBe(400);
    expect(after.body.features.uploadMaxGb).toBe(before.body.features.uploadMaxGb);
  });

  it("streams a protected backup archive to an administrator", async () => {
    const backup = await admin.request("GET", "/api/admin/backup");
    expect(backup.status).toBe(200);
    expect(backup.body.subarray(0, 2).toString()).toBe("PK");
  });
});

describe("legacy public shares fail closed when ownership is unknown", () => {
  it("rejects legacy file shares without a trustworthy creator", async () => {
    const created = await createShare(A.client, { fileId: ownedFile });
    expect(created.status).toBe(200);
    const token = created.body.share.token;
    db.prepare("UPDATE shares SET created_by=NULL WHERE token=?").run(token);

    const publicMeta = await anon.request("GET", `/api/public/share/${token}`);
    expect(publicMeta.status).toBe(410);
  });

  it("rejects legacy folder shares without a trustworthy creator", async () => {
    const created = await createShare(A.client, { folderId: ownedFolder.id });
    expect(created.status).toBe(200);
    const token = created.body.share.token;
    db.prepare("UPDATE folder_shares SET created_by=NULL WHERE token=?").run(token);

    const publicMeta = await anon.request("GET", `/api/public/share/${token}`);
    expect(publicMeta.status).toBe(410);
  });

  it("rejects legacy bundles with no owner instead of inferring one", async () => {
    const second = await uploadOk(A.client, `legacy-bundle-${uniq}.txt`, `bundle ${uniq}`);
    const created = await createShare(A.client, { files: [ownedFile, second] });
    expect(created.status).toBe(200);
    const token = created.body.share.token;
    db.prepare("UPDATE share_bundles SET user_id=NULL WHERE token=?").run(token);

    const publicMeta = await anon.request("GET", `/api/public/share/${token}`);
    expect(publicMeta.status).toBe(410);
  });
});
