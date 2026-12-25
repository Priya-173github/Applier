/**
 * One-time login. Opens Chrome with the agent's profile and the login page of each platform.
 * Log in by hand (including 2FA), then close the window. Sessions are saved in .data/chrome-profile.
 *
 *   npm run login              -> all platforms
 *   npm run login -- linkedin  -> one platform
 */
import { openBrowser } from "./browser";

const PAGES: Record<string, string> = {
  linkedin: "https://www.linkedin.com/login",
  indeed: "https://secure.indeed.com/auth",
  hirist: "https://www.hirist.com/login",
  shine: "https://www.shine.com/myshine/login/",
  naukri: "https://www.naukri.com/nlogin/login",
  wellfound: "https://wellfound.com/login",
};

const wanted = process.argv.slice(2).filter((a) => PAGES[a]);
const targets = wanted.length ? wanted : Object.keys(PAGES);

const ctx = await openBrowser(false);
const first = ctx.pages()[0] ?? (await ctx.newPage());
for (const [i, name] of targets.entries()) {
  const page = i === 0 ? first : await ctx.newPage();
  await page.goto(PAGES[name]).catch(() => {});
}
console.log(`\nLog in to: ${targets.join(", ")} in the Chrome window.\nClose the window when you are done; sessions are saved.\n`);
await new Promise<void>((resolve) => ctx.on("close", () => resolve()));
console.log("Saved. You can start the worker with: npm run worker");
