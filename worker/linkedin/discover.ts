import type { Page } from "playwright";
import { get, kvGet, kvSet, logEvent, run } from "../../lib/db";
import { isTopCompany, type Search, type Settings } from "../../lib/config";
import { pause, saveHtml, screenshot } from "../browser";
import { ensureLoggedIn } from "./session";

interface Source {
  label: string;
  url: (start: number) => string;
}

/**
 * LinkedIn's AI job search (jobs/search-results) ignores the `location` URL parameter and keeps the
 * last location used, so the location goes into the query text ("Flutter Developer jobs in Pune").
 */
function searchSource(s: Search, settings: Settings): Source {
  const text = [s.keywords, s.location ? `jobs in ${s.location}` : "", s.remoteOnly ? "remote" : ""].filter(Boolean).join(" ");
  return {
    label: `search "${s.keywords}"${s.location ? ` (${s.location})` : ""}`,
    url: (start) => {
      const u = new URL("https://www.linkedin.com/jobs/search/");
      u.searchParams.set("keywords", text);
      if (s.location) u.searchParams.set("location", s.location);
      if (settings.easyApplyOnly && !settings.externalApply) u.searchParams.set("f_AL", "true");
      if (settings.entryLevelOnly) u.searchParams.set("f_E", "2,3"); // Entry level, Associate
      const hours = settings.earlyApply.enabled ? settings.earlyApply.maxPostedHours : 24 * 14;
      u.searchParams.set("f_TPR", `r${Math.round(hours * 3600)}`);
      if (s.remoteOnly) u.searchParams.set("f_WT", "2");
      u.searchParams.set("sortBy", "DD");
      if (start) u.searchParams.set("start", String(start));
      return u.toString();
    },
  };
}

/** One search per Top company: their developer/engineer jobs, Easy Apply or not (most big companies
 *  apply on their own site; those go to Action needed with the link). */
function topCompanySource(company: string, settings: Settings): Source {
  const location = settings.searches[0]?.location || "India";
  return {
    label: `top company "${company}"`,
    url: (start) => {
      const u = new URL("https://www.linkedin.com/jobs/search/");
      u.searchParams.set("keywords", `${company} software engineer OR developer jobs in ${location}`);
      u.searchParams.set("location", location);
      if (settings.entryLevelOnly) u.searchParams.set("f_E", "2,3");
      u.searchParams.set("f_TPR", `r${14 * 24 * 3600}`);
      u.searchParams.set("sortBy", "DD");
      if (start) u.searchParams.set("start", String(start));
      return u.toString();
    },
  };
}

/** LinkedIn's own broad feeds: the most general starting point. */
const GENERAL_FEEDS: Source[] = [
  { label: "Recommended for you", url: (start) => `https://www.linkedin.com/jobs/collections/recommended/${start ? `?start=${start}` : ""}` },
  { label: "Easy Apply jobs", url: (start) => `https://www.linkedin.com/jobs/collections/easy-apply/${start ? `?start=${start}` : ""}` },
];

