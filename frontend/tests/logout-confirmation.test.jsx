import React, { useState } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Confirm, Modal } from "../src/ui.jsx";

/* D-7: Sign out must never end a session without an explicit confirmation. */

let root, host;

function render(run = () => {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const Harness = () => {
    const [conf, setConf] = useState(null);
    return <>
      <button id="signout" onClick={() => setConf({
        title: "Sign out of dumpbox?",
        body: "This ends your current session on this device. Your files stay safe.",
        label: "Sign out", danger: true, run,
      })}>Sign out</button>
      {conf && <Confirm c={conf} onClose={() => setConf(null)} />}
    </>;
  };
  act(() => root.render(<Harness />));
  return host;
}

function click(el) {
  act(() => el.dispatchEvent(new MouseEvent("click", { bubbles: true })));
}

afterEach(() => {
  if (root) act(() => root.unmount());
  host?.remove();
  root = null; host = null;
  vi.restoreAllMocks();
});

const dialog = () => document.querySelector('[role="dialog"][aria-modal="true"]');
const buttons = () => [...dialog().querySelectorAll("button")];
const named = name => buttons().find(b => b.textContent.trim() === name);

describe("D-7 sign-out confirmation", () => {
  it("opens an accessible confirmation dialog before signing out", () => {
    const run = vi.fn();
    render(run);
    click(document.getElementById("signout"));
    expect(dialog()).not.toBeNull();
    expect(dialog().querySelector("h2").textContent).toBe("Sign out of dumpbox?");
    expect(dialog().getAttribute("aria-labelledby")).toBeTruthy();
    expect(named("Cancel")).toBeTruthy();
    expect(named("Sign out")).toBeTruthy();
    expect(run).not.toHaveBeenCalled();
  });

  it("cancels without logging out", () => {
    const run = vi.fn();
    render(run);
    click(document.getElementById("signout"));
    click(named("Cancel"));
    expect(dialog()).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  it("confirms and performs exactly one logout", () => {
    const run = vi.fn();
    render(run);
    click(document.getElementById("signout"));
    click(named("Sign out"));
    expect(run).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
  });

  it("starts focus on Cancel and closes on Escape without signing out", () => {
    const run = vi.fn();
    render(run);
    click(document.getElementById("signout"));
    expect(document.activeElement).toBe(named("Cancel"));
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(dialog()).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  it("shows the confirmation when sign out is opened from a stacked panel", () => {
    const run = vi.fn();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const Stacked = () => {
      const [panel, setPanel] = useState(true);
      const [conf, setConf] = useState(null);
      return <>
        {panel && <Modal onClose={() => setPanel(null)}><h2>Profile</h2>
          <button id="panel-signout" onClick={() => {
            setPanel(null);
            setConf({ title: "Sign out of dumpbox?", body: "Your files stay safe.", label: "Sign out", danger: true, run });
          }}>Sign out</button>
        </Modal>}
        {conf && <Confirm c={conf} onClose={() => setConf(null)} />}
      </>;
    };
    act(() => root.render(<Stacked />));
    click(document.getElementById("panel-signout"));
    expect(dialog()).not.toBeNull();
    expect(dialog().querySelector("h2").textContent).toBe("Sign out of dumpbox?");
    expect(run).not.toHaveBeenCalled();
  });

  it("ignores duplicate confirmation clicks", () => {
    const run = vi.fn();
    render(run);
    click(document.getElementById("signout"));
    const confirmButton = named("Sign out");
    act(() => {
      confirmButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      confirmButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(run).toHaveBeenCalledTimes(1);
  });
});
