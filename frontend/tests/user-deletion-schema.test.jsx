import { describe, it, expect, beforeAll } from "vitest";
import path from "node:path";
import Database from "better-sqlite3";
import {
  makeClient,
  makeUser,
  uploadOk,
  uniq,
} from "./helpers/ownership.js";

/*
 * User-deletion coverage for every user-owned table in the real schema.
 *
 * Runs only against the isolated backend from scripts/test-isolated.sh. Direct
 * database access is limited to the temporary test database, never live data.
 */

let admin;

beforeAll(async () => {
  admin = makeClient();
  const login = await admin.request("POST", "/api/login", {
    username: "tester",
    password: "pw-tester-123",
  });
  expect(login.status).toBe(200);
});

function openDb() {
  return new Database(path.join(process.env.DUMPBOX_DATA_DIR, "dumpbox.db"));
}

function count(db, sql, ...params) {
  return db.prepare(sql).get(...params).c;
}

const deleteUser = (id) => admin.request("DELETE", `/api/admin/users/${id}`);

describe("user deletion: note ownership", () => {
  it("refuses to delete a user who owns a notebook", async () => {
    const user = await makeUser(admin, "del-nb");
    const notebook = await user.client.request("POST", "/api/notebooks", {
      name: `notebook-${uniq}`,
    });
    expect(notebook.status).toBe(201);

    const deleted = await deleteUser(user.id);
    expect(deleted.status).toBe(409);
    expect(deleted.body.code).toBe("USER_HAS_DATA");
    expect(deleted.body.owned.notebooks).toBeGreaterThan(0);

    expect((await user.client.request("GET", "/api/session")).body.authenticated).toBe(true);
  });

  it("refuses to delete a user who owns a tag", async () => {
    const user = await makeUser(admin, "del-tag");
    const tag = await user.client.request("POST", "/api/note-tags", {
      name: `tag-${uniq}`,
    });
    expect(tag.status).toBe(201);

    const deleted = await deleteUser(user.id);
    expect(deleted.status).toBe(409);
    expect(deleted.body.code).toBe("USER_HAS_DATA");
    expect(deleted.body.owned.noteTags).toBeGreaterThan(0);
  });

  it("refuses to delete a user who owns only a note template", async () => {
    const user = await makeUser(admin, "del-tpl");
    const note = await user.client.request("POST", "/api/notes", {
      title: `template source ${uniq}`,
      body: "source body",
    });
    expect(note.status).toBe(201);

    const template = await user.client.request("POST", "/api/note-templates", {
      noteId: note.body.note.id,
      name: `template-${uniq}`,
    });
    expect(template.status).toBe(201);

    // Remove the note so the template is the only owned row left.
    expect(
      (await user.client.request("DELETE", `/api/notes/${note.body.note.id}`)).status
    ).toBe(200);
    expect(
      (
        await user.client.request(
          "DELETE",
          `/api/notes/${note.body.note.id}?permanent=1`
        )
      ).status
    ).toBe(200);

    const deleted = await deleteUser(user.id);
    expect(deleted.status).toBe(409);
    expect(deleted.body.code).toBe("USER_HAS_DATA");
    expect(deleted.body.owned.notes).toBe(0);
    expect(deleted.body.owned.noteTemplates).toBeGreaterThan(0);
  });
});