const ID_PATTERNS = [
  /jobs\/view\/(\d{8,})/g,
  /currentJobId=(\d{8,})/g,
  /jobPosting(?:Card)?[:(,]+(\d{8,})/g,
  /urn:li:job[A-Za-z]*:(\d{8,})/g,
  /"jobId"\s*:\s*"?(\d{8,})/g,
];

/** Pull job ids out of any text: page source, JSON or LinkedIn's streamed page data. */
export function idsInText(text: string): string[] {
  const ids = new Set<string>();
  const clean = text.replace(/%3A/gi, ":").replace(/\\u002F/gi, "/").replace(/\\"/g, '"');
  for (const p of ID_PATTERNS) for (const m of clean.matchAll(p)) ids.add(m[1]);
  return [...ids];
}

/**
 * Collects the job ids LinkedIn sends to the page in the background (its job list loads as data,
 * not always as cards with ids). Call before navigating; read `ids` after the page has loaded.
 */
export function watchJobData(page: Page) {
  const ids = new Set<string>();
  const onResponse = async (res: import("playwright").Response) => {
    const url = res.url();
    if (!/linkedin\.com/.test(url) || !/voyager|graphql|jobs|search|rsc|flagship/i.test(url)) return;
    const type = res.headers()["content-type"] ?? "";
    if (!/json|text|x-component|octet/i.test(type)) return;
    const body = await res.text().catch(() => "");
    if (body.length < 4_000_000) for (const id of idsInText(body)) ids.add(id);
  };
  page.on("response", onResponse);
  return { ids, stop: () => page.off("response", onResponse) };
}

export async function collectIds(page: Page): Promise<string[]> {
  // Scroll every scrollable list (the job list is its own scroll box) and the window, so lazy cards render.
  for (let i = 0; i < 10; i++) {
    await page.evaluate(`(() => {
      document.querySelectorAll('*').forEach((el) => {
        const st = getComputedStyle(el);
        if (/(auto|scroll)/.test(st.overflowY) && el.scrollHeight > el.clientHeight + 40) el.scrollTop += 700;
      });
      window.scrollBy(0, 700);
    })()`);
    await pause(450, 850);
  }
  // Job ids appear in different places depending on LinkedIn's layout: data attributes, links, URNs.
  // String.raw keeps the regex backslashes intact (a plain template string would strip them).
  const fromDom = (await page.evaluate(String.raw`(() => {
    const ids = new Set();
    const pats = [/\/jobs\/view\/(\d{6,})/, /currentJobId=(\d{6,})/, /jobPosting[:(]+(\d{6,})/, /fsd_jobPosting:(\d{6,})/, /urn:li:job[A-Za-z]*:(\d{6,})/];
    document.querySelectorAll('[data-occludable-job-id],[data-job-id]').forEach((e) => {
      const v = e.getAttribute('data-occludable-job-id') || e.getAttribute('data-job-id');
      if (v && /^\d{6,}$/.test(v)) ids.add(v);
    });
    document.querySelectorAll('a[href], [componentkey], [data-entity-urn], [data-urn]').forEach((e) => {
      for (const attr of ['href', 'componentkey', 'data-entity-urn', 'data-urn']) {
        const v = e.getAttribute(attr);
        if (!v) continue;
        for (const p of pats) { const m = v.match(p); if (m) ids.add(m[1]); }
      }
    });
    return [...ids];
  })()`)) as string[];
  // Also scan the full page source: LinkedIn embeds the result list as data inside the page.
  const source = await page.content().catch(() => "");
  return [...new Set([...fromDom, ...idsInText(source)])];
}

const YEARS = String.raw`(\d{1,2})\s*(?:\+|plus)?\s*(?:(?:-|–|to)\s*\d{1,2}\s*\+?\s*)?(?:years?|yrs?)`;
const YEARS_RE = [
  new RegExp(YEARS + String.raw`[^.\n]{0,60}?(?:experience|exp\b)`, "gi"),
  new RegExp(String.raw`(?:experience|exp\b)[^.\n]{0,40}?` + YEARS, "gi"),
  new RegExp(String.raw`(?:minimum|at least|min\.?)\s*(?:of\s*)?` + YEARS, "gi"),
];

/** Lowest experience requirement stated in a job description ("3-5 years of experience" -> 3), or null. */
export function requiredYears(text: string): number | null {
  const found: number[] = [];
  for (const re of YEARS_RE) for (const m of text.matchAll(re)) {
    const n = Number(m[1]);
    if (n > 0 && n <= 20) found.push(n);
  }
  return found.length ? Math.min(...found) : null;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whole-word match, so "lead" doesn't hit "leading" and "sr" doesn't hit "src". */
export const wordMatch = (text: string, word: string) =>
  new RegExp(String.raw`(^|[^a-z0-9])` + escapeRe(word) + String.raw`($|[^a-z0-9])`, "i").test(text);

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
    // Tab title is "Job title | Company | LinkedIn" on every layout; use it when the page markup changes.
    const tabParts = document.title.replace(/^\(\d+\)\s*/, "").split(" | ");
    const title =
      txt(".job-details-jobs-unified-top-card__job-title h1") || txt("h1") ||
      (tabParts.length >= 3 ? tabParts[0].trim() : "");
    const company =
      txt(".job-details-jobs-unified-top-card__company-name") ||
      (tabParts.length >= 3 ? tabParts[1].trim() : "") ||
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
    // Only this job's own button counts: its text is exactly "Easy Apply" / "Apply". The "More jobs" cards
    // further down also say "Easy Apply", but inside longer text (title, company...).
    const easy = !!document.querySelector('main [aria-label^="Easy Apply to" i]') || buttons.some((t) => /^easy apply$/i.test(t.replace(/\s+/g, " ")));
    const external = !easy && (!!document.querySelector('main [aria-label="Apply on company website" i]') || buttons.some((t) => /^apply$/i.test(t)));
    const alreadyApplied = /Applied\s+\d+\s+\w+\s+ago|Application submitted/i.test(topCard + " " + buttons.join(" "));
    const location = topCard.split("·")[0]?.trim().slice(0, 120) ?? "";
    // Signs that someone is actually reading applications.
    const mainText = (document.querySelector("main") as HTMLElement | null)?.innerText ?? "";
    const signals = [
      /meet the hiring team|job poster/i.test(mainText) ? "hiring team" : "",
      /actively (reviewing applicants|recruiting|hiring)/i.test(mainText) ? "actively reviewing" : "",
    ].filter(Boolean).join(", ");
    return { title, company, topCard, description, easy, external, alreadyApplied, location, signals };
  });
}

