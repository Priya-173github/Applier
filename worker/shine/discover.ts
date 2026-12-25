import type { Page } from "playwright";
import { get, kvGet, kvSet, logEvent, run } from "../../lib/db";
import type { Settings } from "../../lib/config";
import { pause, screenshot } from "../browser";
import { requiredYears, wordMatch } from "../linkedin/discover";

const BASE = "https://www.shine.com";
const RECOMMENDED = `${BASE}/pages/myshine/signup/recommended-jobs`;

/** Shine sends you to its login / sign-up flow when you're not logged in. */
export function shineLoginUrl(url: string): boolean {
  return /\/myshine\/login|job-apply-flow|\/registration|\/signup(?!\/recommended)/i.test(url);
}

export async function raiseShineLogin(page: Page) {
  if (!get("SELECT 1 FROM action_items WHERE kind = 'login' AND status = 'open' AND question LIKE 'Shine%'")) {
    run(
      "INSERT INTO action_items(kind, question, screenshot) VALUES('login', ?, ?)",
      "Shine needs you to log in. Open a new tab in the agent's Chrome and log in at shine.com (or stop the worker and run `npm run login -- shine`).",
      await screenshot(page, "shine-login"),
    );
  }
  logEvent("Shine: not logged in, waiting for you", null, "warn");
}

/**
 * Your recommended jobs, then a search per keyword with Shine's own experience filter
 * (`fexp`: 2 = jobs that fit about 1-2 years of experience).
 */
function sources(settings: Settings) {
  const { fexp, keywords } = settings.shine;
  return [
    { label: "Shine recommended", url: RECOMMENDED },
    ...keywords.map((k) => {
      const slug = k.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      return { label: `Shine "${k}"`, url: `${BASE}/job-search/${slug}-jobs?fexp=${fexp}` };
    }),
  ];
}

/** Job links: /jobs/<title-slug>/<company-slug>/<id>. */
const JOB_LINK = /\/jobs\/([a-z0-9-]+)\/([a-z0-9-]+)\/(\d{6,})/g;

async function collectJobs(page: Page): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const grab = async () => {
    const html = await page.content().catch(() => "");
    for (const m of html.matchAll(JOB_LINK)) if (!found.has(m[3])) found.set(m[3], `${BASE}/jobs/${m[1]}/${m[2]}/${m[3]}`);
  };
  let still = 0;
  for (let i = 0; i < 8 && still < 2; i++) {
    const before = found.size;
    await grab();
    await page.mouse.wheel(0, 2500).catch(() => {});
    await pause(600, 1000);
    still = found.size === before ? still + 1 : 0;
  }
  await grab();
  return found;
}

/** "0 to 4 Yrs" / "1 - 3 Years" -> minimum years, or null. */
export function shineMinYears(text: string): number | null {
  const m = text.match(/\b(\d{1,2})\s*(?:to|-|–)\s*\d{1,2}\s*yrs?\b/i) ?? text.match(/\b(\d{1,2})\+?\s*yrs\b/i);
  return m ? Number(m[1]) : null;
}

export async function readShineJob(page: Page, url: string) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.locator("h1").first().waitFor({ timeout: 15000 }).catch(() => {});
  await pause(800, 1400);
  return page.evaluate(() => {
    const inNav = (el: Element) => !!el.closest("nav, header, footer, [role='navigation']");
    const root = (document.querySelector("main") as HTMLElement | null) ?? document.body;
    const text = root.innerText;
    const title = (document.querySelector("h1") as HTMLElement | null)?.innerText.trim() ?? "";
    // Tab title: "<Title> Job in <Company> at <Location> - Shine.com"
    const m = document.title.match(/ Job in (.+?) at (.+?) - Shine/i);
    const company = m?.[1]?.trim() ?? "";
    const location = m?.[2]?.trim() ?? (text.match(/LOCATION\s*\n\s*(.+)/)?.[1] ?? "");
    const experience = text.match(/EXPERIENCE\s*\n\s*(.+)/)?.[1] ?? "";
    const labels = Array.from(document.querySelectorAll("button, a")).filter((b) => !inNav(b)).map((b) => (b as HTMLElement).innerText.trim());
    const applied = labels.some((t) => /^applied$|^already applied$/i.test(t)) || /you have (already )?applied/i.test(text)
      || !!document.querySelector("[class*=appliedTime]");
    const canApply = labels.some((t) => /^apply( now)?$/i.test(t));
    const external = labels.some((t) => /apply on company (site|website)|company website/i.test(t));
    const gone = !title || /\b404\b|page not found|job (has )?(expired|closed)|no longer (available|accepting)/i.test(`${title} ${text.slice(0, 600)}`);
    return { title, company, location, experience, description: text.slice(0, 15000), applied, canApply, external, gone };
  });
}

export async function discoverShine(page: Page, settings: Settings, want: number, onFound?: (externalId: string) => Promise<void>): Promise<{ added: number; checked: number }> {
  let checked = 0, added = 0;
  const today = new Date().toLocaleDateString("en-CA");
  const exCompanies = settings.excludeCompanies.map((c) => c.toLowerCase());
  for (const src of sources(settings)) {
    if (checked >= want) break;
    const emptyKey = `shine:empty:${src.label}`;
    if (kvGet<string>(emptyKey, "") === today) continue;
    await page.goto(src.url, { waitUntil: "domcontentloaded" }).catch(() => {});
    await pause(2000, 3000);
    const jobs = await collectJobs(page);
    logEvent(`${src.label}: ${jobs.size} jobs`);
    if (!jobs.size) {
      kvSet(emptyKey, today); // e.g. recommended jobs while logged out
      continue;
    }
    let fresh = 0;
    for (const [id, url] of jobs) {
      if (checked >= want) break;
      if (get("SELECT 1 FROM jobs WHERE platform = 'shine' AND external_id = ?", id)) continue;
      fresh++;
      checked++;
      try {
        const j = await readShineJob(page, url);
        const minYears = shineMinYears(j.experience) ?? requiredYears(j.description);
        let status = "discovered";
        let reason: string | null = null;
        if (j.gone) [status, reason] = ["skipped", "Job no longer available"];
        else if (j.applied) [status, reason] = ["skipped", "Already applied"];
        else if (j.external && !j.canApply) [status, reason] = ["skipped", "Applies on company site"];
        else if (exCompanies.some((c) => j.company.toLowerCase().includes(c))) [status, reason] = ["skipped", "Excluded company"];
        else if (settings.excludeTitleKeywords.some((w) => wordMatch(j.title, w))) [status, reason] = ["skipped", "Excluded title keyword"];
        else if (minYears != null && minYears > settings.maxYearsRequired) [status, reason] = ["skipped", `Asks for ${minYears}+ years`];
        run(
          `INSERT OR IGNORE INTO jobs(platform, external_id, url, title, company, location, description, apply_type, status, reason)
           VALUES('shine', ?, ?, ?, ?, ?, ?, 'shine', ?, ?)`,
          id, url, j.title, j.company, j.location, j.description, status, reason,
        );
        if (status === "discovered") {
          added++;
          await onFound?.(id); // score now, and apply right away if it qualifies
        }
      } catch (e) {
        logEvent(`Could not read Shine job ${id}: ${(e as Error).message.split("\n")[0]}`, null, "warn");
      }
      await pause(800, 1600);
    }
    if (!fresh) kvSet(emptyKey, today);
  }
  return { added, checked };
}
