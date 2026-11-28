import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import UniversalDrop from "../src/UniversalDrop.jsx";

const GB = 1024 ** 3;
const LINK = "https://receiver.example/u/" + "a".repeat(43);
const session = {
  id: 1, label: "Test link", status: "active", token: "a".repeat(43), link: LINK,
  createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600e3).toISOString(),
  allowMultiple: true, maxFileBytes: 2 * GB, maxTotalBytes: 10 * GB,
  receivedBytes: 10, receivedCount: 0, pendingCount: 1, pendingBytes: 10
};
const detail = {
  session,
  files: [{ id: 7, name: "note.txt", size: 10, mime: "text/plain", senderName: "Alex", status: "pending", fileId: null, createdAt: new Date().toISOString(), decidedAt: null }]
};
const reply = (data, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(data) });
let enabled = true;
let missing = false;
let revoked = false;
let calls = [];
const writeText = vi.fn().mockResolvedValue();

beforeEach(() => {
  enabled = true;
  missing = false;
  revoked = false;
  calls = [];
  writeText.mockClear();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  globalThis.fetch = vi.fn(async (url, options = {}) => {
    const u = String(url);
    const method = options.method || "GET";
    calls.push(method + " " + u);
    if (u.endsWith("/api/universal-drop") && method === "GET") {
      if (missing) return reply({ error: "API resource not found" }, 404);
      return reply({
        enabled, publicBaseUrl: "https://receiver.example", publicConfigured: enabled,
        tunnel: { id: "tailscale-funnel", label: "Tailscale Funnel", status: { state: enabled ? "online" : "disabled" } },
        limits: { maxFileBytes: 2 * GB, maxTotalBytes: 10 * GB },
        storage: { usedBytes: 1024, quotaBytes: 50 * GB },
        receiverPath: "/u/", sessions: enabled && !revoked ? [session] : []
      });
    }
    if (u.includes("/files/7/accept")) return reply({ ok: true, fileId: 99 });
    if (u.includes("/files/7/reject")) return reply({ ok: true });
    if (u.includes("/reject-all")) return reply({ rejected: 1 });
    if (u.includes("/sessions/") && method === "DELETE") { revoked = true; return reply({ ok: true }); }
    if (u.includes("/sessions/") && method === "GET") {
      if (revoked) return reply({ error: "Receiving session not found" }, 404);
      return reply({ ...detail, session: { ...session, id: Number(u.match(/sessions\/(\d+)/)?.[1] || 1) } });
    }
    if (u.includes("/api/universal-drop/sessions") && method === "POST") {
      return reply({ session: { ...session, id: 2, label: "New link", link: "https://receiver.example/u/" + "n".repeat(43), pendingCount: 0 }, publicConfigured: true }, 201);
    }
    return reply({}, 404);
  });
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("Universal Drop owner workspace", () => {
  it("shows the real link and QR, copies it, accepts a file and revokes the link", async () => {
    render(<UniversalDrop toast={vi.fn()}/>);
    const link = await screen.findByLabelText("Public receiving link");
    expect(link.value).toBe(LINK);
    expect(document.querySelector(".qr-box svg")).toBeTruthy();
    expect(screen.getByText(/Scan with a phone camera/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith(LINK);

    fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
    await waitFor(() => expect(calls.some(c => c.includes("/files/7/accept"))).toBe(true));

    fireEvent.click(screen.getByRole("button", { name: "Revoke link" }));
    const revoke = screen.getAllByRole("button", { name: "Revoke" }).at(-1);
    fireEvent.click(revoke);
    await waitFor(() => expect(calls.some(c => c.includes("/sessions/1") && c.startsWith("DELETE"))).toBe(true));
  });

  it("creates a link with expiry, transfer mode and administrator-bounded limits", async () => {
    render(<UniversalDrop toast={vi.fn()}/>);
    await screen.findByLabelText("Public receiving link");
    fireEvent.click(screen.getByRole("button", { name: /New receiving link/ }));
    fireEvent.change(screen.getByLabelText("Name Optional"), { target: { value: "Photos from Alex" } });
    fireEvent.change(screen.getByLabelText("Link expires"), { target: { value: "168" } });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.change(screen.getByLabelText("Max file size (GB)"), { target: { value: "1.5" } });
    fireEvent.change(screen.getByLabelText("Max total size (GB)"), { target: { value: "4" } });
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await waitFor(() => expect(calls.some(c => c.startsWith("POST") && c.endsWith("/api/universal-drop/sessions"))).toBe(true));
    const created = globalThis.fetch.mock.calls.find(([u, o]) => String(u).endsWith("/api/universal-drop/sessions") && o?.method === "POST");
    expect(JSON.parse(created[1].body)).toEqual({ label: "Photos from Alex", expiresInHours: 168, allowMultiple: false, maxFileGb: 1.5, maxTotalGb: 4 });
  });

  it("explains a missing API route and retries the failing request", async () => {
    missing = true;
    render(<UniversalDrop toast={vi.fn()}/>);
    await screen.findByText(/not available on this server/);
    expect(screen.getByRole("button", { name: /New receiving link/ }).disabled).toBe(true);
    const before = calls.filter(c => c === "GET /dumpbox/api/universal-drop").length;
    missing = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByLabelText("Public receiving link");
    expect(calls.filter(c => c === "GET /dumpbox/api/universal-drop").length).toBeGreaterThan(before);
  });

  it("explains the disabled state and blocks link creation", async () => {
    enabled = false;
    render(<UniversalDrop toast={vi.fn()}/>);
    await screen.findByText(/Universal Drop is turned off/);
    expect(screen.getByRole("button", { name: /New receiving link/ }).disabled).toBe(true);
    expect(screen.queryByLabelText("Public receiving link")).toBeNull();
  });

  it("removes a revoked link from the selector immediately after revoking", async () => {
    render(<UniversalDrop toast={vi.fn()}/>);
    await screen.findByLabelText("Public receiving link");
    expect(screen.getAllByText("Test link").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Revoke link" }));
    const revoke = screen.getAllByRole("button", { name: "Revoke" }).at(-1);
    fireEvent.click(revoke);
    await waitFor(() => expect(screen.queryAllByText("Test link").length).toBe(0));
    expect(screen.queryByLabelText("Public receiving link")).toBeNull();
  });
});
