import type { BrowserContext, Page } from "playwright";
import { get, logEvent, run } from "../../lib/db";
import type { Search, Settings } from "../../lib/config";
import { pause } from "../browser";
import { ensureLoggedIn } from "./session";

function searchUrl(s: Search, settings: Settings, start: number) {
  const u = new URL("https://www.linkedin.com/jobs/search/");
  u.searchParams.set("keywords", s.keywords);
  if (s.location) u.searchParams.set("location", s.location);
  if (settings.easyApplyOnly) u.searchParams.set("f_AL", "true");
  const hours = settings.earlyApply.enabled ? settings.earlyApply.maxPostedHours : 24 * 14;
  u.searchParams.set("f_TPR", `r${Math.round(hours * 3600)}`);
  if (s.remoteOnly) u.searchParams.set("f_WT", "2");
  u.searchParams.set("sortBy", "DD");
  if (start) u.searchParams.set("start", String(start));
  return u.toString();
}

async function collectIds(page: Page): Promise<string[]> {
  // Scroll the result list so every card renders.
  for (let i = 0; i < 8; i++) {
    await page.evaluate(() => {
      const cards = document.querySelectorAll("[data-occludable-job-id], [data-job-id]");
      cards[cards.length - 1]?.scrollIntoView({ block: "end" });
    });
    await pause(500, 900);
  }
  return page.evaluate(() => {
    const ids = new Set<string>();
    document.querySelectorAll("[data-occludable-job-id], [data-job-id]").forEach((el) => {
      const id = el.getAttribute("data-occludable-job-id") || el.getAttribute("data-job-id");
      if (id && /^\d+$/.test(id)) ids.add(id);
    });
    document.querySelectorAll('a[href*="/jobs/view/"]').forEach((a) => {
      const m = (a as HTMLAnchorElement).href.match(/\/jobs\/view\/(\d+)/);
      if (m) ids.add(m[1]);
    });
    return [...ids];
  });
}

export function parsePostedHours(text: string): number | null {
  const m = text.match(/(\d+)\s+(minute|hour|day|week|month)s?\s+ago/i);
  if (!m) return /just now|moments ago/i.test(text) ? 0 : null;
  const n = Number(m[1]);
  const mult = { minute: 1 / 60, hour: 1, day: 24, week: 168, month: 720 }[m[2].toLowerCase() as "hour"];
  return n * mult;
}

export function parseApplicants(text: string): number | null {
  const over = text.match(/over\s+([\d,]+)\s+(applicants|people clicked apply)/i);
  if (over) return Number(over[1].replace(/,/g, "")) + 1;
  const m = text.match(/([\d,]+)\s+(applicants|people clicked apply)/i);
  return m ? Number(m[1].replace(/,/g, "")) : null;
}

/** Open a job page and pull its details. */
export async function readJob(page: Page, id: string) {
  await page.goto(`https://www.linkedin.com/jobs/view/${id}/`, { waitUntil: "domcontentloaded" });
  await page.locator("h1").first().waitFor({ timeout: 15000 }).catch(() => {});
  await pause(1200, 2200);
  // Expand "see more" on the description when present.
  await page.locator('button[aria-label*="see more" i], button:has-text("See more")').first().click({ timeout: 1500 }).catch(() => {});

  return page.evaluate(() => {
    const txt = (sel: string) => (document.querySelector(sel) as HTMLElement | null)?.innerText?.trim() ?? "";
    const title = txt(".job-details-jobs-unified-top-card__job-title h1") || txt("h1");
    const company =
      txt(".job-details-jobs-unified-top-card__company-name") ||
      (document.querySelector('main a[href*="/company/"]') as HTMLElement | null)?.innerText?.trim() || "";
    const topCard =
      txt(".job-details-jobs-unified-top-card__primary-description-container") ||
      txt(".job-details-jobs-unified-top-card__tertiary-description-container") ||
      txt(".jobs-unified-top-card") ||
      (document.querySelector("main") as HTMLElement | null)?.innerText?.slice(0, 1500) || "";
    let description = txt("#job-details") || txt(".jobs-description__content") || txt(".jobs-box__html-content");
    if (!description) {
      const main = (document.querySelector("main") as HTMLElement | null)?.innerText ?? "";
      const i = main.indexOf("About the job");
      description = i >= 0 ? main.slice(i, i + 15000) : main.slice(0, 15000);
    }
    const buttons = [...document.querySelectorAll("main button, main a")].map((b) => (b as HTMLElement).innerText.trim());
    const easy = buttons.some((t) => /^easy apply$/i.test(t) || /easy apply/i.test(t));
    const external = !easy && buttons.some((t) => /^apply$/i.test(t));
    const alreadyApplied = /Applied\s+\d+\s+\w+\s+ago|Application submitted/i.test(topCard + " " + buttons.join(" "));
    const location = topCard.split("·")[0]?.trim().slice(0, 120) ?? "";
    return { title, company, topCard, description, easy, external, alreadyApplied, location };
  });
}

