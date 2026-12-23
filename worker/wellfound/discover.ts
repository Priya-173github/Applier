import type { Page } from "playwright";
import { get, kvGet, kvSet, logEvent, run } from "../../lib/db";
import type { Settings } from "../../lib/config";
import { pause, saveHtml, screenshot } from "../browser";
import { requiredYears, wordMatch } from "../linkedin/discover";

const BASE = "https://wellfound.com";

/** True when logged in and not stopped by a bot check. Otherwise raises an action item. */
export async function wellfoundReady(page: Page): Promise<boolean> {
  const url = page.url();
  const text = (await page.locator("body").innerText().catch(() => "")).slice(0, 3000);
  const login = /\/(login|signup|join)\b/.test(url);
  const check = /verify (you are|you're) (a )?human|captcha|unusual activity|access denied/i.test(text) ||
    (await page.locator('iframe[src*="captcha"]').count().catch(() => 0)) > 0;
  if (!login && !check) return true;
  const kind = login ? "login" : "captcha";
  if (!get("SELECT 1 FROM action_items WHERE kind = ? AND status = 'open' AND question LIKE 'Wellfound%'", kind)) {
    run(
      "INSERT INTO action_items(kind, question, screenshot) VALUES(?, ?, ?)",
      kind,
      login
        ? "Wellfound needs you to log in. Stop the worker, run `npm run login -- wellfound`, log in, close the window, start the worker again."
        : "Wellfound is showing a security check. Solve it in the agent's Chrome window, then mark this done.",
      await screenshot(page, `wellfound-${kind}`),
    );
  }
  logEvent(`Wellfound: ${login ? "not logged in" : "security check shown"}, waiting for you`, null, "warn");
  return false;
}

interface Source { label: string; url: string }

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/**
 * Sources: your Wellfound job feed (uses the filters saved on your Wellfound account), then a role
 * page for each of your search keywords.
 */
function sources(settings: Settings): Source[] {
  const roles = [...new Set(settings.searches.map((s) => s.keywords.trim()).filter(Boolean))];
  return [
    { label: "Wellfound job feed", url: `${BASE}/jobs` },
    ...roles.map((r) => ({ label: `Wellfound role "${r}"`, url: `${BASE}/role/${slug(r)}` })),
  ];
}

/** Job links look like /jobs/3012345-flutter-developer (sometimes under /company/<name>/jobs/...). */
const JOB_LINK = /\/jobs\/(\d{4,})-([a-z0-9-]+)/g;

async function collectJobs(page: Page): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const grab = async () => {
    const html = await page.content().catch(() => "");
    for (const m of html.matchAll(JOB_LINK)) if (!found.has(m[1])) found.set(m[1], `${BASE}/jobs/${m[1]}-${m[2]}`);
  };
  // The feed loads more as you scroll; stop when nothing new shows up twice in a row.
  let still = 0;
  for (let i = 0; i < 15 && still < 2; i++) {
    const before = found.size;
    await grab();
    await page.mouse.wheel(0, 2500).catch(() => {});
    await page.evaluate("window.scrollBy(0, 2500)").catch(() => {});
    await pause(800, 1400);
    still = found.size === before ? still + 1 : 0;
  }
  await grab();
  return found;
}

/** Salary text like "₹10L – ₹25L", "₹8,00,000 - ₹12,00,000" or "$60k – $90k": upper end in rupees, or null. */
export function maxSalaryInr(text: string): number | null {
  const m = text.match(/([₹$€£])\s?([\d.,]+)\s*([kKlLmM]|cr|lakh|lpa)?(?:\s*[–-]\s*[₹$€£]?\s?([\d.,]+)\s*([kKlLmM]|cr|lakh|lpa)?)?/i);
  if (!m) return null;
  const val = (num: string, unit?: string) => {
    let n = Number(num.replace(/,/g, ""));
    const u = (unit ?? "").toLowerCase();
    if (u === "k") n *= 1e3;
    else if (u === "l" || u === "lakh" || u === "lpa") n *= 1e5;
    else if (u === "m") n *= 1e6;
    else if (u === "cr") n *= 1e7;
    return n;
  };
  const top = m[4] ? val(m[4], m[5] ?? m[3]) : val(m[2], m[3]);
  const rate = { "₹": 1, $: 85, "€": 92, "£": 108 }[m[1] as "₹"] ?? 1;
  return Number.isFinite(top) && top > 0 ? Math.round(top * rate) : null;
}

