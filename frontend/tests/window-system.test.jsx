import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/admin.jsx", () => ({ AdminApp: () => <div data-testid="embedded-server-admin" /> }));

import { Modal } from "../src/ui.jsx";
import { Settings } from "../src/panels.jsx";

afterEach(() => { cleanup(); localStorage.clear(); delete document.body.dataset.window; });

describe("stacked dialogs", () => {
  it("lets only the topmost dialog react to Escape", () => {
    const outer = vi.fn(), inner = vi.fn();
    const { rerender } = render(<><Modal onClose={outer}><h2>Outer</h2><button>a</button></Modal><Modal onClose={inner}><h2>Inner</h2><button>b</button></Modal></>);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
    rerender(<Modal onClose={outer}><h2>Outer</h2><button>a</button></Modal>);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(outer).toHaveBeenCalledTimes(1);
  });

  it("does not pull Tab out of a dialog that sits above it", () => {
    render(<><Modal onClose={() => {}}><h2>Outer</h2><button>outer-btn</button></Modal><Modal onClose={() => {}}><h2>Inner</h2><button>inner-1</button><button>inner-2</button></Modal></>);
    const first = screen.getByText("inner-1");
    first.focus();
    const proceeded = fireEvent.keyDown(first, { key: "Tab" });
    expect(proceeded).toBe(true);                                   // no trap called preventDefault, so the browser moves to inner-2
    expect(document.activeElement).toBe(first);
  });

  it("focuses the element marked data-autofocus first", () => {
    render(<Modal onClose={() => {}}><h2>Title</h2><button>first</button><button data-autofocus>preferred</button></Modal>);
    expect(document.activeElement.textContent).toBe("preferred");
  });

  it("keeps focus in a dialog input when the parent re-renders with a new onClose", () => {
    const Field = () => {
      const [value, setValue] = React.useState("he");
      return <input aria-label="name" value={value} onChange={e => setValue(e.target.value)} />;
    };
    const { rerender } = render(<Modal onClose={() => {}}><h2>Rename</h2><Field /></Modal>);
    const input = screen.getByLabelText("name");
    input.focus();
    input.setSelectionRange(2, 2);
    fireEvent.change(input, { target: { value: "hello" } });
    rerender(<Modal onClose={() => {}}><h2>Rename</h2><Field /></Modal>);
    fireEvent.change(input, { target: { value: "hello world" } });
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("hello world");
  });
});

describe("Settings window", () => {
  const base = { prefs: { theme: "dark", skin: "glass" }, setPrefs: vi.fn(), storage: { active: { c: 0, n: 0 }, trash: { c: 0, n: 0 } }, onClose: vi.fn(), openProfile: vi.fn(), logout: vi.fn(), profile: { role: "ADMIN" } };

  it("keeps one window for every section", () => {
    const { container } = render(<Settings {...base} />);
    const win = container.querySelector(".modal.settings");
    expect(win).toBeTruthy();
    for (const name of ["Files", "Security", "Server Admin", "Appearance"]) {
      fireEvent.click(screen.getByRole("button", { name }));
      expect(container.querySelector(".modal.settings")).toBe(win);
    }
  });

  it("docks to the side on request, remembers the choice, and can return to the centre", () => {
    render(<Settings {...base} />);
    expect(document.body.dataset.window).toBe("center");
    fireEvent.click(screen.getByRole("button", { name: "Dock settings to the side" }));
    expect(document.body.dataset.window).toBe("side");
    expect(localStorage.getItem("dumpbox.settingsDock")).toBe("side");
    fireEvent.click(screen.getByRole("button", { name: "Show settings in the centre" }));
    expect(document.body.dataset.window).toBe("center");
  });

  it("starts docked when that was the last choice", () => {
    localStorage.setItem("dumpbox.settingsDock", "side");
    render(<Settings {...base} />);
    expect(document.body.dataset.window).toBe("side");
  });
});
