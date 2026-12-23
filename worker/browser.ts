import { chromium, type BrowserContext, type Page } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, SHOTS_DIR } from "../lib/db";

const PROFILE_DIR = path.join(DATA_DIR, "chrome-profile");

/**
 * A persistent Chrome profile: you log in once (npm run login) and the session cookies are reused.
 * Uses your installed Google Chrome, not a bundled test browser, so it looks like a normal browser.
 */
export async function openBrowser(headless = false): Promise<BrowserContext> {
  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    channel: "chrome",
    headless,
    viewport: null,
    args: ["--start-maximized", "--disable-blink-features=AutomationControlled"],
    ignoreDefaultArgs: ["--enable-automation"],
  });
  // tsx compiles our in-page functions with a `__name(...)` helper that doesn't exist in the page. Define a no-op.
  await ctx.addInitScript({ content: "globalThis.__name = globalThis.__name || ((f) => f);" });
  return ctx;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const rand = (min: number, max: number) => Math.floor(min + Math.random() * (max - min));
/** Short human-like pause. */
export const pause = (min = 600, max = 1600) => sleep(rand(min, max));

export async function screenshot(page: Page, name: string): Promise<string> {
  const file = `${Date.now()}-${name.replace(/[^a-z0-9-]/gi, "_").slice(0, 40)}.png`;
  await page.screenshot({ path: path.join(SHOTS_DIR, file) }).catch(() => {});
  return file;
}

/** Save the page's HTML next to the screenshots so a layout change can be studied offline. */
export async function saveHtml(page: Page, name: string): Promise<string> {
  const file = `${Date.now()}-${name.replace(/[^a-z0-9-]/gi, "_").slice(0, 40)}.html`;
  const html = await page.content().catch(() => "");
  if (html) fs.writeFileSync(path.join(SHOTS_DIR, file), html);
  return file;
}

export async function humanType(page: Page, selectorOrLocator: Parameters<Page["locator"]>[0], text: string) {
  const loc = page.locator(selectorOrLocator);
  await loc.click();
  await loc.fill("");
  await loc.pressSequentially(text, { delay: rand(30, 90) });
}
