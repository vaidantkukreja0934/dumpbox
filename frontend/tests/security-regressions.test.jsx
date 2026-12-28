import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import yauzl from "yauzl";
import {
  BASE,
  makeClient,
  makeUser,
  uploadOk,
  createShare,
  uniq,
} from "./helpers/ownership.js";

/*
 * Security regression tests for hardening applied in the pre-Codex phase.
 *
 * These use the isolated backend from scripts/test-isolated.sh (temporary
 * DUMPBOX_DATA_DIR / DUMPBOX_STORAGE_DIR), never the live database or storage.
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

/** Lists entry names from an in-memory ZIP buffer. */
function zipEntries(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (error, zip) => {
      if (error) return reject(error);
      const names = [];
      zip.on("entry", (entry) => {
        names.push(entry.fileName);
        zip.readEntry();
      });
      zip.on("end", () => resolve(names));
      zip.on("error", reject);
      zip.readEntry();
    });
  });
}

describe("baseline security headers", () => {
  it("sets nosniff and a restrictive referrer policy", async () => {
    const response = await globalThis.__realFetch(`${BASE}/api/session`);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("x-request-id")).toBeTruthy();
  });
});

describe("versioned API discovery", () => {
  it("reports implemented capabilities and leaves unavailable features explicit", async () => {
    const metaResponse = await globalThis.__realFetch(`${BASE}/api/v1/meta`);
    expect(metaResponse.status).toBe(200);
    const meta = await metaResponse.json();
    expect(meta.apiVersion).toBe("1.0.0");
    expect(meta.capabilities.deviceTokens).toBe(true);
    expect(meta.capabilities.fileMetadata).toBe(true);
    expect(meta.capabilities.fileSearch).toBe(true);
    expect(meta.capabilities.resumableUploads).toBe(true);
    expect(meta.capabilities.sync).toBe(false);
    expect(meta.limits.maxUploadBytes).toBeGreaterThan(0);

    const sessionResponse = await globalThis.__realFetch(`${BASE}/api/v1/session`);
    expect(await sessionResponse.json()).toMatchObject({ authenticated: false, user: null });
  });

  it("routes supported v1 resources through their existing authorization-checked handlers", async () => {
    const profile = await admin.request("GET", "/api/v1/users/me");
    expect(profile.status).toBe(200);
    expect(profile.body.data).toMatchObject({ id: 1, role: "ADMIN" });

    const folderName = `v1-${uniq}`;
    const created = await admin.request("POST", "/api/v1/folders", { name: folderName });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ name: folderName, path: folderName });

    // Folder listings are paginated (default limit 50), so walk every page until
    // the newly created folder appears or the pages run out.
    let cursor = null;
    let found = false;
    for (let i = 0; i < 10; i++) {
      const page = await admin.request(
        "GET",
        `/api/v1/folders?path=FILES&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`
      );
      expect(page.status).toBe(200);
      if (page.body.data.folders.some((folder) => folder.name === folderName)) {
        found = true;
        break;
      }
      cursor = page.body.data.page?.nextCursor ?? null;
      if (!cursor) break;
    }
    expect(found).toBe(true);

    const unauthenticated = await globalThis.__realFetch(`${BASE}/api/v1/files`);
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("x-dumpbox-api-version")).toBe("1");

    const unsupported = await globalThis.__realFetch(`${BASE}/api/v1/not-a-resource`);
    expect(unsupported.status).toBe(404);
    expect(unsupported.headers.get("x-dumpbox-api-version")).toBe("1");
    expect(await unsupported.json()).toMatchObject({ error: { code: "UNSUPPORTED_RESOURCE" } });
  });

  it("provides paginated file metadata and routes v1 uploads through quota-enforced storage", async () => {
    const boundary = `DumpBoxV1-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const multipart = Buffer.from(
      `--${boundary}\r\n` +
      'Content-Disposition: form-data; name="files"; filename="versioned-api.txt"\r\n' +
      "Content-Type: text/plain\r\n\r\n" +
      "versioned-api-content\r\n" +
      `--${boundary}\r\n` +
      'Content-Disposition: form-data; name="files"; filename="versioned-api-second.txt"\r\n' +
      "Content-Type: text/plain\r\n\r\n" +
      "versioned-api-second-content\r\n" +
      `--${boundary}--\r\n`
    );
    const upload = await admin.request("POST", "/api/v1/files", undefined, {
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
      body: multipart,
    });
    expect(upload.status).toBe(201);
    expect(upload.body.data.files).toHaveLength(2);

    const id = upload.body.data.files[0].id;
    const detail = await admin.request("GET", `/api/v1/files/${id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data).toMatchObject({ id, name: "versioned-api.txt", folderPath: "" });
    const content = await admin.request("GET", `/api/v1/files/${id}/content`);
    expect(content.status).toBe(200);
    expect(content.body.toString()).toBe("versioned-api-content");

    const { client: otherUser } = await makeUser(admin, "v1-file-owner");
    const hiddenDetail = await otherUser.request("GET", `/api/v1/files/${id}`);
    expect(hiddenDetail.status).toBe(404);
    const isolatedList = await otherUser.request("GET", "/api/v1/files");
    expect(isolatedList.status).toBe(200);
    expect(isolatedList.body.data).toEqual([]);

    const search = await admin.request("GET", "/api/v1/search?q=versioned-api&limit=1");
    expect(search.status).toBe(200);
    expect(search.body.data).toHaveLength(1);
    expect(search.body.page.hasMore).toBe(true);
    expect(search.body.page.nextCursor).toEqual(expect.any(String));
    expect(search.body.data[0].kind).toBe("file");
    const nextSearchPage = await admin.request("GET", `/api/v1/search?q=versioned-api&limit=1&cursor=${encodeURIComponent(search.body.page.nextCursor)}`);
    expect(nextSearchPage.status).toBe(200);
    expect(nextSearchPage.body.data).toHaveLength(1);
    expect(nextSearchPage.body.data[0].id).not.toBe(search.body.data[0].id);
    const isolatedSearch = await otherUser.request("GET", "/api/v1/search?q=versioned-api");
    expect(isolatedSearch.status).toBe(200);
    expect(isolatedSearch.body.data).toHaveLength(0);
    expect(isolatedSearch.body.page.hasMore).toBe(false);

    const escapedWildcard = await admin.request("GET", "/api/v1/search?q=%25");
    expect(escapedWildcard.status).toBe(200);
    expect(escapedWildcard.body.data).toHaveLength(0);
    expect(escapedWildcard.body.page.hasMore).toBe(false);

    const page = await admin.request("GET", "/api/v1/files?limit=1");
    expect(page.status).toBe(200);
    expect(page.body.data).toHaveLength(1);
    expect(page.body.page.hasMore).toBe(true);
    expect(page.body.page.nextCursor).toEqual(expect.any(String));
    const nextPage = await admin.request("GET", `/api/v1/files?limit=1&cursor=${encodeURIComponent(page.body.page.nextCursor)}`);
    expect(nextPage.status).toBe(200);
    expect(nextPage.body.data).toHaveLength(1);
    expect(nextPage.body.data[0].id).not.toBe(page.body.data[0].id);

    const invalidLimit = await admin.request("GET", "/api/v1/files?limit=1oops");
    expect(invalidLimit.status).toBe(400);
    expect(invalidLimit.body.error.code).toBe("INVALID_LIMIT");
    const invalidCursor = await admin.request("GET", "/api/v1/files?cursor=not-a-cursor");
    expect(invalidCursor.status).toBe(400);
    expect(invalidCursor.body.error.code).toBe("INVALID_CURSOR");
    const invalidId = await admin.request("GET", `/api/v1/files/${id}.0`);
    expect(invalidId.status).toBe(400);
    expect(invalidId.body.error.code).toBe("INVALID_FILE_ID");
    for (const [route, body] of [["rename", { name: "unexpected.txt" }], ["move", { folder: "" }]]) {
      const malformedMutation = await admin.request("POST", `/api/v1/files/${id}.0/${route}`, body);
      expect(malformedMutation.status).toBe(400);
      expect(malformedMutation.body.error.code).toBe("INVALID_FILE_ID");
    }
  });

  it("enforces documented search query and page bounds", async () => {
    const longQuery = await admin.request("GET", `/api/v1/search?q=${"x".repeat(201)}`);
    expect(longQuery.status).toBe(400);
    expect(longQuery.body.error.code).toBe("INVALID_QUERY");

    const largePage = await admin.request("GET", "/api/v1/search?q=bounded&limit=201");
    expect(largePage.status).toBe(400);
    expect(largePage.body.error.code).toBe("INVALID_LIMIT");
  });
});