/**
 * Runs the saved searches and stores new jobs. Returns how many new jobs were added.
 * Stops once `want` new jobs are found.
 */
export async function discoverLinkedIn(page: Page, settings: Settings, want: number, onFound?: (externalId: string) => Promise<void>): Promise<{ added: number; checked: number }> {
  // `want` = how many new jobs to read this turn (eligible or not).
  let checked = 0;
  if (!(await ensureLoggedIn(page))) return { added: 0, checked: 0 };
  let added = 0;
  const excludedCompanies = settings.excludeCompanies.map((c) => c.toLowerCase());
  const excludedWords = settings.excludeTitleKeywords.map((w) => w.toLowerCase());

  const sources = [
    ...(settings.topCompanies ?? []).map((c) => topCompanySource(c, settings)),
    ...(settings.generalFeeds ? GENERAL_FEEDS : []),
    ...settings.searches.map((x) => searchSource(x, settings)),
  ];
  const today = new Date().toLocaleDateString("en-CA");
  // Continue where the last round stopped (same day), so pages already read aren't loaded again.
  const cursor = kvGet<{ date: string; label: string; start: number } | null>("linkedin:cursor", null);
  let first = 0, firstStart = 0;
  if (cursor?.date === today) {
    const i = sources.findIndex((x) => x.label === cursor.label);
    if (i >= 0) [first, firstStart] = [i, cursor.start];
  }
  const ordered = [...sources.slice(first), ...sources.slice(0, first)];
  for (const [n, src] of ordered.entries()) {
    if (checked >= want) return { added, checked };
    const emptyKey = `linkedin:empty:${src.label}`;
    if (kvGet<string>(emptyKey, "") === today) continue; // LinkedIn already said "no jobs" here today
    for (let start = n === 0 ? firstStart : 0; start < 100 && checked < want; start += 25) {
      kvSet("linkedin:cursor", { date: today, label: src.label, start });
      const data = watchJobData(page);
      await page.goto(src.url(start), { waitUntil: "domcontentloaded" });
      await pause(3000, 4500);
      if (!(await ensureLoggedIn(page))) { data.stop(); return { added, checked }; }
      const domIds = await collectIds(page);
      await pause(800, 1200);
      data.stop();
      const ids = [...new Set([...domIds, ...data.ids])];
      logEvent(`LinkedIn ${src.label} page ${start / 25 + 1}: ${ids.length} jobs`);
      if (!ids.length) {
        const noJobs = await page.getByText(/no matching jobs found/i).first().isVisible().catch(() => false);
        if (noJobs) {
          if (start === 0) {
            kvSet(emptyKey, today);
            logEvent(`LinkedIn shows no jobs in ${src.label} today; skipping it until tomorrow`);
          }
          break;
        }
        if (start === 0) logEvent(`No job cards recognised on ${page.url()} (screenshot ${await screenshot(page, "no-cards")})`, null, "warn");
        break;
      }
      // The new AI search page shows ~25 cards; finding only 1-2 ids means the card markup changed.
      if (start === 0 && ids.length <= 2 && kvGet<string>("linkedin:htmlDump", "") !== today) {
        kvSet("linkedin:htmlDump", today);
        logEvent(`Only ${ids.length} job id(s) found on ${src.label}; saved page copy ${await saveHtml(page, "few-cards")} for diagnosis`, null, "warn");
      }
      let freshOnPage = 0;
      for (const id of ids) {
        if (checked >= want) break;
        if (get("SELECT 1 FROM jobs WHERE platform = 'linkedin' AND external_id = ?", id)) continue;
        freshOnPage++;
        checked++;
        try {
          const j = await readJob(page, id);
          const postedHours = parsePostedHours(j.topCard);
          const applicants = parseApplicants(j.topCard);
          let status = "discovered";
          let reason: string | null = null;
          const top = isTopCompany(j.company, settings);
          if (j.alreadyApplied) [status, reason] = ["skipped", "Already applied"];
          else if (settings.easyApplyOnly && !j.easy && !top && !(settings.externalApply && j.external)) [status, reason] = ["skipped", "Not Easy Apply"];
          else if (excludedCompanies.some((c) => j.company.toLowerCase().includes(c))) [status, reason] = ["skipped", "Excluded company"];
          else if (excludedWords.some((w) => wordMatch(j.title, w)))
            [status, reason] = ["skipped", `Excluded title keyword (${excludedWords.find((w) => wordMatch(j.title, w))})`];
          else if (settings.maxYearsRequired > 0 && (requiredYears(j.description) ?? 0) > settings.maxYearsRequired)
            [status, reason] = ["skipped", `Asks for ${requiredYears(j.description)}+ years`];
          else if (settings.earlyApply.enabled && applicants != null && applicants > settings.earlyApply.maxApplicants && !top)
            [status, reason] = ["skipped", `Too many applicants (${applicants})`];
          run(
            `INSERT OR IGNORE INTO jobs(platform, external_id, url, title, company, location, description, posted_text, posted_hours, applicants, apply_type, status, reason, signals)
             VALUES('linkedin', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            id, `https://www.linkedin.com/jobs/view/${id}/`, j.title, j.company, j.location, j.description,
            j.topCard.slice(0, 300), postedHours, applicants, j.easy ? "easy" : j.external ? "external" : "unknown", status, reason, j.signals || null,
          );
          if (status === "discovered") {
            added++;
            await onFound?.(id); // score now, and apply right away if it qualifies
          }
        } catch (e) {
          logEvent(`Could not read job ${id}: ${(e as Error).message}`, null, "warn");
        }
        await pause(1500, 3500);
      }
      if (!freshOnPage && start > 0) break; // nothing new deeper in this search
    }
  }
  if (checked < want) kvSet("linkedin:cursor", null); // went through every search: start over next round
  return { added, checked };
}
