import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const api = async (method, path, json) => {
  const response = await fetch("/dumpbox/api" + path, {
    method,
    headers: json !== undefined
      ? { "Content-Type": "application/json" }
      : undefined,
    body: json !== undefined ? JSON.stringify(json) : undefined,
  });

  const contentType = response.headers.get("content-type") || "";
  const body = contentType.includes("application/json")
    ? await response.json().catch(() => null)
    : await response.text().catch(() => "");

  return { status: response.status, body, response };
};

const uploadText = async (name, content, folder = "") => {
  const boundary = "DumpBoxTestBoundary" + Date.now() +
    Math.random().toString(16).slice(2);

  const chunks = [];

  if (folder) {
    chunks.push(
      `--${boundary}\r\n` +
      'Content-Disposition: form-data; name="folder"\r\n\r\n' +
      `${folder}\r\n`
    );
  }

  chunks.push(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="files"; filename="${name}"\r\n` +
    "Content-Type: text/plain\r\n\r\n" +
    `${content}\r\n` +
    `--${boundary}--\r\n`
  );

  const response = await fetch("/dumpbox/api/upload", {
    method: "POST",
    headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
    body: Buffer.from(chunks.join("")),
  });

  const body = await response.json().catch(() => null);

  if (!response.ok || !body?.ids?.length) {
    throw new Error(
      `Upload failed (${response.status}): ${JSON.stringify(body)}`
    );
  }

  return { id: body.ids[0], body };
};

const uploadRoomText = async (code, name, content) => {
  const boundary = "DumpBoxRoomTestBoundary" + Date.now() +
    Math.random().toString(16).slice(2);
  const body =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="files"; filename="${name}"\r\n` +
    "Content-Type: text/plain\r\n\r\n" +
    `${content}\r\n` +
    `--${boundary}--\r\n`;
  const response = await fetch(`/dumpbox/api/rooms/${code}/upload`, {
    method: "POST",
    headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
    body: Buffer.from(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
};

const createFolder = async (name, parent = "") =>
  api("POST", "/folders", { name, parent });

const downloadText = async (id) => {
  const result = await api("GET", `/files/${id}/download`);
  return {
    status: result.status,
    text: typeof result.body === "string"
      ? result.body
      : JSON.stringify(result.body),
  };
};

let prefix;

beforeAll(async () => {
  prefix = "api-test-" + Date.now();
  const login = await api("POST", "/login", {
    username: "tester",
    password: "pw-tester-123",
  });
  expect(login.status).toBe(200);
});

describe("DumpBox file API — isolated integration tests", () => {
  it("creates folders and rejects duplicate or invalid folder names", async () => {
    const name = `${prefix}-folder`;
    const created = await createFolder(name);

    expect(created.status).toBe(200);
    expect(created.body.ok).toBe(true);
    expect(created.body.path).toBe(name);

    const duplicate = await createFolder(name);
    expect(duplicate.status).toBe(409);

    const invalid = await createFolder("../outside");
    expect(invalid.status).toBe(400);
  });

  it("keeps initial setup closed and applies admin account updates atomically", async () => {
    const closed = await api("POST", "/setup", { username: "another-admin", password: "pw-another-admin" });
    expect(closed.status).toBe(409);

    const created = await api("POST", "/admin/users", {
      username: `${prefix}-atomic`, password: "pw-atomic-user", role: "USER", quotaGb: 50,
    });
    expect(created.status).toBe(200);
    const id = created.body.user.id;
    const db = new Database(path.join(process.env.DUMPBOX_DATA_DIR, "dumpbox.db"));
    try {
      const before = db.prepare("SELECT role,quota_bytes FROM users WHERE id=?").get(id);
      const invalid = await api("PATCH", `/admin/users/${id}`, { role: "ADMIN", quotaGb: 0 });
      expect(invalid.status).toBe(400);
      expect(db.prepare("SELECT role,quota_bytes FROM users WHERE id=?").get(id)).toEqual(before);

      const demoteLastAdmin = await api("PATCH", "/admin/users/1", { role: "USER" });
      expect(demoteLastAdmin.status).toBe(400);
    } finally {
      db.close();
    }
  });

  it("uploads a file and downloads its original content", async () => {
    const content = `Upload download test ${prefix}`;
    const uploaded = await uploadText(`${prefix}.txt`, content);

    expect(Number.isInteger(Number(uploaded.id))).toBe(true);

    const downloaded = await downloadText(uploaded.id);
    expect(downloaded.status).toBe(200);
    expect(downloaded.text).toContain(content);
  });

  it("renames a file without changing its contents", async () => {
    const uploaded = await uploadText(
      `${prefix}-before.txt`,
      `Rename test ${prefix}`
    );

    const renamed = await api(
      "POST",
      `/files/${uploaded.id}/rename`,
      { name: `${prefix}-after.txt` }
    );

    expect(renamed.status).toBe(200);
    expect(renamed.body.ok).toBe(true);
    expect(renamed.body.name).toBe(`${prefix}-after.txt`);

    const downloaded = await downloadText(uploaded.id);
    expect(downloaded.status).toBe(200);
    expect(downloaded.text).toContain(`Rename test ${prefix}`);
  });

  it("moves a file into an existing folder and copies it", async () => {
    const folderName = `${prefix}-destination`;
    const folder = await createFolder(folderName);
    expect(folder.status).toBe(200);

    const uploaded = await uploadText(
      `${prefix}-move.txt`,
      `Move and copy test ${prefix}`
    );

    const moved = await api(
      "POST",
      `/files/${uploaded.id}/move`,
      { folder: folderName }
    );
    expect(moved.status).toBe(200);
    expect(moved.body.ok).toBe(true);

    const copied = await api(
      "POST",
      `/files/${uploaded.id}/copy`,
      { folder: folderName }
    );

    expect(copied.status).toBe(200);
    expect(copied.body.ok).toBe(true);
    expect(copied.body.id).toBeTruthy();
    expect(Number(copied.body.id)).not.toBe(Number(uploaded.id));

    const originalContent = await downloadText(uploaded.id);
    const copiedContent = await downloadText(copied.body.id);

    expect(originalContent.status).toBe(200);
    expect(copiedContent.status).toBe(200);
    expect(copiedContent.text).toContain(`Move and copy test ${prefix}`);
  });

  it("trashes a file, restores it, and permanently deletes it", async () => {
    const uploaded = await uploadText(
      `${prefix}-trash.txt`,
      `Trash restore test ${prefix}`
    );

    const trashed = await api("POST", `/files/${uploaded.id}/trash`, {});
    expect(trashed.status).toBe(200);
    expect(trashed.body.ok).toBe(true);

    const unavailable = await downloadText(uploaded.id);
    expect(unavailable.status).toBe(404);

    const restored = await api("POST", `/files/${uploaded.id}/restore`, {});
    expect(restored.status).toBe(200);
    expect(restored.body.ok).toBe(true);

    const downloaded = await downloadText(uploaded.id);
    expect(downloaded.status).toBe(200);
    expect(downloaded.text).toContain(`Trash restore test ${prefix}`);

    const trashedAgain = await api(
      "POST",
      `/files/${uploaded.id}/trash`,
      {}
    );
    expect(trashedAgain.status).toBe(200);

    const deleted = await api("DELETE", `/files/${uploaded.id}`);
    expect(deleted.status).toBe(200);

    const afterDelete = await api("POST", `/files/${uploaded.id}/restore`, {});
    expect(afterDelete.status).toBe(404);
  });

  it("rolls a failed restore back into Trash without losing file contents", async () => {
    const content = `Restore rollback test ${prefix}`;
    const uploaded = await uploadText(`${prefix}-restore-rollback.txt`, content);
    const trashed = await api("POST", `/files/${uploaded.id}/trash`, {});
    expect(trashed.status).toBe(200);

    const db = new Database(path.join(process.env.DUMPBOX_DATA_DIR, "dumpbox.db"));
    const trigger = `dumpbox_test_fail_restore_${Number(uploaded.id)}`;
    const row = db.prepare("SELECT stored_name,user_id,storage_root FROM files WHERE id=?")
      .get(Number(uploaded.id));
    const ownerPath = (area, stored) => path.join(
      process.env.DUMPBOX_STORAGE_DIR,
      area,
      row.storage_root === "subtree" && row.user_id ? `u${row.user_id}` : "",
      stored
    ).replace(/\/{2,}/g, "/");
    const activePath = ownerPath("active", row.stored_name);
    const trashPath = ownerPath("trash", row.stored_name);

    try {
      db.exec(`CREATE TRIGGER ${trigger} BEFORE UPDATE OF trashed_at ON files
        WHEN OLD.id = ${Number(uploaded.id)} AND NEW.trashed_at IS NOT OLD.trashed_at
        BEGIN SELECT RAISE(ABORT, 'simulated restore database failure'); END`);

      const restored = await api("POST", `/files/${uploaded.id}/restore`, {});
      expect(restored.status).toBe(500);
      expect(db.prepare("SELECT trashed_at FROM files WHERE id=?")
        .get(Number(uploaded.id)).trashed_at).not.toBeNull();
      expect(fs.existsSync(activePath)).toBe(false);
      expect(fs.readFileSync(trashPath, "utf8")).toBe(content);
    } finally {
      db.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
      db.close();
    }
  });

  it("rejects corrupt stored filenames across downloads, copies, ZIPs, and public shares", async () => {
    const uploaded = await uploadText(`${prefix}-unsafe-name.txt`, "private file");
    const db = new Database(path.join(process.env.DUMPBOX_DATA_DIR, "dumpbox.db"));
    const marker = path.join(process.env.DUMPBOX_STORAGE_DIR, "outside-marker.txt");
    const storedName = db.prepare("SELECT stored_name FROM files WHERE id=?")
      .get(Number(uploaded.id)).stored_name;
    fs.writeFileSync(marker, "must not be exposed");
    try {
      db.prepare("UPDATE files SET stored_name=? WHERE id=?")
        .run("../outside-marker.txt", Number(uploaded.id));

      expect((await downloadText(uploaded.id)).status).toBe(404);
      expect((await api("POST", `/files/${uploaded.id}/copy`, {})).status).toBe(400);
      expect((await api("POST", "/files/zip", { files: [uploaded.id] })).status).toBe(404);

      const shared = await api("POST", "/shares", { fileId: uploaded.id });
      expect(shared.status).toBe(200);
      const token = shared.body.share.token;
      expect((await api("GET", `/public/share/${token}/preview`)).status).toBe(404);
      expect((await api("GET", `/public/share/${token}/download`)).status).toBe(404);
      expect(fs.readFileSync(marker, "utf8")).toBe("must not be exposed");
    } finally {
      db.prepare("UPDATE files SET stored_name=? WHERE id=?")
        .run(storedName, Number(uploaded.id));
      db.close();
      fs.rmSync(marker, { force: true });
    }
  });

  it("keeps a Drop Room file when its database delete fails and rejects unsafe stored names", async () => {
    const created = await api("POST", "/rooms/create", { hours: 1 });
    expect(created.status).toBe(200);
    const code = created.body.code;
    const roomDetails = await api("GET", `/rooms/${code}`);
    expect(roomDetails.status).toBe(200);
    expect(roomDetails.body.owner).toBe(true);
    const content = `Room delete rollback ${prefix}`;
    const uploaded = await uploadRoomText(code, `${prefix}-room.txt`, content);
    expect(uploaded.status).toBe(200);
    const file = uploaded.body.files[0];

    const db = new Database(path.join(process.env.DUMPBOX_DATA_DIR, "dumpbox.db"));
    const trigger = `dumpbox_test_fail_room_delete_${Number(file.id)}`;
    const marker = path.join(process.env.DUMPBOX_STORAGE_DIR, "rooms", "outside-marker.txt");
    fs.writeFileSync(marker, "must not be exposed");
    try {
      db.exec(`CREATE TRIGGER ${trigger} BEFORE DELETE ON drop_room_files
        WHEN OLD.id = ${Number(file.id)}
        BEGIN SELECT RAISE(ABORT, 'simulated room database failure'); END`);

      const deleted = await api("DELETE", `/rooms/${code}/files/${file.id}`);
      expect(deleted.status).toBe(500);
      const download = await api("GET", `/rooms/${code}/files/${file.id}/download`);
      expect(download.status).toBe(200);
      expect(download.body).toContain(content);

      db.exec(`DROP TRIGGER ${trigger}`);
      db.prepare("UPDATE drop_room_files SET stored_name=? WHERE id=?")
        .run("../outside-marker.txt", Number(file.id));
      const traversal = await api("GET", `/rooms/${code}/files/${file.id}/download`);
      expect(traversal.status).toBe(404);
    } finally {
      db.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
      db.close();
    }
  });

  it("restores DUMP subtree files if deleting folder records fails", async () => {
    const folderName = `${prefix}-delete-rollback`;
    const folder = await createFolder(folderName, "@dump");
    expect(folder.status).toBe(200);
    const content = `Folder delete rollback ${prefix}`;
    const uploaded = await uploadText(`${prefix}-folder-rollback.txt`, content, folder.body.path);

    const db = new Database(path.join(process.env.DUMPBOX_DATA_DIR, "dumpbox.db"));
    const trigger = `dumpbox_test_fail_folder_delete_${Number(uploaded.id)}`;
    try {
      db.exec(`CREATE TRIGGER ${trigger} BEFORE DELETE ON files
        WHEN OLD.id = ${Number(uploaded.id)}
        BEGIN SELECT RAISE(ABORT, 'simulated folder database failure'); END`);

      const deleted = await api("DELETE", `/folders/${folder.body.id}`);
      expect(deleted.status).toBe(400);
      const row = db.prepare("SELECT stored_name FROM files WHERE id=?")
        .get(Number(uploaded.id));
      expect(row).toBeTruthy();
      const download = await downloadText(uploaded.id);
      expect(download.status).toBe(200);
      expect(download.text).toContain(content);
    } finally {
      db.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
      db.close();
    }
  });

  it("rejects moving a file to a nonexistent folder", async () => {
    const uploaded = await uploadText(
      `${prefix}-bad-move.txt`,
      `Invalid move test ${prefix}`
    );

    const result = await api(
      "POST",
      `/files/${uploaded.id}/move`,
      { folder: `${prefix}-folder-does-not-exist` }
    );

    expect(result.status).toBe(404);
  });

  it("creates nested folders and rejects a nonexistent parent", async () => {
    const parentName = `${prefix}-nested-parent`;
    const parent = await createFolder(parentName);
    expect(parent.status).toBe(200);

    const child = await createFolder(`${prefix}-nested-child`, parentName);
    expect(child.status).toBe(200);
    expect(child.body.path).toBe(`${parentName}/${prefix}-nested-child`);

    const invalidParent = await createFolder(
      `${prefix}-orphan`,
      `${prefix}-parent-that-does-not-exist`
    );
    expect(invalidParent.status).toBe(404);
  });

  it("prevents deleting a normal folder containing a child folder or active file", async () => {
    const parentName = `${prefix}-delete-guard`;
    const parent = await createFolder(parentName);
    expect(parent.status).toBe(200);

    const child = await createFolder(`${prefix}-delete-child`, parentName);
    expect(child.status).toBe(200);

    const withChild = await api("DELETE", `/folders/${parent.body.id}`);
    expect(withChild.status).toBe(400);
    expect(withChild.body.error).toBe("Folder is not empty");

    const deleteChild = await api("DELETE", `/folders/${child.body.id}`);
    expect(deleteChild.status).toBe(200);

    const uploaded = await uploadText(
      `${prefix}-folder-content.txt`,
      `Folder deletion guard ${prefix}`,
      parentName
    );

    expect(uploaded.id).toBeTruthy();

    const withFile = await api("DELETE", `/folders/${parent.body.id}`);
    expect(withFile.status).toBe(400);
    expect(withFile.body.error).toBe("Folder is not empty");
  });

  it("deletes an empty normal folder", async () => {
    const folder = await createFolder(`${prefix}-empty-folder`);
    expect(folder.status).toBe(200);

    const deleted = await api("DELETE", `/folders/${folder.body.id}`);
    expect(deleted.status).toBe(200);
    expect(deleted.body.ok).toBe(true);
  });

  it("enforces the account quota and removes a rejected upload", async () => {
    const db = new Database(path.join(process.env.DUMPBOX_DATA_DIR, "dumpbox.db"));
    const account = db.prepare("SELECT quota_bytes FROM users WHERE id=1").get();
    const countBefore = db.prepare("SELECT COUNT(*) count FROM files WHERE user_id=1").get().count;
    const active = path.join(process.env.DUMPBOX_STORAGE_DIR, "active");
    const filesBefore = fs.readdirSync(active).sort();
    try {
      db.prepare("UPDATE users SET quota_bytes=1 WHERE id=1").run();
      await expect(uploadText(`${prefix}-over-quota.txt`, "over quota content"))
        .rejects.toThrow(/Upload failed \(413\)/);
    } finally {
      db.prepare("UPDATE users SET quota_bytes=? WHERE id=1").run(account.quota_bytes);
      db.close();
    }
    const verify = new Database(path.join(process.env.DUMPBOX_DATA_DIR, "dumpbox.db"));
    try {
      expect(verify.prepare("SELECT COUNT(*) count FROM files WHERE user_id=1").get().count).toBe(countBefore);
    } finally {
      verify.close();
    }
    expect(fs.readdirSync(active).sort()).toEqual(filesBefore);
  });
});
