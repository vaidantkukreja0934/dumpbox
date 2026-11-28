import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";

/*
 * Focused tests for backup extraction and restore.
 *
 * These never touch the live server or the isolated test backend's data. The
 * archive tests use throwaway temp directories; the restore test runs
 * pending-restore.js in a child process pointed at its own temp fixture.
 */

const require = createRequire(import.meta.url);
const archiver = require("archiver");
const {
  extractBackup,
  isAllowedEntry,
  LEGACY_SESSION_SECRET,
} = require("../../backend/core/backup-archive.js");

const MANIFEST = JSON.stringify({ product: "DumpBox", formatVersion: 1 });

function makeZip(entries) {
  return new Promise((resolve, reject) => {
    const archive = archiver("zip", { zlib: { level: 0 } });
    const chunks = [];
    archive.on("data", (chunk) => chunks.push(chunk));
    archive.on("end", () => resolve(Buffer.concat(chunks)));
    archive.on("error", reject);
    for (const [name, content] of entries) {
      archive.append(content, { name });
    }
    archive.finalize();
  });
}

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dumpbox-${label}-`));
}

/**
 * Simulates free space shrinking as earlier files are written. `statfsSync` is
 * called before each write, so walking the destination reflects exactly the
 * bytes already extracted.
 */
function mockFreeSpace(destination, initialFreeBytes) {
  return () => {
    let used = 0;
    const visit = (directory) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) visit(full);
        else if (entry.isFile()) used += fs.statSync(full).size;
      }
    };
    visit(destination);
    return { bavail: Math.max(0, initialFreeBytes - used), bsize: 1 };
  };
}

async function extractFixture(entries) {
  const root = tempDir("archive-test");
  const zipPath = path.join(root, "backup.zip");
  const destination = path.join(root, "stage");
  fs.mkdirSync(destination);
  fs.writeFileSync(zipPath, await makeZip(entries));
  try {
    const manifest = await extractBackup(zipPath, destination);
    return { manifest, destination };
  } finally {
    // Callers only need the manifest; remove the fixture either way.
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const requiredEntries = [
  ["manifest.json", MANIFEST],
  ["data/dumpbox.db", "fake-database"],
  ["data/server-settings.json", "{}"],
  ["storage/keep.txt", "kept"],
];

describe("backup entry allowlist", () => {
  it("accepts the legacy session-secret name for compatibility", () => {
    expect(isAllowedEntry(LEGACY_SESSION_SECRET)).toBe(true);
    expect(isAllowedEntry("data/dumpbox.db")).toBe(true);
    expect(isAllowedEntry("storage/sub/file.txt")).toBe(true);
  });

  it("rejects entries outside the DumpBox layout", () => {
    expect(isAllowedEntry("data/notes.txt")).toBe(false);
    expect(isAllowedEntry("backend/server.js")).toBe(false);
    expect(isAllowedEntry("storagex/file.txt")).toBe(false);
  });
});

describe("backup extraction", () => {
  it("accepts a legacy archive but never writes its session secret", async () => {
    const root = tempDir("archive-legacy");
    const zipPath = path.join(root, "backup.zip");
    const destination = path.join(root, "stage");
    fs.mkdirSync(destination);
    fs.writeFileSync(
      zipPath,
      await makeZip([
        ...requiredEntries,
        [LEGACY_SESSION_SECRET, "compromised-old-secret"],
      ])
    );

    try {
      const manifest = await extractBackup(zipPath, destination);
      expect(manifest.product).toBe("DumpBox");
      expect(manifest.formatVersion).toBe(1);

      // The rest of the archive is still usable.
      expect(fs.existsSync(path.join(destination, "data", "dumpbox.db"))).toBe(true);
      expect(fs.existsSync(path.join(destination, "storage", "keep.txt"))).toBe(true);

      // The old signing key must not be staged at all.
      expect(fs.existsSync(path.join(destination, LEGACY_SESSION_SECRET))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("still extracts ordinary archives without a secret", async () => {
    const { manifest } = await extractFixture(requiredEntries);
    expect(manifest.product).toBe("DumpBox");
  });

  it("rejects an archive whose cumulative expansion exceeds available space", async () => {
    const reserve = 256 * 1024 * 1024;
    const originalStatfs = fs.statfsSync;
    const root = tempDir("archive-space-exceed");
    const zipPath = path.join(root, "backup.zip");
    const destination = path.join(root, "stage");
    fs.mkdirSync(destination);

    fs.writeFileSync(
      zipPath,
      await makeZip([
        ["storage/one.txt", "a".repeat(3000)],
        ["storage/two.txt", "b".repeat(3000)],
        ...requiredEntries,
      ])
    );

    // 5,000 bytes beyond the reserve: the first 3,000-byte file fits, the
    // second cannot. The mock shrinks free space after the first write.
    fs.statfsSync = mockFreeSpace(destination, reserve + 5000);
    try {
      await expect(extractBackup(zipPath, destination)).rejects.toThrow(
        /Not enough free disk space/
      );
    } finally {
      fs.statfsSync = originalStatfs;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts an archive that fits after earlier files are extracted", async () => {
    const reserve = 256 * 1024 * 1024;
    const originalStatfs = fs.statfsSync;
    const root = tempDir("archive-space-fit");
    const zipPath = path.join(root, "backup.zip");
    const destination = path.join(root, "stage");
    fs.mkdirSync(destination);

    fs.writeFileSync(
      zipPath,
      await makeZip([
        ["storage/one.txt", "a".repeat(2000)],
        ["storage/two.txt", "b".repeat(2000)],
        ...requiredEntries,
      ])
    );

    // 5,000 bytes beyond the reserve is enough for both 2,000-byte files and
    // the small required entries. After the first write, the old check would
    // compare 3,000 free bytes with 4,000 cumulative bytes and reject the
    // second file; subtracting already-extracted bytes lets it pass.
    fs.statfsSync = mockFreeSpace(destination, reserve + 5000);
    try {
      const manifest = await extractBackup(zipPath, destination);
      expect(manifest.product).toBe("DumpBox");
      expect(fs.statSync(path.join(destination, "storage", "one.txt")).size).toBe(2000);
      expect(fs.statSync(path.join(destination, "storage", "two.txt")).size).toBe(2000);
    } finally {
      fs.statfsSync = originalStatfs;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not count a skipped legacy secret as required extraction space", async () => {
    const reserve = 256 * 1024 * 1024;
    const originalStatfs = fs.statfsSync;
    const root = tempDir("archive-space-skip");
    const zipPath = path.join(root, "backup.zip");
    const destination = path.join(root, "stage");
    fs.mkdirSync(destination);

    fs.writeFileSync(
      zipPath,
      await makeZip([
        [LEGACY_SESSION_SECRET, "x".repeat(3000)],
        ["storage/one.txt", "a".repeat(3000)],
        ...requiredEntries,
      ])
    );

    // Only 4,000 bytes beyond the reserve. The 3,000-byte secret is skipped,
    // so the 3,000-byte file still fits. Counting skipped bytes would falsely
    // reject this archive.
    fs.statfsSync = mockFreeSpace(destination, reserve + 4000);
    try {
      const manifest = await extractBackup(zipPath, destination);
      expect(manifest.product).toBe("DumpBox");
      expect(fs.existsSync(path.join(destination, LEGACY_SESSION_SECRET))).toBe(false);
      expect(fs.statSync(path.join(destination, "storage", "one.txt")).size).toBe(3000);
    } finally {
      fs.statfsSync = originalStatfs;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects an archive with files outside the allowlist", async () => {
    await expect(
      extractFixture([...requiredEntries, ["data/notes.txt", "nope"]])
    ).rejects.toThrow(/do not belong to DumpBox/);
  });

  it("rejects duplicate entries", async () => {
    await expect(
      extractFixture([...requiredEntries, ["manifest.json", MANIFEST]])
    ).rejects.toThrow(/duplicate/i);
  });

  it("rejects a traversal entry", async () => {
    // archiver keeps data/../escape.txt; yauzl rejects the invalid relative
    // path before it can be written.
    await expect(
      extractFixture([...requiredEntries, ["data/../escape.txt", "nope"]])
    ).rejects.toThrow(/invalid relative path|unsafe file path/i);
  });
});

describe("pending restore", () => {
  it("preserves the active signing secret even if the staged archive has one", () => {
    const root = tempDir("restore-fixture");
    const data = path.join(root, "data");
    const storage = path.join(root, "storage");
    const id = "a".repeat(20);
    const stageRoot = path.join(root, `.dumpbox-restore-${id}-stage`);
    const stagedDb = path.join(data, `.restore-${id}.db`);
    const rollbackStorage = path.join(root, `storage.before-restore-${id}`);
    const rollbackDb = path.join(data, `dumpbox.db.before-restore-${id}`);

    try {
      fs.mkdirSync(data, { recursive: true });
      fs.mkdirSync(storage, { recursive: true });
      fs.mkdirSync(path.join(stageRoot, "storage"), { recursive: true });
      fs.mkdirSync(path.join(stageRoot, "data"), { recursive: true });

      const activeSecret = "current-signing-secret-must-survive";
      fs.writeFileSync(path.join(data, ".session-secret"), activeSecret + "\n");
      fs.writeFileSync(path.join(data, "dumpbox.db"), "old-database");
      fs.writeFileSync(path.join(storage, "old.txt"), "old");
      fs.writeFileSync(stagedDb, "new-database");
      fs.writeFileSync(path.join(stageRoot, "storage", "new.txt"), "new");
      fs.writeFileSync(
        path.join(stageRoot, "data", "server-settings.json"),
        JSON.stringify({ webdavEnabled: true })
      );
      fs.writeFileSync(
        path.join(stageRoot, "data", ".session-secret"),
        "compromised-old-secret\n"
      );

      const marker = {
        id,
        stageRoot,
        stagedDb,
        rollbackStorage,
        rollbackDb,
        originalSettings: { webdavEnabled: true },
      };
      fs.writeFileSync(
        path.join(data, "pending-restore.json"),
        JSON.stringify(marker)
      );

      const modulePath = require.resolve(
        "../../backend/core/pending-restore.js"
      );
      const script = `
        const { applyPendingRestore } = require(${JSON.stringify(modulePath)});
        applyPendingRestore();
      `;
      execFileSync(process.execPath, ["-e", script], {
        cwd: path.resolve(path.dirname(modulePath), "../.."),
        env: {
          ...process.env,
          DUMPBOX_DATA_DIR: data,
          DUMPBOX_STORAGE_DIR: storage,
        },
        stdio: "pipe",
      });

      // The restored database and storage were applied...
      expect(fs.readFileSync(path.join(data, "dumpbox.db"), "utf8")).toBe("new-database");
      expect(fs.existsSync(path.join(storage, "new.txt"))).toBe(true);
      expect(fs.existsSync(path.join(storage, "old.txt"))).toBe(false);

      // ...but the active signing secret was not replaced or removed.
      expect(fs.readFileSync(path.join(data, ".session-secret"), "utf8").trim()).toBe(
        activeSecret
      );

      // The staged copy (and the marker) are gone.
      expect(fs.existsSync(stageRoot)).toBe(false);
      expect(fs.existsSync(path.join(data, "pending-restore.json"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
