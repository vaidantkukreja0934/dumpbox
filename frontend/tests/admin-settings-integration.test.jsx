import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/admin.jsx", () => ({
  AdminApp: ({ embedded, user }) => <div data-testid="embedded-server-admin" data-is-admin={user?.role === "ADMIN"}>{embedded ? "Integrated server controls" : "Standalone"}</div>,
}));

import { Settings } from "../src/panels.jsx";

beforeEach(() => {
  for (const [key, value] of [["--bg", "#101010"], ["--sb-bg", "#202020"], ["--s1", "#303030"], ["--tx", "#eeeeee"], ["--line", "#555555"]]) {
    document.documentElement.style.setProperty(key, value);
  }
});
afterEach(() => { cleanup(); document.documentElement.removeAttribute("style"); });

const base = { prefs: { theme: "light", skin: "tonal" }, setPrefs: vi.fn(), storage: { active: { c: 0, n: 0 }, trash: { c: 0, n: 0 } }, onClose: vi.fn(), openProfile: vi.fn(), logout: vi.fn() };

describe("Server Admin inside main Settings", () => {
  it("shows the embedded admin section only for administrators", () => {
    const { rerender, container } = render(<Settings {...base} profile={{ role: "USER" }} />);
    expect(screen.queryByRole("button", { name: "Server Admin" })).toBeNull();

    rerender(<Settings {...base} profile={{ role: "ADMIN" }} />);
    const pane = container.querySelector(".spane");
    pane.scrollTop = 420;
    const tab = screen.getByRole("button", { name: "Server Admin" });
    expect(tab).toBeTruthy();
    fireEvent.click(tab);
    expect(pane.scrollTop).toBe(0);
    expect(screen.getByTestId("embedded-server-admin").textContent).toBe("Integrated server controls");
    expect(screen.getByTestId("embedded-server-admin").getAttribute("data-is-admin")).toBe("true");
    expect(container.querySelector(".modal.sa-wide")).toBeTruthy();
    expect(container.querySelector(".spane-admin")).toBeTruthy();
  });
});