describe("user deletion: metadata cleanup", () => {
  it("removes upload links and makes their public URL unusable", async () => {
    const user = await makeUser(admin, "del-upload");
    const created = await user.client.request("POST", "/api/upload-requests", {
      expiresInHours: 1,
    });
    expect(created.status).toBe(201);
    const token = created.body.request.token;

    const deleted = await deleteUser(user.id);
    expect(deleted.status).toBe(200);

    const db = openDb();
    try {
      expect(
        count(db, "SELECT COUNT(*) c FROM upload_requests WHERE user_id=?", user.id)
      ).toBe(0);
    } finally {
      db.close();
    }

    const publicLookup = await makeClient().request(
      "GET",
      `/api/public/upload-requests/${token}`
    );
    expect(publicLookup.status).toBe(404);
  });

  it("removes WebDAV device credentials", async () => {
    const user = await makeUser(admin, "del-dav");
    const credential = await user.client.request("POST", "/api/webdav/credentials", {
      label: `dav-${uniq}`,
    });
    expect(credential.status).toBe(201);

    const deleted = await deleteUser(user.id);
    expect(deleted.status).toBe(200);

    const db = openDb();
    try {
      expect(
        count(db, "SELECT COUNT(*) c FROM webdav_credentials WHERE user_id=?", user.id)
      ).toBe(0);
    } finally {
      db.close();
    }
  });

  it("deletes the account even when a session row contains malformed JSON", async () => {
    const user = await makeUser(admin, "del-bad-sess");
    const sid = `malformed-${uniq}`;

    const db = openDb();
    try {
      db.prepare("INSERT INTO sessions(sid,sess,expire) VALUES(?,?,?)").run(
        sid,
        "{this is not json",
        new Date(Date.now() + 60 * 60 * 1000).toISOString()
      );
    } finally {
      db.close();
    }

    const deleted = await deleteUser(user.id);
    expect(deleted.status).toBe(200);

    const verify = openDb();
    try {
      expect(count(verify, "SELECT COUNT(*) c FROM users WHERE id=?", user.id)).toBe(0);
      // A malformed row cannot be attributed to a user, so it is left in place
      // (express-session cannot parse it into an authenticated session).
      verify.prepare("DELETE FROM sessions WHERE sid=?").run(sid);
    } finally {
      verify.close();
    }
  });
});

describe("user deletion: safety rails", () => {
  it("refuses to delete the currently authenticated administrator", async () => {
    const me = await admin.request("GET", "/api/session");
    expect(me.body.user.role).toBe("ADMIN");

    const deleted = await deleteUser(me.body.user.id);
    expect(deleted.status).toBe(400);
    expect(deleted.body.error).toMatch(/cannot delete your own account/i);
  });

  it("does not clean up metadata when the ownership check blocks deletion", async () => {
    const user = await makeUser(admin, "del-keep");
    await uploadOk(user.client, `keep-${uniq}.txt`, `keep ${uniq}`);
    const credential = await user.client.request("POST", "/api/webdav/credentials", {
      label: `keep-dav-${uniq}`,
    });
    expect(credential.status).toBe(201);

    const deleted = await deleteUser(user.id);
    expect(deleted.status).toBe(409);

    const db = openDb();
    try {
      expect(
        count(db, "SELECT COUNT(*) c FROM webdav_credentials WHERE user_id=?", user.id)
      ).toBeGreaterThan(0);
    } finally {
      db.close();
    }
    expect((await user.client.request("GET", "/api/session")).body.authenticated).toBe(true);
  });

  it("rolls back every cleanup step when the user row cannot be deleted", async () => {
    const user = await makeUser(admin, "del-fk");
    const credential = await user.client.request("POST", "/api/webdav/credentials", {
      label: `fk-dav-${uniq}`,
    });
    expect(credential.status).toBe(201);

    const db = openDb();
    try {
      // Simulate a constraint that only the database can see. The endpoint must
      // fail atomically: no session, token, or upload-link cleanup may survive.
      db.exec(`
        CREATE TABLE IF NOT EXISTS _fk_probe(
          id INTEGER PRIMARY KEY,
          user_id INTEGER REFERENCES users(id)
        )
      `);
      db.prepare("INSERT INTO _fk_probe(user_id) VALUES(?)").run(user.id);

      const blocked = await deleteUser(user.id);
      expect(blocked.status).toBe(500);

      expect(count(db, "SELECT COUNT(*) c FROM users WHERE id=?", user.id)).toBe(1);
      expect(
        count(db, "SELECT COUNT(*) c FROM webdav_credentials WHERE user_id=?", user.id)
      ).toBeGreaterThan(0);
    } finally {
      db.exec("DROP TABLE IF EXISTS _fk_probe");
      db.close();
    }

    // With the simulated constraint gone, the account deletes normally.
    const deleted = await deleteUser(user.id);
    expect(deleted.status).toBe(200);
  });
});
