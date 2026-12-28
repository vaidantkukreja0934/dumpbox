import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, act, waitFor } from "@testing-library/react";
import SessionsPanel from "../src/SessionsPanel.jsx";

afterEach(cleanup);

const currentDate = new Date("2026-01-15T10:00:00Z").toISOString();

const mockApi = (sessions, error) => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, opts) => {
    const method = (opts && opts.method) || "GET";
    if (error) {
      return new Response(JSON.stringify({ error }), { status: 500, headers: { "content-type": "application/json" } });
    }
    if (method === "GET" && String(url).includes("/api/sessions") && !String(url).includes("/sessions/")) {
      return new Response(JSON.stringify({ sessions }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (method === "DELETE" && String(url).match(/\/api\/sessions\//)) {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json" } });
  });
};

describe("SessionsPanel", () => {
  beforeEach(() => {
    vi.spyOn(window, "alert").mockImplementation(() => {});
    vi.spyOn(window, "confirm").mockImplementation(() => true);
  });

  it("shows an empty state when no sessions exist", () => {
    mockApi([]);
    render(<SessionsPanel onClose={vi.fn()} profile={{ username: "alice" }} toast={vi.fn()} />);
    return waitFor(() => screen.getByText(/no active sessions/i));
  });

  it("lists sessions and marks the current one", async () => {
    mockApi([
      { id: "abc123", current: true, expiresAt: currentDate },
      { id: "def456", current: false, expiresAt: currentDate },
    ]);
    render(<SessionsPanel onClose={vi.fn()} profile={{ username: "alice" }} toast={vi.fn()} />);
    await waitFor(() => screen.getByText(/this browser/i));
    expect(screen.getByText(/^Current session$/)).toBeDefined();
    expect(screen.getByText(/session def456/i)).toBeDefined();
  });

  it("shows expiry information for each session", async () => {
    mockApi([
      { id: "abc123", current: true, expiresAt: currentDate },
    ]);
    render(<SessionsPanel onClose={vi.fn()} profile={{ username: "alice" }} toast={vi.fn()} />);
    await waitFor(() => expect(screen.getAllByText(/signed in/i).length).toBeGreaterThan(0));
  });

  it("revokes a session when the revoke button is clicked", async () => {
    const del = vi.fn();
    mockApi([
      { id: "def456", current: false, expiresAt: currentDate },
    ], null);
    // Override fetch for DELETE to capture the call
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, opts) => {
      const method = (opts && opts.method) || "GET";
      if (method === "DELETE") { del(); return new Response(JSON.stringify({ ok: true }), { status: 200 }); }
      if (method === "GET") return new Response(JSON.stringify({ sessions: [{ id: "def456", current: false, expiresAt: currentDate }] }), { status: 200 });
      return new Response("{}", { status: 404 });
    });
    const onClose = vi.fn();
    const toast = vi.fn();
    render(<SessionsPanel onClose={onClose} profile={{ username: "alice" }} toast={toast} />);
    await waitFor(() => expect(screen.getAllByText(/revoke/i).length).toBeGreaterThan(0));
    // Click the individual "Revoke" button (exact match), not "Revoke all other sessions"
    fireEvent.click(screen.getAllByText(/^Revoke$/)[0]);
    // Click Confirm dialog's "Revoke" button
    fireEvent.click(screen.getAllByText(/^Revoke$/)[1]);
    await waitFor(() => expect(del).toHaveBeenCalled());
    expect(toast).toHaveBeenCalledWith("Session revoked.", "ok");
  });

  it("shows an error when loading sessions fails", () => {
    mockApi([], "database unavailable");
    render(<SessionsPanel onClose={vi.fn()} profile={{ username: "alice" }} toast={vi.fn()} />);
    return waitFor(() => screen.getByText(/database unavailable/i));
  });

  it("shows a loading indicator while fetching", () => {
    let resolveGet;
    const getPromise = new Promise(r => { resolveGet = r; });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (String(url).includes("/api/sessions") && !String(url).includes("/sessions/")) await getPromise;
      return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
    });
    const { unmount } = render(<SessionsPanel onClose={vi.fn()} profile={{ username: "alice" }} toast={vi.fn()} />);
    expect(screen.getByText(/loading sessions/i)).toBeDefined();
    resolveGet();
    return waitFor(() => expect(screen.queryByText(/loading sessions/i)).toBeNull()).then(() => unmount());
  });

  it("prevents revoking the current session via revoke-all-others", async () => {
    mockApi([
      { id: "abc123", current: true, expiresAt: currentDate },
      { id: "def456", current: false, expiresAt: currentDate },
    ]);
    const toast = vi.fn();
    render(<SessionsPanel onClose={vi.fn()} profile={{ username: "alice" }} toast={toast} />);
    await waitFor(() => screen.getByText(/revoke all other sessions/i));
    fireEvent.click(screen.getByText(/revoke all other sessions/i));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    // current session remains
    expect(screen.getByText(/this browser/i)).toBeDefined();
  });
});