/** "51-200 employees" -> 51, "5000+ employees" -> 5000, else null. */
export function companySizeMin(text: string): number | null {
  const m = text.match(/(\d[\d,]*)\s*(?:-|–|to)\s*\d[\d,]*\s*employees/i) ?? text.match(/(\d[\d,]*)\+\s*employees/i);
  return m ? Number(m[1].replace(/,/g, "")) : null;
}

/** Open a Wellfound job page and pull what we need. */
export async function readWellfoundJob(page: Page, url: string) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.locator("h1").first().waitFor({ timeout: 15000 }).catch(() => {});
  await pause(800, 1500);
  return page.evaluate(() => {
    const main = (document.querySelector("main") as HTMLElement | null) ?? document.body;
    const text = main.innerText;
    const rawTitle = (document.querySelector("h1") as HTMLElement | null)?.innerText.trim() ?? "";
    // Tab title is usually "<Title> at <Company> • Wellfound".
    const tab = document.title.replace(/\s*[•|–-]\s*Wellfound.*$/i, "");
    // "<Title> at <Company> • <City> • Remote ..." -> "<Company>"
    const company =
      (tab.includes(" at ") ? tab.split(" at ").pop()!.split(/\s+[•|]\s+/)[0].trim() : "") ||
      ((document.querySelector('a[href^="/company/"]') as HTMLElement | null)?.innerText.trim() ?? "");
    // Some headings read "<Title> at <Company>"; keep just the title.
    const title = company && rawTitle.toLowerCase().endsWith(` at ${company.toLowerCase()}`) ? rawTitle.slice(0, -(company.length + 4)).trim() : rawTitle;
    // "About the company" / "About <Company>" section: the text under that heading.
    let about = "";
    for (const h of Array.from(document.querySelectorAll("h1,h2,h3,h4,h5,strong"))) {
      const t = (h as HTMLElement).innerText.trim();
      if (/^about\b/i.test(t) && !/about the (job|role)/i.test(t)) {
        const box = h.closest("section, div")?.parentElement ?? h.parentElement;
        about = ((box as HTMLElement | null)?.innerText ?? "").slice(0, 4000);
        if (about.length > 80) break;
      }
    }
    // Ignore site navigation (Wellfound's menu has an "Applied" tab that lists your applications).
    const inNav = (el: Element) => !!el.closest("nav, header, [role='navigation'], [role='tablist'], aside");
    const controls = Array.from(document.querySelectorAll("button, a")).filter((b) => !inNav(b));
    const buttons = controls.map((b) => (b as HTMLElement).innerText.trim());
    // Applied = the job's own button turned into "Applied" (a button, not a link to /jobs/applied).
    const applied =
      controls.some((b) => b.tagName === "BUTTON" && /^applied$/i.test((b as HTMLElement).innerText.trim())) ||
      /you applied (to|for) this|you've applied|application sent/i.test(text);
    const canApply = buttons.some((t) => /^apply( now)?$/i.test(t));
    const external = buttons.some((t) => /apply on (company )?(site|website)|apply externally/i.test(t));
    const types = (text.match(/full[- ]time|part[- ]time|contract|internship|co-?founder/gi) ?? []).map((t) => t.toLowerCase().replace("-", " "));
    const gone = !rawTitle || /\b404\b|page not found|error found|job (has been |is )?(expired|closed|removed|deleted)|no longer (available|accepting)|this job is not available/i.test(rawTitle + " " + text.slice(0, 600));
    return { title, company, about, description: text.slice(0, 15000), applied, canApply, external, types: [...new Set(types)], gone };
  });
}

