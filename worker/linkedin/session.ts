import type { Page } from "playwright";
import { get, logEvent, run } from "../../lib/db";
import { screenshot } from "../browser";

/** True when the page shows we are logged in. Otherwise raises a "login" action item. */
export async function ensureLoggedIn(page: Page): Promise<boolean> {
  if (!page.url().includes("linkedin.com") || page.url() === "about:blank") {
    await page.goto("https://www.linkedin.com/feed/", { waitUntil: "domcontentloaded" }).catch(() => {});
  }
  const url = page.url();
  const blocked = /\/(login|checkpoint|authwall|uas\/login)/.test(url);
  if (!blocked) return true;
  if (!get("SELECT 1 FROM action_items WHERE kind = 'login' AND status = 'open' AND question LIKE 'LinkedIn%'")) {
    const shot = await screenshot(page, "linkedin-login");
    run(
      "INSERT INTO action_items(kind, question, screenshot) VALUES('login', ?, ?)",
      "LinkedIn needs you to log in again (or solve a security check). Log in inside the agent's Chrome window on the computer, then mark this done.",
      shot,
    );
  }
  logEvent("LinkedIn session is not logged in: waiting for you", null, "warn");
  return false;
}