describe("session lifecycle and durable job administration", () => {
  it("lists hashed session identifiers and revokes another browser session", async () => {
    const second = makeClient();
    const login = await second.request("POST", "/api/login", {
      username: "tester", password: "pw-tester-123",
    });
    expect(login.status).toBe(200);

    // Other test files share the disposable account and may create sessions
    // concurrently, so identify the session owned by this client explicitly.
    const secondSessions = await second.request("GET", "/api/v1/sessions");
    expect(secondSessions.status).toBe(200);
    const secondSession = secondSessions.body.data.find(session => session.current);
    expect(secondSession?.id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const revoked = await admin.request("DELETE", `/api/v1/sessions/${secondSession.id}`);
    expect(revoked.status).toBe(200);
    expect(revoked.body.data.revoked).toBe(true);
    expect((await second.request("GET", "/api/session")).body.authenticated).toBe(false);
  });

  it("exposes job status only through the administrator API", async () => {
    const { client: ordinaryUser } = await makeUser(admin, "jobs-admin-boundary");
    const denied = await ordinaryUser.request("GET", "/api/v1/admin/jobs");
    expect(denied.status).toBe(403);

    const result = await admin.request("GET", "/api/v1/admin/jobs", undefined);
    expect(result.status).toBe(200);
    expect(Array.isArray(result.body.data)).toBe(true);
    if (result.body.data.length) {
      expect(result.body.data[0]).toHaveProperty("status");
      expect(result.body.data[0]).not.toHaveProperty("payload_json");
    }
    const legacy = await admin.request("GET", "/api/admin/jobs", undefined);
    expect(legacy.status).toBe(200);
    expect(Array.isArray(legacy.body.jobs)).toBe(true);
  });
});

describe("request origin and persistent audit controls", () => {
  it("rejects a cross-origin mutation and accepts same-origin requests", async () => {
    const missing = await admin.request("POST", "/api/folders", { name: `no-origin-${uniq}` }, { omitOrigin: true });
    expect(missing.status).toBe(403);

    const rejected = await admin.request("POST", "/api/folders", { name: `csrf-${uniq}` }, {
      headers: { Origin: "https://attacker.invalid" },
    });
    expect(rejected.status).toBe(403);

    const accepted = await admin.request("POST", "/api/folders", { name: `same-${uniq}` }, {
      headers: { Origin: BASE },
    });
    expect(accepted.status).toBe(200);
  });

  it("issues revocable device credentials, authenticates without a browser session, and blocks device admin access", async () => {
    const issued = await admin.request("POST", "/api/v1/devices", { name: `test-device-${uniq}`, scopes: ["files:read", "profile:read"] });
    expect(issued.status).toBe(201);
    expect(issued.body.token).toMatch(/^dbx_dev_[A-Za-z0-9_-]{43}$/);
    const bearer = `Bearer ${issued.body.token}`;
    const session = await globalThis.__realFetch(`${BASE}/api/v1/session`, {
      headers: { Authorization: bearer },
    });
    expect((await session.json()).user.role).toBe("USER");
    expect(session.headers.getSetCookie?.() || []).toHaveLength(0);

    const files = await globalThis.__realFetch(`${BASE}/api/files`, {
      headers: { Authorization: bearer },
    });
    expect(files.status).toBe(200);
    const adminOnly = await globalThis.__realFetch(`${BASE}/api/admin/audit`, {
      headers: { Authorization: bearer },
    });
    expect(adminOnly.status).toBe(403);
    const jobsAdminOnly = await globalThis.__realFetch(`${BASE}/api/admin/jobs`, {
      headers: { Authorization: bearer },
    });
    expect(jobsAdminOnly.status).toBe(403);

    const listed = await admin.request("GET", "/api/devices");
    expect(listed.status).toBe(200);
    expect(listed.body.devices.some((device) => device.id === issued.body.data.id)).toBe(true);
    expect(JSON.stringify(listed.body)).not.toContain(issued.body.token);

    const revoked = await admin.request("DELETE", `/api/v1/devices/${issued.body.data.id}`);
    expect(revoked.status).toBe(200);
    const rejected = await globalThis.__realFetch(`${BASE}/api/files`, {
      headers: { Authorization: bearer },
    });
    expect(rejected.status).toBe(401);
  });

  it("records failed login attempts without storing the password and restricts audit reads to administrators", async () => {
    const anonymous = makeClient();
    const failed = await anonymous.request("POST", "/api/login", {
      username: `missing-${uniq}`,
      password: `never-store-${uniq}`,
    });
    expect(failed.status).toBe(401);

    const denied = await anonymous.request("GET", "/api/admin/audit");
    expect(denied.status).toBe(401);

    const records = await admin.request("GET", "/api/admin/audit?limit=100");
    expect(records.status).toBe(200);
    expect(records.body.items.some((item) => item.action === "auth.login"
      && item.result === "failure" && item.targetId === `missing-${uniq}`)).toBe(true);
    expect(JSON.stringify(records.body)).not.toContain(`never-store-${uniq}`);
  });
});

describe("server backup archive", () => {
  const secretPath = path.join(process.env.DUMPBOX_DATA_DIR, ".session-secret");
  let createdSecret = false;

  afterAll(() => {
    // Leave the isolated temp dir exactly as we found it.
    if (createdSecret) {
      try {
        fs.unlinkSync(secretPath);
      } catch {}
    }
  });

  it("never exports the session signing secret", async () => {
    if (!fs.existsSync(secretPath)) {
      fs.writeFileSync(secretPath, "synthetic-test-secret-not-a-real-key\n", {
        mode: 0o600,
      });
      createdSecret = true;
    }

    const backup = await admin.request("GET", "/api/admin/backup");
    expect(backup.status).toBe(200);
    expect(Buffer.isBuffer(backup.body)).toBe(true);

    const names = await zipEntries(backup.body);

    // The archive must still be a usable DumpBox backup.
    expect(names).toContain("manifest.json");
    expect(names).toContain("data/dumpbox.db");
    expect(names).toContain("data/server-settings.json");

    // ...but must never carry a copy of the session signing key.
    expect(names.some((name) => name.includes(".session-secret"))).toBe(false);

    // The live secret file must not be deleted or altered by exporting a backup.
    expect(fs.existsSync(secretPath)).toBe(true);
  });
});

describe("password-protected previews", () => {
  it("rejects a query-string password and accepts a body password", async () => {
    const user = await makeUser(admin, "preview");
    const fileId = await uploadOk(
      user.client,
      `preview-${uniq}.txt`,
      `preview body ${uniq}`
    );
    const share = await createShare(user.client, {
      fileId,
      password: "preview-secret",
    });
    expect(share.status).toBe(200);
    const token = share.body.share.token;
    const anon = makeClient();

    expect(
      (
        await anon.request(
          "GET",
          `/api/public/share/${token}/preview?password=preview-secret`
        )
      ).status
    ).toBe(401);

    expect(
      (await anon.request("GET", `/api/public/share/${token}/preview`)).status
    ).toBe(401);

    const viaPost = await anon.request(
      "POST",
      `/api/public/share/${token}/preview`,
      { password: "preview-secret" }
    );
    expect(viaPost.status).toBe(200);
    expect(viaPost.body.toString()).toContain(`preview body ${uniq}`);
  });
});

describe("zip archive entry names are unique", () => {
  it("renames same-named files so none overwrite another", async () => {
    const aId = await uploadOk(admin, "report.pdf", `content A ${uniq}`);
    const bId = await uploadOk(admin, "report.pdf", `content B ${uniq}`);

    const zip = await admin.request("POST", "/api/files/zip", { files: [aId, bId] });
    expect(zip.status).toBe(200, JSON.stringify(zip.body));
    expect(Buffer.isBuffer(zip.body)).toBe(true);

    const names = await zipEntries(zip.body);
    // Both original names must appear, but as distinct entries.
    expect(names.length).toBe(2);
    expect(names).toContain("report.pdf");
    expect(names.some(n => n === "report (1).pdf" || n === "report (1).PDF")).toBe(true);
    expect(new Set(names.map(n => n.toLowerCase())).size).toBe(2, "entry names differ case-insensitively");
  });

  it("preserves subfolder structure and dedups across folders", async () => {
    const aId = await uploadOk(admin, "notes.txt", `A ${uniq}`, "folder-a");
    const bId = await uploadOk(admin, "notes.txt", `B ${uniq}`, "folder-b");

    const zip = await admin.request("POST", "/api/files/zip", { files: [aId, bId] });
    expect(zip.status).toBe(200);

    const names = await zipEntries(zip.body);
    expect(names.length).toBe(2);
    expect(names).toContain("folder-a/notes.txt");
    expect(names).toContain("folder-b/notes.txt");
  });
});
