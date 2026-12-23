import type { Page } from "playwright";
import { get, kvGet, kvSet, logEvent, run } from "../../lib/db";
import type { Settings } from "../../lib/config";
import { pause, saveHtml, screenshot } from "../browser";
import { requiredYears, wordMatch } from "../linkedin/discover";

const BASE = "https://www.hirist.com";

/** True when not blocked. Hirist lists jobs without login, so login is only checked when applying. */
export async function hiristLoginNeeded(page: Page): Promise<boolean> {
  if (/\/login\b/.test(page.url())) return true;
  const dialog = page.locator('[role="dialog"]:visible').filter({ hasText: /login|sign in|register|otp/i }).first();
  return dialog.isVisible().catch(() => false);
}

export async function raiseHiristLogin(page: Page) {
  if (!get("SELECT 1 FROM action_items WHERE kind = 'login' AND status = 'open' AND question LIKE 'Hirist%'")) {
    run(
      "INSERT INTO action_items(kind, question, screenshot) VALUES('login', ?, ?)",
      "Hirist needs you to log in. Stop the worker, run `npm run login -- hirist`, log in, close the window, start the worker again.",
      await screenshot(page, "hirist-login"),
    );
  }
  logEvent("Hirist: not logged in, waiting for you", null, "warn");
}

/**
 * Listing pages: your job feed plus category/skill pages, all asking Hirist for your experience range
 * (`minexp`/`maxexp`, the same filter as Hirist's own "Experience" dropdown).
 */
function sources(settings: Settings) {
  const { minExp, maxExp, pages } = settings.hirist;
  return pages.map((p) => {
    const path = p.replace(/^\/+/, "");
    return { label: `Hirist ${path}`, url: `${BASE}/${path}${path.includes("?") ? "&" : "?"}minexp=${minExp}&maxexp=${maxExp}` };
  });
}

