import { expect } from "vitest";

/*
 * Helpers for the multi-user ownership tests.
 *
 * Every client created here keeps its OWN cookie and talks to the backend through
 * globalThis.__realFetch (exposed by tests/setup.js), so it never touches the shared
 * cookie variable that the other suites rely on. Users are created through the real
 * admin API using the test-only admin account that scripts/test-isolated.sh creates.
 */
export const BASE = "http://127.0.0.1:3072";
export const uniq = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

export function rawFetch() {
  const f = globalThis.__realFetch;
  if (typeof f !== "function") throw new Error("tests/setup.js must expose globalThis.__realFetch");
  return f;
}

export function makeClient() {
  let cookie = "";
  return {
    async request(method, path, json, init = {}) {
      const headers = { ...(init.headers || {}) };
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase()) && !init.omitOrigin && !headers.Origin && !headers.origin) {
        headers.Origin = BASE;
      }
      if (json !== undefined) headers["Content-Type"] = "application/json";
      if (cookie) headers.cookie = cookie;
      const response = await rawFetch()(BASE + path, {
        method,
        headers,
        body: json !== undefined ? JSON.stringify(json) : init.body,
      });
      const set = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
      if (set.length) cookie = set.map((c) => c.split(";")[0]).join("; ");
      const type = response.headers.get("content-type") || "";
      const body = type.includes("application/json")
        ? await response.json().catch(() => null)
        : Buffer.from(await response.arrayBuffer());
      return { status: response.status, body };
    },
  };
}

export async function makeUser(admin, label) {
  // Usernames are limited to 32 characters by the API. Keep the label short
  // enough that the unique suffix always fits, even for descriptive labels.
  const safeLabel = String(label).replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 12);
  const username = `own-${safeLabel}-${uniq}`;
  const password = `pw-${label}-${uniq}`;
  const created = await admin.request("POST", "/api/admin/users", {
    username,
    password,
    role: "USER",
    quotaGb: 1,
  });
  expect(created.status).toBe(200);
  const client = makeClient();
  const login = await client.request("POST", "/api/login", { username, password });
  expect(login.status).toBe(200);
  return { client, id: login.body.user.id, username };
}

/** Logs in the test admin, creates users A and B, returns an anonymous client too. */
export async function setupUsers() {
  const admin = makeClient();
  const login = await admin.request("POST", "/api/login", {
    username: "tester",
    password: "pw-tester-123",
  });
  expect(login.status).toBe(200);

  const A = await makeUser(admin, "a");
  const B = await makeUser(admin, "b");
  const anon = makeClient(); // never logs in: models a public-link recipient

  // Prove the sessions really are three different identities.
  expect(A.id).not.toBe(B.id);
  const whoA = await A.client.request("GET", "/api/session");
  const whoB = await B.client.request("GET", "/api/session");
  expect(whoA.body.user.id).toBe(A.id);
  expect(whoB.body.user.id).toBe(B.id);
  expect((await anon.request("GET", "/api/session")).body.authenticated).toBeFalsy();
  return { admin, A, B, anon };
}

export async function upload(client, name, content, folder = "") {
  const boundary = "OwnershipBoundary" + uniq + Math.random().toString(16).slice(2);
  const parts = [];
  if (folder) {
    parts.push(
      `--${boundary}\r\nContent-Disposition: form-data; name="folder"\r\n\r\n${folder}\r\n`
    );
  }
  parts.push(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="files"; filename="${name}"\r\n` +
      "Content-Type: text/plain\r\n\r\n" +
      `${content}\r\n--${boundary}--\r\n`
  );
  return client.request("POST", "/api/upload", undefined, {
    headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
    body: Buffer.from(parts.join("")),
  });
}

/** Upload that must succeed; returns the new file id. */
export async function uploadOk(client, name, content, folder = "") {
  const res = await upload(client, name, content, folder);
  if (res.status !== 200 || !res.body?.ids?.length) {
    throw new Error(`upload failed (${res.status}): ${JSON.stringify(res.body)}`);
  }
  return res.body.ids[0];
}

export async function mkdir(client, name, parent = "") {
  const res = await client.request("POST", "/api/folders", { name, parent });
  expect(res.status).toBe(200);
  return res.body; // { ok, id, name, path, createdAt }
}

export const createShare = (client, body) => client.request("POST", "/api/shares", body);

export async function listTokens(client) {
  const res = await client.request("GET", "/api/shares");
  expect(res.status).toBe(200);
  return res.body.shares.map((s) => s.token);
}

export const zipHas = (zip, name) => zip.includes(Buffer.from(name));
export const basicAuth = (username, token) =>
  "Basic " + Buffer.from(`${username}:${token}`).toString("base64");
