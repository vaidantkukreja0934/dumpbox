import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import AppearancePanel from "../src/AppearancePanel.jsx";
import { APPEARANCE_DEFAULTS, SKINS, applyAppearance, clearAppearance, exportTheme, importTheme, migrateAppearancePreferences } from "../src/appearance.js";

afterEach(() => {
  cleanup();
  clearAppearance();
  delete document.documentElement.dataset.theme;
});

describe("Appearance Studio", () => {
  it("exposes only the supported skins and applies the selected appearance", () => {
    expect(SKINS.map(skin => skin.id)).toEqual(["glass", "obsidian", "tonal"]);
    document.documentElement.dataset.theme = "dark";
    const prefs = { ...APPEARANCE_DEFAULTS, theme: "dark", skin: "glass" };
    applyAppearance(prefs, "dark", "dark");
    expect(document.documentElement.dataset.skin).toBe("glass");
    expect(document.documentElement.style.getPropertyValue("--ac")).toBeTruthy();
    for (const [key, value] of [["--bg", "#101010"], ["--sb-bg", "#202020"], ["--s1", "#303030"], ["--tx", "#eeeeee"], ["--line", "#555555"]]) {
      document.documentElement.style.setProperty(key, value);
    }

    const setPrefs = vi.fn();
    render(<AppearancePanel prefs={prefs} setPrefs={setPrefs} />);
    expect(screen.getByRole("radiogroup", { name: "Theme" }).querySelectorAll('[role="radio"]')).toHaveLength(3);
    expect(screen.queryByRole("radio", { name: /Cargo|Explorer Pro/ })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /Obsidian/ }));
    expect(setPrefs).toHaveBeenCalledWith(expect.objectContaining({ skin: "obsidian" }));
    fireEvent.click(screen.getByRole("button", { name: "Shape" }));
    expect(screen.queryByRole("group", { name: "Button shape" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Square" })).toBeNull();
    expect(screen.getByRole("slider", { name: "Corner roundness" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Colours" }));
    fireEvent.click(screen.getByRole("button", { name: "Ink palette" }));
    expect(setPrefs).toHaveBeenCalledWith(expect.objectContaining({ colors: expect.objectContaining({ dark: expect.objectContaining({ bg: "#07090f", side: "#0d1119", panel: "#121722" }) }) }));
  });

  it("migrates removed themes and pill-shaped buttons to supported defaults", () => {
    expect(migrateAppearancePreferences({ skin: "cargo", btn: "pill" })).toMatchObject({ skin: "glass", btn: "round" });
    expect(migrateAppearancePreferences({ skin: "explorer", btn: "pill" })).toMatchObject({ skin: "glass", btn: "round" });
    expect(migrateAppearancePreferences({ skin: "glass", btn: "pill" })).toMatchObject({ skin: "glass", btn: "round" });
  });

  it("uses the roundness slider as the only shape control in every supported theme", () => {
    for (const skin of ["glass", "obsidian", "tonal"]) {
      applyAppearance({ ...APPEARANCE_DEFAULTS, skin, round: 0 }, "dark", "dark");
      expect(document.documentElement.style.getPropertyValue("--pill")).toBe("0px");
      applyAppearance({ ...APPEARANCE_DEFAULTS, skin, round: 100 }, "dark", "dark");
      expect(document.documentElement.style.getPropertyValue("--pill")).toBe("25.2px");
    }
  });

  it("applies Obsidian border strength to the rendered border token", () => {
    applyAppearance({ ...APPEARANCE_DEFAULTS, skin: "obsidian", border: 0 }, "dark", "dark");
    const thin = document.documentElement.style.getPropertyValue("--bw-fx");
    applyAppearance({ ...APPEARANCE_DEFAULTS, skin: "obsidian", border: 100 }, "dark", "dark");
    const strong = document.documentElement.style.getPropertyValue("--bw-fx");
    expect(thin).toBe("0.5px");
    expect(strong).toBe("3px");
  });

  it("labels Tonal as Temporal while preserving its saved skin id", () => {
    expect(SKINS.find(skin => skin.id === "tonal").label).toBe("Temporal");
    expect(migrateAppearancePreferences({ skin: "tonal" }).skin).toBe("tonal");
  });

  it("keeps prior appearance preferences and imports DBX1 codes safely", () => {
    const migrated = migrateAppearancePreferences({ look: "ocean", theme: "light", panel: 44 });
    expect(migrated).toMatchObject({ skin: "glass", theme: "light", panel: 44, acc: { glass: { dark: "#22d3ee", light: "#22d3ee" } } });

    const old = { look: "custom", theme: "dark", ac: "#123456", ac2: "#654321", bg: "#111111", bgL: "#eeeeee", blur: 12 };
    const code = "DBX1:" + btoa(unescape(encodeURIComponent(JSON.stringify(old))));
    expect(importTheme(code)).toMatchObject({ skin: "glass", acc: { glass: { dark: "#123456", light: "#123456" } }, colors: { dark: { bg: "#111111" }, light: { bg: "#eeeeee" } }, blur: 12 });
  });

  it("round-trips the new DBX2 share format without accepting invalid CSS values", () => {
    const prefs = { ...APPEARANCE_DEFAULTS, theme: "light", skin: "obsidian", acc: { obsidian: { light: "#123abc" } }, colors: { dark: {}, light: { bg: "#fefefe" } } };
    const imported = importTheme(exportTheme(prefs));
    expect(imported).toMatchObject({ theme: "light", skin: "obsidian", acc: { obsidian: { light: "#123abc" } }, colors: { dark: {}, light: { bg: "#fefefe" } } });
    expect(importTheme("DBX2:not-valid")).toBeNull();
  });
});
