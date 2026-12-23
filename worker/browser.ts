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

/** Fast mode (Settings): every pause is capped at 1 second and typing is near-instant. */
let fast = false;
export const setFastMode = (on: boolean) => { fast = on; };
/** Short human-like pause (at most 1 s in fast mode). */
export const pause = (min = 600, max = 1600) => sleep(fast ? Math.min(rand(min, max), 1000) : rand(min, max));
/** Per-keystroke delay for typing. */
export const typingDelay = () => (fast ? rand(5, 15) : rand(30, 90));

export async function screenshot(page: Page, name: string): Promise<string> {
  const file = `${Date.now()}-${name.replace(/[^a-z0-9-]/gi, "_").slice(0, 40)}.png`;
  await page.screenshot({ path: path.join(SHOTS_DIR, file) }).catch(() => {});
  return file;
}

/**
 * Click that doesn't hang for 30 s when something covers the target (a pop-up, an overlay):
 * try normally, then close what's on top with Escape and click directly.
 */
export async function safeClick(target: import("playwright").Locator): Promise<void> {
  try {
    await target.click({ timeout: 8000 });
  } catch {
    await target.page().keyboard.press("Escape").catch(() => {});
    await pause(300, 600);
    await target.click({ timeout: 5000, force: true });
  }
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
  await loc.pressSequentially(text, { delay: typingDelay() });
}
