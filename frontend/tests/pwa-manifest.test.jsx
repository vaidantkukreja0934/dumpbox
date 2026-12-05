import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const frontendRoot = process.cwd();
const readFrontend = (path) => readFileSync(join(frontendRoot, path), "utf8");
const publicFile = (url) => join(frontendRoot, "public", url.replace(/^\/dumpbox\//, ""));

function pngInfo(path) {
  const data = readFileSync(path);
  expect(data.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  return {
    width: data.readUInt32BE(16),
    height: data.readUInt32BE(20),
    colorType: data[25],
  };
}

describe("PWA manifest and icons", () => {
  const index = readFrontend("index.html");
  const manifest = JSON.parse(readFrontend("public/manifest.webmanifest"));

  it("advertises a standalone app with iOS safe-area and status-bar metadata", () => {
    expect(index).toContain('name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover"');
    expect(index).toContain('<meta name="theme-color" content="#000000" />');
    expect(index).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />');
    expect(index).toContain('<meta name="apple-mobile-web-app-status-bar-style" content="black" />');
    expect(index).toContain('<meta name="apple-mobile-web-app-title" content="DumpBox" />');
    expect(index).toContain('<link rel="manifest" href="/dumpbox/manifest.webmanifest" />');
    expect(index).toContain('<link rel="apple-touch-icon" sizes="180x180" href="/dumpbox/icons/apple-touch-icon.png" />');
  });

  it("uses the black-background cube artwork instead of the transparent cube favicon", () => {
    const svg = readFrontend("public/dumpbox-icon.svg");
    expect(svg).toContain('fill="#000000"');
    expect(svg).toContain('stroke="#ffffff"');
    expect(svg).toContain('viewBox="0 0 512 512"');
    expect(index).toContain('href="/dumpbox/dumpbox-icon.svg"');
  });

  it("declares a /dumpbox/ scoped standalone manifest", () => {
    expect(manifest).toMatchObject({
      id: "/dumpbox/",
      name: "DumpBox",
      short_name: "DumpBox",
      start_url: "/dumpbox/",
      scope: "/dumpbox/",
      display: "standalone",
      background_color: "#000000",
      theme_color: "#000000",
    });
  });

  it("ships valid opaque PNGs for every declared icon size and purpose", () => {
    const expected = new Map([
      ["/dumpbox/icons/icon-192.png", { size: 192, purpose: "any" }],
      ["/dumpbox/icons/icon-512.png", { size: 512, purpose: "any" }],
      ["/dumpbox/icons/icon-maskable-192.png", { size: 192, purpose: "maskable" }],
      ["/dumpbox/icons/icon-maskable-512.png", { size: 512, purpose: "maskable" }],
    ]);
    expect(manifest.icons).toHaveLength(expected.size);
    for (const icon of manifest.icons) {
      expect(icon.src.startsWith("/dumpbox/")).toBe(true);
      expect(icon.type).toBe("image/png");
      const wanted = expected.get(icon.src);
      expect(wanted, `unexpected manifest icon ${icon.src}`).toBeTruthy();
      expect(icon.purpose).toBe(wanted.purpose);
      expect(icon.sizes).toBe(`${wanted.size}x${wanted.size}`);
      const file = publicFile(icon.src);
      expect(existsSync(file), `${icon.src} must exist`).toBe(true);
      const png = pngInfo(file);
      expect(png.width).toBe(wanted.size);
      expect(png.height).toBe(wanted.size);
      expect(png.colorType).toBe(2);
    }
  });

  it("ships an opaque 180px Apple touch icon", () => {
    const file = publicFile("/dumpbox/icons/apple-touch-icon.png");
    expect(existsSync(file)).toBe(true);
    const png = pngInfo(file);
    expect([png.width, png.height, png.colorType]).toEqual([180, 180, 2]);
  });

  it("keeps the opaque main surface free of the iOS top blur", () => {
    for (const path of ["src/skins/glass.css", "src/design-polish.css"]) {
      const css = readFrontend(path);
      for (const match of css.matchAll(/[^{}]*\.fm-main[^{]*\{([^}]*)\}/g)) {
        const filter = match[1].match(/backdrop-filter\s*:\s*([^;]+)/);
        if (filter) expect(filter[1].trim(), `${path} .fm-main`).toBe("none");
      }
    }
    expect(readFrontend("src/shell.css")).toContain(".fm-main{min-width:0;min-height:0;display:flex;flex-direction:column;padding-top:var(--safe-t)}");
  });

  it("paints an opaque top band and toolbar in installed iOS standalone PWA mode only (both orientations)", () => {
    const glass = readFrontend("src/skins/glass.css");
    expect(glass).toContain('html[data-skin="glass"][data-pwa="standalone"][data-ios-pwa] .app[data-tab] .fm-main{padding-top:max(var(--safe-t),24px)!important}');
    expect(glass).toContain('html[data-skin="glass"][data-pwa="standalone"] .app .fm-toolbar{background:var(--bg)!important}');
    const main = readFrontend("src/main.jsx");
    expect(main).toContain("navigator.standalone");
    expect(main).toContain('(display-mode: standalone)');
    expect(main).toContain("dataset.iosPwa");
  });

  it("ships the iOS status-bar sampling surface exactly once, outside and before the React root", () => {
    const matches = index.match(/<div class="pwa-status-bar-surface" aria-hidden="true"><\/div>/g) ?? [];
    expect(matches).toHaveLength(1);
    const rootAt = index.indexOf('<div id="root"></div>');
    const surfaceAt = index.indexOf('<div class="pwa-status-bar-surface" aria-hidden="true"></div>');
    expect(surfaceAt).toBeGreaterThan(-1);
    expect(surfaceAt).toBeLessThan(rootAt);
    expect(index.slice(0, surfaceAt)).toContain("<body>");
  });

  it("activates the fixed surface only under html[data-ios-pwa] with the verified geometry and invisible paint", () => {
    const css = readFrontend("src/shell.css");
    const rule = css.match(/html\[data-ios-pwa\] \.pwa-status-bar-surface\{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toContain("position:fixed");
    expect(rule).toContain("top:0");
    expect(rule).toContain("left:0");
    expect(rule).toContain("right:0");
    expect(rule).toContain("width:100%");
    expect(rule).toContain("height:11px");
    expect(rule).toContain("pointer-events:none");
    expect(rule).toContain("z-index:2147483647");
    expect(rule).toContain("margin:0");
    expect(rule).toContain("padding:0");
    expect(rule).toContain("border:0");
    expect(rule).toContain("background:var(--bg)");
    expect(rule).toContain("-webkit-background-clip:text");
    expect(rule).toContain("background-clip:text");
    expect(rule).toContain("-webkit-text-fill-color:transparent");
    expect(rule).toContain("color:transparent");
  });
});
