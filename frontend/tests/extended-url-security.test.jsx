import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeNoteLink, safeDecodeSegment } from "../src/url-safety.js";
import { nativeServerPublicUrl } from "../src/native-server-url.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("URL safety helpers", () => {
  it("decodes valid path segments", () => {
    expect(safeDecodeSegment("abc%20def")).toBe("abc def");
  });

  it("keeps malformed percent-encoding instead of throwing", () => {
    expect(safeDecodeSegment("%")).toBe("%");
    expect(safeDecodeSegment("%ZZ")).toBe("%ZZ");
  });

  it("normalises bare hosts to https", () => {
    expect(normalizeNoteLink("example.com")).toBe("https://example.com");
  });

  it("allows only http(s), mailto, relative and fragment note links", () => {
    expect(normalizeNoteLink("https://example.com")).toBe("https://example.com");
    expect(normalizeNoteLink("mailto:a@example.com")).toBe("mailto:a@example.com");
    expect(normalizeNoteLink("/files/1")).toBe("/files/1");
    expect(normalizeNoteLink("#section")).toBe("#section");
    expect(normalizeNoteLink("file:///etc/passwd")).toBe("__INVALID__");
    expect(normalizeNoteLink("javascript:alert(1)")).toBe("__INVALID__");
    expect(normalizeNoteLink("data:text/html,x")).toBe("__INVALID__");
    expect(normalizeNoteLink("vbscript:msgbox")).toBe("__INVALID__");
    expect(normalizeNoteLink("   ")).toBe(null);
  });

  it("re-validates persisted native server URLs before building links", () => {
    const store = { "dumpbox.native.servers": JSON.stringify(["ftp://bad.example"]) };
    vi.stubGlobal("window", {
      __DUMPBOX_NATIVE__: true,
      location: { origin: "http://127.0.0.1:3070" }
    });
    vi.stubGlobal("localStorage", {
      getItem: key => store[key] || null
    });
    expect(nativeServerPublicUrl("files/1")).toBe("http://127.0.0.1:3070/dumpbox/files/1");
  });
});
