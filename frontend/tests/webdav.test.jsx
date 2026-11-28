import { describe, it, expect, beforeAll } from "vitest";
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
  const type = response.headers.get("content-type") || "";
  const body = type.includes("application/json")
    ? await response.json().catch(() => null)
    : await response.text().catch(() => "");
  return { response, status: response.status, body };
};

let prefix;

beforeAll(async () => {
  prefix = "dav-test-" + Date.now();
  const login = await api("POST", "/login", {
    username: "tester",
    password: "pw-tester-123",
  });
  expect(login.status).toBe(200);
});

describe("DumpBox WebDAV — isolated integration tests", () => {
  it("rejects unauthenticated WebDAV requests", async () => {
    const response = await fetch("/dumpbox/webdav/", {
      method: "PROPFIND",
      headers: { Depth: "0" },
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("Basic");
  });

  it("creates a device token and supports folders, uploads, listing and byte ranges", async () => {
    const created = await api("POST", "/webdav/credentials", {
      label: prefix,
    });
    expect(created.status).toBe(201);
    expect(created.body.token).toBeTruthy();
    expect(created.body.username).toBe("tester");

    const token = created.body.token;
    const auth = "Basic " + Buffer.from("tester:" + token).toString("base64");
    const dav = (method, path, extra = {}, body) => fetch(
      "/dumpbox/webdav/" + path,
      {
        method,
        headers: { Authorization: auth, ...extra },
        body,
      }
    );

    const folder = await dav("MKCOL", encodeURIComponent(prefix));
    expect(folder.status).toBe(201);

    const content = "abcdefg";
    const upload = await dav(
      "PUT",
      encodeURIComponent(prefix) + "/sample.txt",
      { "Content-Type": "text/plain" },
      content
    );
    expect(upload.status).toBe(201);

    const db = new Database(path.join(process.env.DUMPBOX_DATA_DIR, "dumpbox.db"));
    const account = db.prepare("SELECT quota_bytes FROM users WHERE username='tester'").get();
    try {
      db.prepare("UPDATE users SET quota_bytes=1 WHERE username='tester'").run();
      const rejectedNew = await dav(
        "PUT", encodeURIComponent(prefix) + "/over-quota.txt",
        { "Content-Type": "text/plain" }, "too large"
      );
      expect(rejectedNew.status).toBe(413);

      const rejectedReplace = await dav(
        "PUT", encodeURIComponent(prefix) + "/sample.txt",
        { "Content-Type": "text/plain" }, "replacement is larger"
      );
      expect(rejectedReplace.status).toBe(413);
      const preserved = await dav("GET", encodeURIComponent(prefix) + "/sample.txt");
      expect(preserved.status).toBe(200);
      expect(await preserved.text()).toBe(content);
    } finally {
      db.prepare("UPDATE users SET quota_bytes=? WHERE username='tester'")
        .run(account.quota_bytes);
      db.close();
    }

    const listing = await dav(
      "PROPFIND",
      encodeURIComponent(prefix) + "/",
      { Depth: "1" }
    );
    expect(listing.status).toBe(207);
    expect(await listing.text()).toContain("sample.txt");

    const ranged = await dav(
      "GET",
      encodeURIComponent(prefix) + "/sample.txt",
      { Range: "bytes=2-5" }
    );
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-range")).toBe("bytes 2-5/7");
    expect(await ranged.text()).toBe("cdef");

    const invalidRange = await dav(
      "GET",
      encodeURIComponent(prefix) + "/sample.txt",
      { Range: "bytes=99-100" }
    );
    expect(invalidRange.status).toBe(416);

    const credentials = await api("GET", "/webdav/credentials");
    expect(credentials.status).toBe(200);
    expect(credentials.body.credentials.some(item => item.label === prefix)).toBe(true);

    const credential = credentials.body.credentials.find(item => item.label === prefix);
    const revoked = await api("DELETE", "/webdav/credentials/" + credential.id);
    expect(revoked.status).toBe(200);

    const afterRevoke = await dav("PROPFIND", encodeURIComponent(prefix) + "/", { Depth: "0" });
    expect(afterRevoke.status).toBe(401);
  });
});
