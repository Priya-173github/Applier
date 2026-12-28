import type { Page } from "playwright";
import { get, kvGet, kvSet, logEvent, run } from "../../lib/db";
import { isTopCompany, type Settings } from "../../lib/config";
import { pause, screenshot } from "../browser";
import { requiredYears, wordMatch } from "../linkedin/discover";

const BASE = "https://www.naukri.com";
const RECOMMENDED = `${BASE}/mnjuser/recommendedjobs`;

/** Naukri sends you to its login page / layer when you're not logged in. */
export async function naukriLoginNeeded(page: Page): Promise<boolean> {
  if (/login\.naukri\.com|\/nlogin\//i.test(page.url())) return true;
  return page.locator('#login_Layer:visible, [class*="loginLayer" i]:visible, [class*="login-layer" i]:visible, form[name="login-form"]:visible')
    .first().isVisible().catch(() => false);
}

export async function raiseNaukriLogin(page: Page) {
  if (!get("SELECT 1 FROM action_items WHERE kind = 'login' AND status = 'open' AND question LIKE 'Naukri%'")) {
    run(
      "INSERT INTO action_items(kind, question, screenshot) VALUES('login', ?, ?)",
      "Naukri needs you to log in. Open a new tab in the agent's Chrome and log in at naukri.com (or stop the worker and run `npm run login -- naukri`).",
      await screenshot(page, "naukri-login"),
    );
  }
  logEvent("Naukri: not logged in, waiting for you", null, "warn");
}

/** Your recommended jobs, then one search per keyword with Naukri's experience filter (`experience=N`). */
function sources(settings: Settings) {
  const { experience, keywords } = settings.naukri;
  return [
    { label: "Naukri recommended", url: RECOMMENDED },
    ...keywords.map((k) => {
      const slug = k.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      return { label: `Naukri "${k}"`, url: `${BASE}/${slug}-jobs?experience=${experience}&jobAge=15` };
    }),
  ];
}

/** Job links: /job-listings-<slug>-<id>. */
const JOB_LINK = /\/job-listings-([a-z0-9-]+?)-(\d{9,})/g;

async function collectJobs(page: Page): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const grab = async () => {
    const html = await page.content().catch(() => "");
    for (const m of html.matchAll(JOB_LINK)) if (!found.has(m[2])) found.set(m[2], `${BASE}/job-listings-${m[1]}-${m[2]}`);
  };
  for (let i = 0; i < 4; i++) {
    await grab();
    await page.mouse.wheel(0, 2500).catch(() => {});
    await pause(500, 900);
  }
  await grab();
  return found;
}

/** "0 to 5 years" / "2-7 Yrs" -> minimum years, or null. */
export function naukriMinYears(text: string): number | null {
  const m = text.match(/\b(\d{1,2})\s*(?:to|-|–)\s*\d{1,2}\s*(?:yrs?|years?)\b/i);
  return m ? Number(m[1]) : null;
}

export async function readNaukriJob(page: Page, url: string) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.locator("h1").first().waitFor({ timeout: 15000 }).catch(() => {});
  await pause(800, 1400);
  return page.evaluate(() => {
    const body = document.body.innerText;
    const title = (document.querySelector("h1") as HTMLElement | null)?.innerText.trim() ?? "";
    // Tab title: "<Title> - <Location> - <Company> - 0 to 5 years of experience" (titles may contain " - ").
    const parts = document.title.split(" - ").map((x) => x.trim());
    const hasExp = /years? of experience/i.test(parts[parts.length - 1] ?? "");
    const experience = hasExp ? parts[parts.length - 1] : (body.match(/\b\d{1,2}\s*-\s*\d{1,2}\s*years?\b/i)?.[0] ?? "");
    const company = hasExp && parts.length >= 4 ? parts[parts.length - 2] : "";
    const location = hasExp && parts.length >= 4 ? parts[parts.length - 3] : "";
    const desc = (document.querySelector("[class*='job-desc']") as HTMLElement | null)?.innerText ?? body;
    const btnText = (sel: string) => ((document.querySelector(sel) as HTMLElement | null)?.innerText ?? "").trim();
    const labels = [...document.querySelectorAll("button")].map((b) => (b as HTMLElement).innerText.trim());
    const applied = /^applied$/i.test(btnText("#apply-button")) || !!document.querySelector("#already-applied") || labels.some((t) => /^applied$/i.test(t));
    const canApply = labels.some((t) => /^apply$/i.test(t));
    const external = !!document.querySelector("#company-site-button") || labels.some((t) => /apply on company site/i.test(t));
    const applicants = body.match(/Applicants:\s*([\d,]+)/)?.[1]?.replace(/,/g, "");
    const posted = body.match(/Posted:\s*([^\n]+)/)?.[1]?.trim() ?? "";
    const gone = !title || /no longer (available|accepting)|job (has )?(expired|been removed)|page not found/i.test(body.slice(0, 1500));
    return { title, company, location, experience, description: desc.slice(0, 15000), applied, canApply, external, gone,
      applicants: applicants ? Number(applicants) : null, posted };
  });
}