/** Finds new Wellfound jobs, applies your filters, stores them. Returns how many were added. */
export async function discoverWellfound(page: Page, settings: Settings, want: number, onFound?: (externalId: string) => Promise<void>): Promise<{ added: number; checked: number }> {
  // `want` = how many new jobs to read this turn (eligible or not).
  let checked = 0;
  const today = new Date().toLocaleDateString("en-CA");
  const f = settings.wellfound;
  const exCompanies = settings.excludeCompanies.map((c) => c.toLowerCase());
  let added = 0;

  for (const src of sources(settings)) {
    if (checked >= want) break;
    const emptyKey = `wellfound:empty:${src.label}`;
    if (kvGet<string>(emptyKey, "") === today) continue;
    await page.goto(src.url, { waitUntil: "domcontentloaded" }).catch(() => {});
    await pause(2000, 3000);
    if (!(await wellfoundReady(page))) return { added, checked };
    const jobs = await collectJobs(page);
    logEvent(`${src.label}: ${jobs.size} jobs`);
    if (!jobs.size) {
      kvSet(emptyKey, today);
      if (src.label === "Wellfound job feed")
        logEvent(`No Wellfound jobs recognised on ${page.url()} (screenshot ${await screenshot(page, "wf-no-jobs")}, page copy ${await saveHtml(page, "wf-no-jobs")})`, null, "warn");
      continue;
    }
    let fresh = 0;
    for (const [id, url] of jobs) {
      if (checked >= want) break;
      if (get("SELECT 1 FROM jobs WHERE platform = 'wellfound' AND external_id = ?", id)) continue;
      fresh++;
        checked++;
      try {
        const j = await readWellfoundJob(page, url);
        if (!(await wellfoundReady(page))) return { added, checked };
        const salaryTop = maxSalaryInr(j.description.slice(0, 3000));
        const size = companySizeMin(j.description);
        const years = requiredYears(j.description);
        let status = "discovered";
        let reason: string | null = null;
        if (j.gone) [status, reason] = ["skipped", "Job no longer available"];
        else if (j.applied) [status, reason] = ["skipped", "Already applied"];
        else if (j.external && !j.canApply) [status, reason] = ["skipped", "Applies on company site"];
        else if (j.types.length && !j.types.some((t) => f.jobTypes.some((w) => t.includes(w.toLowerCase().replace("-", " ")))))
          [status, reason] = ["skipped", `Job type: ${j.types.join(", ")}`];
        else if (salaryTop != null && salaryTop < f.minSalaryInr) [status, reason] = ["skipped", `Salary up to ₹${(salaryTop / 1e5).toFixed(1)}L`];
        else if (size != null && size < f.minCompanySize) [status, reason] = ["skipped", `Company size ${size}+`];
        else if (exCompanies.some((c) => j.company.toLowerCase().includes(c))) [status, reason] = ["skipped", "Excluded company"];
        else if (settings.excludeTitleKeywords.some((w) => wordMatch(j.title, w))) [status, reason] = ["skipped", "Excluded title keyword"];
        else if (settings.maxYearsRequired > 0 && (years ?? 0) > settings.maxYearsRequired) [status, reason] = ["skipped", `Asks for ${years}+ years`];
        run(
          `INSERT OR IGNORE INTO jobs(platform, external_id, url, title, company, location, description, apply_type, status, reason)
           VALUES('wellfound', ?, ?, ?, ?, '', ?, 'wellfound', ?, ?)`,
          id, url, j.title, j.company, `${j.description}\n\nAbout the company:\n${j.about}`, status, reason,
        );
        if (status === "discovered") {
          added++;
          await onFound?.(id); // score now, and apply right away if it qualifies
        }
      } catch (e) {
        logEvent(`Could not read Wellfound job ${id}: ${(e as Error).message.split("\n")[0]}`, null, "warn");
      }
      await pause(1000, 2000);
    }
    if (!fresh) kvSet(emptyKey, today); // everything here already seen today
  }
  return { added, checked };
}
