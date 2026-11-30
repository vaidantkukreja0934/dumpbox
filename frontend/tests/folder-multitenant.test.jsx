import { describe, it, expect, beforeAll } from "vitest";
import { uniq, setupUsers, uploadOk } from "./helpers/ownership.js";

let A, B;

beforeAll(async () => {
  ({ A, B } = await setupUsers());
});

describe("folder paths are scoped to each owner", () => {
  it("allows different users to create the same folder path without seeing each other's children", async () => {
    const sharedPath = `same-folder-${uniq}`;
    const aFolder = await A.client.request("POST", "/api/folders", { name: sharedPath });
    const bFolder = await B.client.request("POST", "/api/folders", { name: sharedPath });

    expect(aFolder.status).toBe(200);
    expect(bFolder.status).toBe(200);
    expect(aFolder.body.id).not.toBe(bFolder.body.id);

    const aChild = await A.client.request("POST", "/api/folders", { name: "only-a", parent: sharedPath });
    const bChild = await B.client.request("POST", "/api/folders", { name: "only-b", parent: sharedPath });
    expect(aChild.status).toBe(200);
    expect(bChild.status).toBe(200);

    const aListing = await A.client.request("GET", `/api/folders?path=${encodeURIComponent(sharedPath)}`);
    const bListing = await B.client.request("GET", `/api/folders?path=${encodeURIComponent(sharedPath)}`);
    expect(aListing.body.folders.map((f) => f.name)).toContain("only-a");
    expect(aListing.body.folders.map((f) => f.name)).not.toContain("only-b");
    expect(bListing.body.folders.map((f) => f.name)).toContain("only-b");
    expect(bListing.body.folders.map((f) => f.name)).not.toContain("only-a");
  });

  it("trashes and restores a folder, scoped to its owner", async () => {
    const path = `trashable-${uniq}`;
    const created = await A.client.request("POST", "/api/folders", { name: path });
    expect(created.status).toBe(200);
    const id = created.body.id;

    const denied = await B.client.request("POST", `/api/folders/${id}/trash`);
    expect(denied.status).toBe(404);

    const trashed = await A.client.request("POST", `/api/folders/${id}/trash`);
    expect(trashed.status).toBe(200);
    const trashId = trashed.body.id;
    const listed = await A.client.request("GET", "/api/trash/folders");
    expect(listed.status).toBe(200);
    expect(listed.body.data.some((f) => Number(f.id) === Number(trashId))).toBe(true);

    const restored = await A.client.request("POST", `/api/trash/folders/${trashId}/restore`);
    expect(restored.status).toBe(200);
    const after = await A.client.request("GET", "/api/trash/folders");
    expect(after.body.data.some((f) => Number(f.id) === Number(trashId))).toBe(false);
  });

  it("creates the same upload folder independently for different users", async () => {
    const folder = `same-upload-${uniq}`;
    const aFile = await uploadOk(A.client, `a-${uniq}.txt`, "A", folder);
    const bFile = await uploadOk(B.client, `b-${uniq}.txt`, "B", folder);
    const aFiles = await A.client.request("GET", "/api/files");
    const bFiles = await B.client.request("GET", "/api/files");
    expect(aFiles.body.some((f) => f.id === aFile && f.folder === folder)).toBe(true);
    expect(aFiles.body.some((f) => f.id === bFile)).toBe(false);
    expect(bFiles.body.some((f) => f.id === bFile && f.folder === folder)).toBe(true);
    expect(bFiles.body.some((f) => f.id === aFile)).toBe(false);
  });
});