/** "3 days ago" / "Just now" / "1 week ago" -> hours. */
function postedHours(t: string): number | null {
  if (/just now|today|few hours|hour/i.test(t)) return 12;
  const m = t.match(/(\d+)\+?\s*(day|week|month)/i);
  if (!m) return null;
  return Number(m[1]) * ({ day: 24, week: 168, month: 720 } as Record<string, number>)[m[2].toLowerCase()];
}

export async function discoverNaukri(page: Page, settings: Settings, want: number, onFound?: (externalId: string) => Promise<void>): Promise<{ added: number; checked: number }> {
  let checked = 0, added = 0;
  const today = new Date().toLocaleDateString("en-CA");
  const exCompanies = settings.excludeCompanies.map((c) => c.toLowerCase());
  for (const src of sources(settings)) {
    if (checked >= want) break;
    const emptyKey = `naukri:empty:${src.label}`;
    if (kvGet<string>(emptyKey, "") === today) continue;
    await page.goto(src.url, { waitUntil: "domcontentloaded" }).catch(() => {});
    await pause(2500, 3500);
    const jobs = await collectJobs(page);
    logEvent(`${src.label}: ${jobs.size} jobs`);
    if (!jobs.size) {
      kvSet(emptyKey, today); // e.g. recommended jobs while logged out
      continue;
    }
    let fresh = 0;
    for (const [id, url] of jobs) {
      if (checked >= want) break;
      if (get("SELECT 1 FROM jobs WHERE platform = 'naukri' AND external_id = ?", id)) continue;
      fresh++;
      checked++;
      try {
        const j = await readNaukriJob(page, url);
        const minYears = naukriMinYears(j.experience) ?? requiredYears(j.description);
        const top = isTopCompany(j.company, settings);
        let status = "discovered";
        let reason: string | null = null;
        if (j.gone) [status, reason] = ["skipped", "Job no longer available"];
        else if (j.applied) [status, reason] = ["skipped", "Already applied"];
        else if (j.external && !j.canApply && !top && !settings.externalApply) [status, reason] = ["skipped", "Applies on company site"];
        else if (exCompanies.some((c) => j.company.toLowerCase().includes(c))) [status, reason] = ["skipped", "Excluded company"];
        else if (settings.excludeTitleKeywords.some((w) => wordMatch(j.title, w))) [status, reason] = ["skipped", "Excluded title keyword"];
        else if (settings.maxYearsRequired > 0 && minYears != null && minYears > settings.maxYearsRequired) [status, reason] = ["skipped", `Asks for ${minYears}+ years`];
        run(
          `INSERT OR IGNORE INTO jobs(platform, external_id, url, title, company, location, description, posted_text, posted_hours, applicants, apply_type, status, reason)
           VALUES('naukri', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id, url, j.title, j.company, j.location, j.description, j.posted, postedHours(j.posted), j.applicants,
          j.external && !j.canApply ? "external" : "naukri", status, reason,
        );
        if (status === "discovered") {
          added++;
          await onFound?.(id); // score now, and apply right away if it qualifies
        }
      } catch (e) {
        logEvent(`Could not read Naukri job ${id}: ${(e as Error).message.split("\n")[0]}`, null, "warn");
      }
      await pause(800, 1600);
    }
    if (!fresh) kvSet(emptyKey, today);
  }
  return { added, checked };
}