/** Job links: /j/<title-slug>-<id> (the slug often ends in the experience range, e.g. "-1-3-yrs"). */
const JOB_LINK = /\/j\/([a-z0-9-]+?)-(\d{5,})(?=[?"'#/]|$)/g;

async function collectJobs(page: Page): Promise<Map<string, { url: string; slug: string }>> {
  const found = new Map<string, { url: string; slug: string }>();
  const grab = async () => {
    const html = await page.content().catch(() => "");
    for (const m of html.matchAll(JOB_LINK)) if (!found.has(m[2])) found.set(m[2], { url: `${BASE}/j/${m[1]}-${m[2]}`, slug: m[1] });
  };
  let still = 0;
  for (let i = 0; i < 12 && still < 2; i++) {
    const before = found.size;
    await grab();
    await page.mouse.wheel(0, 2500).catch(() => {});
    await page.evaluate("window.scrollBy(0, 2500)").catch(() => {});
    // Some listings use a "Load more" button instead of infinite scroll.
    await page.getByRole("button", { name: /load more|show more|view more/i }).first().click({ timeout: 800 }).catch(() => {});
    await pause(700, 1200);
    still = found.size === before ? still + 1 : 0;
  }
  await grab();
  return found;
}

/** "1-3 yrs" / "1 - 3 Years" / slug "...-1-3-yrs" -> minimum years, or null. */
export function hiristMinYears(text: string): number | null {
  const m = text.match(/(\d{1,2})\s*(?:-|–|to)\s*\d{1,2}\s*(?:yrs?|years?)\b/i) ?? text.match(/(\d{1,2})-\d{1,2}-yrs\b/i);
  return m ? Number(m[1]) : null;
}

export async function readHiristJob(page: Page, url: string) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.locator("h1").first().waitFor({ timeout: 15000 }).catch(() => {});
  await pause(800, 1500);
  return page.evaluate(() => {
    const inNav = (el: Element) => !!el.closest("nav, header, footer, [role='navigation']");
    const main = (document.querySelector("main") as HTMLElement | null) ?? document.body;
    const text = main.innerText;
    const title = (document.querySelector("h1") as HTMLElement | null)?.innerText.trim() ?? "";
    const meta = (n: string) => (document.querySelector(`meta[property="${n}"], meta[name="${n}"]`) as HTMLMetaElement | null)?.content ?? "";
    // Company: a company link/label near the title, else from the page title ("<Title> - <Company> | hirist").
    const companyEl = Array.from(document.querySelectorAll('a[href*="/company/"], [class*="company" i], [data-testid*="company" i]'))
      .find((e) => !inNav(e) && (e as HTMLElement).innerText.trim().length > 1 && (e as HTMLElement).innerText.trim().length < 80) as HTMLElement | undefined;
    const tab = (meta("og:title") || document.title).replace(/\s*[|]\s*hirist.*$/i, "");
    const parts = tab.split(/\s+-\s+/);
    const company = companyEl?.innerText.trim().split("\n")[0] || (parts.length > 1 ? parts[parts.length - 1].replace(/\(\d.*$/, "").trim() : "");
    const controls = Array.from(document.querySelectorAll("button, a")).filter((b) => !inNav(b));
    const labels = controls.map((b) => (b as HTMLElement).innerText.trim());
    const applied = labels.some((t) => /^applied$|^already applied$/i.test(t)) || /you have (already )?applied/i.test(text);
    const canApply = labels.some((t) => /^(apply|apply now|easy apply)$/i.test(t));
    const external = labels.some((t) => /apply on (company )?(site|website)|company website/i.test(t));
    // Removed/expired jobs show Hirist's "404 Error Found" page instead of the job.
    const gone = !title || /\b404\b|page not found|error found|job (has been |is )?(expired|closed|removed|deleted)|no longer (available|accepting)|this job is not available/i.test(title + " " + company + " " + text.slice(0, 600));
    return { title, company, description: text.slice(0, 15000), applied, canApply, external, gone };
  });
}

export async function discoverHirist(page: Page, settings: Settings, want: number, onFound?: (externalId: string) => Promise<void>): Promise<{ added: number; checked: number }> {
  let checked = 0, added = 0;
  const today = new Date().toLocaleDateString("en-CA");
  const exCompanies = settings.excludeCompanies.map((c) => c.toLowerCase());
  for (const src of sources(settings)) {
    if (checked >= want) break;
    const emptyKey = `hirist:empty:${src.label}`;
    if (kvGet<string>(emptyKey, "") === today) continue;
    await page.goto(src.url, { waitUntil: "domcontentloaded" }).catch(() => {});
    await pause(2000, 3000);
    const jobs = await collectJobs(page);
    logEvent(`${src.label}: ${jobs.size} jobs`);
    if (!jobs.size) {
      kvSet(emptyKey, today);
      if (src.label.includes("jobfeed"))
        logEvent(`No Hirist jobs recognised on ${page.url()} (screenshot ${await screenshot(page, "hirist-no-jobs")}, page copy ${await saveHtml(page, "hirist-no-jobs")})`, null, "warn");
      continue;
    }
    let fresh = 0;
    for (const [id, { url, slug }] of jobs) {
      if (checked >= want) break;
      if (get("SELECT 1 FROM jobs WHERE platform = 'hirist' AND external_id = ?", id)) continue;
      fresh++;
      checked++;
      try {
        const j = await readHiristJob(page, url);
        const minYears = hiristMinYears(`${j.title} ${slug}`) ?? requiredYears(j.description);
        let status = "discovered";
        let reason: string | null = null;
        if (j.gone) [status, reason] = ["skipped", "Job no longer available"];
        else if (j.applied) [status, reason] = ["skipped", "Already applied"];
        else if (j.external && !j.canApply) [status, reason] = ["skipped", "Applies on company site"];
        else if (exCompanies.some((c) => j.company.toLowerCase().includes(c))) [status, reason] = ["skipped", "Excluded company"];
        else if (settings.excludeTitleKeywords.some((w) => wordMatch(j.title, w))) [status, reason] = ["skipped", "Excluded title keyword"];
        else if (minYears != null && minYears > settings.hirist.maxExp) [status, reason] = ["skipped", `Asks for ${minYears}+ years`];
        run(
          `INSERT OR IGNORE INTO jobs(platform, external_id, url, title, company, location, description, apply_type, status, reason)
           VALUES('hirist', ?, ?, ?, ?, '', ?, 'hirist', ?, ?)`,
          id, url, j.title, j.company, j.description, status, reason,
        );
        if (status === "discovered") {
          added++;
          await onFound?.(id); // score now, and apply right away if it qualifies
        }
      } catch (e) {
        logEvent(`Could not read Hirist job ${id}: ${(e as Error).message.split("\n")[0]}`, null, "warn");
      }
      await pause(800, 1600);
    }
    if (!fresh) kvSet(emptyKey, today);
  }
  return { added, checked };
}
