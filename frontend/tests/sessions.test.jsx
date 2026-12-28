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
  });

  it("shows an empty state when no sessions exist", () => {
    mockApi([]);
    const { container } = render(<SessionsPanel onClose={vi.fn()} profile={{ username: "alice" }} toast={vi.fn()} />);
    act(() => { new Promise(r => setTimeout(r, 0)); });
    return waitFor(() => {
      expect(screen.getByText(/no active sessions/i)).toBeInTheDocument();
    });
  });

  it("lists sessions and marks the current one", async () => {
    mockApi([
      { id: "abc123", current: true, expiresAt: currentDate },
      { id: "def456", current: false, expiresAt: currentDate },
    ]);
    render(<SessionsPanel onClose={vi.fn()} profile={{ username: "alice" }} toast={vi.fn()} />);
    await waitFor(() => expect(screen.getByText(/this browser/i)).toBeInTheDocument());
    expect(screen.getByText(/current session/i)).toBeInTheDocument();
    expect(screen.getByText(/session def456/i)).toBeInTheDocument();
  });

  it("shows expiry information for each session", async () => {
    mockApi([
      { id: "abc123", current: true, expiresAt: currentDate },
    ]);
    render(<SessionsPanel onClose={vi.fn()} profile={{ username: "alice" }} toast={vi.fn()} />);
    await waitFor(() => expect(screen.getByText(/signed in/i)).toBeInTheDocument());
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
    await waitFor(() => expect(screen.getByText(/revoke/i)).toBeInTheDocument());
    fireEvent.click(screen.getByText(/revoke/));
    await waitFor(() => expect(del).toHaveBeenCalled());
    expect(toast).toHaveBeenCalledWith("Session revoked.", "ok");
  });

  it("shows an error when loading sessions fails", () => {
    mockApi([], "database unavailable");
    render(<SessionsPanel onClose={vi.fn()} profile={{ username: "alice" }} toast={vi.fn()} />);
    return waitFor(() => expect(screen.getByText(/could not load sessions/i)).toBeInTheDocument());
  });

  it("shows a loading indicator while fetching", () => {
    let resolveGet;
    const getPromise = new Promise(r => { resolveGet = r; });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (String(url).includes("/api/sessions") && !String(url).includes("/sessions/")) await getPromise;
      return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
    });
    const { unmount } = render(<SessionsPanel onClose={vi.fn()} profile={{ username: "alice" }} toast={vi.fn()} />);
    expect(screen.getByText(/loading sessions/i)).toBeInTheDocument();
    resolveGet();
    return waitFor(() => expect(screen.queryByText(/loading sessions/i)).not.toBeInTheDocument()).then(() => unmount());
  });

  it("prevents revoking the current session via revoke-all-others", async () => {
    mockApi([
      { id: "abc123", current: true, expiresAt: currentDate },
      { id: "def456", current: false, expiresAt: currentDate },
    ]);
    render(<SessionsPanel onClose={vi.fn()} profile={{ username: "alice" }} toast={vi.fn()} />);
    await waitFor(() => expect(screen.getByText(/revoke all other sessions/i)).toBeInTheDocument());
    fireEvent.click(screen.getByText(/revoke all other sessions/i));
    await waitFor(() => expect(screen.getByText(/revoked 1 of 1 session/i)).toBeInTheDocument());
    // current session remains
    expect(screen.getByText(/this browser/i)).toBeInTheDocument();
  });
});
