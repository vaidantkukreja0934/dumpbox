import { afterEach, describe, expect, it, vi } from "vitest";
import { copyText } from "../src/main.jsx";

/*
 * Phase 7 remediation regressions.
 *
 * Drop Rooms used navigator.clipboard directly. On the first click in a webview
 * or a context where clipboard permission is not ready that call rejects, so
 * the button appeared to do nothing. copyText() falls back to a selected
 * textarea and reports the real result.
 */

describe("copyText clipboard fallback", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("copies through the async clipboard API when it is available", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("isSecureContext", true);

    await expect(copyText("https://example.test/r/ABC123")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("https://example.test/r/ABC123");
  });

  it("falls back to execCommand instead of failing on the first click", async () => {
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("isSecureContext", false);
    const execCommand = vi.fn().mockReturnValue(true);
    document.execCommand = execCommand;

    await expect(copyText("https://example.test/r/ABC123")).resolves.toBe(true);
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(document.querySelector("textarea")).toBeNull();
  });

  it("reports failure when both clipboard paths fail", async () => {
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("isSecureContext", false);
    document.execCommand = vi.fn().mockReturnValue(false);

    await expect(copyText("https://example.test/r/ABC123")).resolves.toBe(false);
  });
});
