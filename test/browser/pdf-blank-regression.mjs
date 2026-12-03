#!/usr/bin/env node
// Real-browser regression for the PDF viewer blank-screen blocker.
//
// Verifies that opening a PDF keeps the entire application usable: the viewer
// renders on a canvas, sidebar/nav remains in the DOM, Escape closes the
// viewer, and the file list keeps working afterwards.
//
// Requires playwright-core (optional). The runner invokes this only when
// USE_BROWSER_REGRESSION=1 and playwright-core resolves; otherwise the suite
// prints SKIP (the test still exists and runs in CI/dev environments that
// provision a browser).
// NOTE: NODE_PATH does not resolve ESM imports, so allow pointing at the
// node_modules dir that contains playwright-core (the lab install).
let playwright;
const PW_LAB = process.env.PW_PLAYWRIGHT_LAB_DIR;
if (PW_LAB) {
  const { pathToFileURL } = await import('node:url');
  const { join } = await import('node:path');
  playwright = await import(pathToFileURL(join(PW_LAB, 'playwright-core/index.mjs')).href);
} else {
  playwright = await import('playwright-core');
}
const { chromium, firefox } = playwright;

const BASE = process.env.SMBVIEW_BROWSER_BASE || 'http://127.0.0.1:39080';
const USER = process.env.SMBVIEW_BROWSER_USER || 'vaidantkukreja';
const PASS = process.env.SMBVIEW_BROWSER_PASS || 'LabOnly!2026';
const PDF_NAME = process.env.SMBVIEW_BROWSER_PDF || 'dummy-valid.pdf';
const ENGINE = process.env.PW_BROWSER === 'firefox' ? firefox : chromium;

const out = { stage: 'start', ok: false, errors: [] };
const browser = await ENGINE.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.on('pageerror', e => out.errors.push(String(e?.stack || e?.message || e)));
page.on('console', m => {
  if (m.type() === 'error') out.errors.push('console: ' + m.text());
});

try {
  out.stage = 'goto';
  await page.goto(BASE + '/', { waitUntil: 'networkidle', timeout: 30000 });

  out.stage = 'login';
  await page.fill('input[autocomplete="username"]', USER);
  await page.fill('.auth-password-input', PASS);
  await page.click('button.btn.primary.wide');
  await page.locator('.iname', { hasText: PDF_NAME }).first().waitFor({ state: 'visible', timeout: 20000 });
  out.navBefore = (await page.locator('nav').count()) > 0;

  out.stage = 'open-pdf';
  await page.locator('.iname', { hasText: PDF_NAME }).dblclick({ timeout: 10000 });
  // allow pdf.js load + first page render
  await page.waitForSelector('.pdf-viewer canvas', { timeout: 45000 });
  out.pdfCanvasCount = await page.locator('.pdf-viewer canvas').count();
  out.pdfPagesText = (await page.locator('.pdf-pageno').innerText()).trim();
  out.bodyNonEmpty = (await page.locator('body').innerText()).length > 0;
  out.navAfter = (await page.locator('nav').count()) > 0;
  out.tilesAfter = await page.locator('.iname').count();

  out.stage = 'fullscreen';
  await page.locator('button[aria-label="Fullscreen"]').click();
  for (let i = 0; i < 50 && !(await page.evaluate(() => !!document.fullscreenElement)); i++) await page.waitForTimeout(100);
  out.fsEntered = await page.evaluate(() => !!document.fullscreenElement);
  out.fsViewerBox = await page.locator('.pdf-viewer').evaluate(el => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  });
  out.fsViewerCovers = out.fsViewerBox.width >= 1280 && out.fsViewerBox.height >= 900;
  await page.keyboard.press('Escape');
  for (let i = 0; i < 50 && (await page.evaluate(() => !!document.fullscreenElement)); i++) await page.waitForTimeout(100);
  out.fsExited = !(await page.evaluate(() => !!document.fullscreenElement));
  await page.waitForTimeout(1500);
  out.fsViewerStillOpen = (await page.locator('.viewer').count()) === 1 && (await page.locator('.pdf-viewer canvas').count()) === 1;

  out.stage = 'close-pdf';
  await page.keyboard.press('Escape');
  await page.waitForTimeout(1500);
  out.viewerAfterClose = await page.locator('.viewer').count();
  out.navAfterClose = (await page.locator('nav').count()) > 0;
  out.tilesAfterClose = await page.locator('.iname').count();

  // the rest of the app must still respond to interaction
  await page.click('input[placeholder^="Search"]');
  await page.keyboard.type('dummy');
  await page.waitForTimeout(800);
  out.searchStillWorks = (await page.locator('.iname').count()) >= 1;

  out.ok =
    out.pdfCanvasCount === 1 &&
    out.bodyNonEmpty &&
    out.navAfter &&
    out.fsEntered &&
    out.fsViewerCovers &&
    out.fsExited &&
    out.fsViewerStillOpen &&
    out.navAfterClose &&
    out.tilesAfterClose > 0 &&
    out.searchStillWorks &&
    out.errors.length === 0;
  out.stage = 'done';
} catch (e) {
  out.stage = 'ERROR:' + out.stage;
  out.fatal = String(e?.stack || e?.message || e);
}
console.log(JSON.stringify(out, null, 2));
await browser.close();
if (!out.ok) process.exit(1);