/**
 * Runs the saved searches and stores new jobs. Returns how many new jobs were added.
 * Stops once `want` new jobs are found.
 */
export async function discoverLinkedIn(ctx: BrowserContext, settings: Settings, want: number): Promise<number> {
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  if (!(await ensureLoggedIn(page))) return 0;
  let added = 0;
  const excludedCompanies = settings.excludeCompanies.map((c) => c.toLowerCase());
  const excludedWords = settings.excludeTitleKeywords.map((w) => w.toLowerCase());

  for (const s of settings.searches) {
    for (let start = 0; start < 100 && added < want; start += 25) {
      await page.goto(searchUrl(s, settings, start), { waitUntil: "domcontentloaded" });
      await pause(2500, 4000);
      const ids = await collectIds(page);
      logEvent(`LinkedIn search "${s.keywords}" (${s.location}) page ${start / 25 + 1}: ${ids.length} results`);
      if (!ids.length) break;
      let freshOnPage = 0;
      for (const id of ids) {
        if (added >= want) break;
        if (get("SELECT 1 FROM jobs WHERE platform = 'linkedin' AND external_id = ?", id)) continue;
        freshOnPage++;
        try {
          const j = await readJob(page, id);
          const postedHours = parsePostedHours(j.topCard);
          const applicants = parseApplicants(j.topCard);
          let status = "discovered";
          let reason: string | null = null;
          if (j.alreadyApplied) [status, reason] = ["skipped", "Already applied"];
          else if (settings.easyApplyOnly && !j.easy) [status, reason] = ["skipped", "Not Easy Apply"];
          else if (excludedCompanies.some((c) => j.company.toLowerCase().includes(c))) [status, reason] = ["skipped", "Excluded company"];
          else if (excludedWords.some((w) => j.title.toLowerCase().includes(w))) [status, reason] = ["skipped", "Excluded title keyword"];
          else if (settings.earlyApply.enabled && applicants != null && applicants > settings.earlyApply.maxApplicants)
            [status, reason] = ["skipped", `Too many applicants (${applicants})`];
          run(
            `INSERT OR IGNORE INTO jobs(platform, external_id, url, title, company, location, description, posted_text, posted_hours, applicants, apply_type, status, reason)
             VALUES('linkedin', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            id, `https://www.linkedin.com/jobs/view/${id}/`, j.title, j.company, j.location, j.description,
            j.topCard.slice(0, 300), postedHours, applicants, j.easy ? "easy" : j.external ? "external" : "unknown", status, reason,
          );
          if (status === "discovered") added++;
        } catch (e) {
          logEvent(`Could not read job ${id}: ${(e as Error).message}`, null, "warn");
        }
        await pause(1500, 3500);
      }
      if (!freshOnPage && start > 0) break; // nothing new deeper in this search
    }
  }
  return added;
}
