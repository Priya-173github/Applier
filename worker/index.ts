/**
 * The agent loop. Keeps applying until today's target is met, whenever the worker is running.
 *   npm run worker
 */
import fs from "node:fs";
if (fs.existsSync(".env.local")) process.loadEnvFile(".env.local");
else if (fs.existsSync(".env")) process.loadEnvFile(".env");

import type { BrowserContext, Page } from "playwright";
import { all, appliedToday, companiesAppliedToday, companyKey, get, kvGet, kvSet, logEvent, run } from "../lib/db";
import { getProfile, getSettings, isTopCompany, setWorkerStatus, type Platform, type Settings } from "../lib/config";
import { modelFor, scoreJob } from "../lib/llm";
import { openBrowser, rand, saveHtml, screenshot, setFastMode, sleep } from "./browser";
import { discoverLinkedIn } from "./linkedin/discover";
import { checkInbox, gmailConfigured } from "../lib/inbox";
import { easyApply } from "./linkedin/easyApply";
import { discoverWellfound } from "./wellfound/discover";
import { applyWellfound } from "./wellfound/apply";
import { discoverHirist } from "./hirist/discover";
import { applyHirist } from "./hirist/apply";
import { discoverShine } from "./shine/discover";
import { applyShine } from "./shine/apply";
import { applyExternal, applyNaukriExternal } from "./external/apply";
import { discoverNaukri } from "./naukri/discover";
import { applyNaukri } from "./naukri/apply";

/** Platforms with a working agent. Others in siteTargets are ignored until built. */
const BUILT: Platform[] = ["linkedin", "wellfound", "hirist", "shine", "naukri"];
const isOn = (s: Settings, p: Platform) => (s.enabledPlatforms ?? BUILT).includes(p);
const today = () => new Date().toLocaleDateString("en-CA");

/** Jobs per day for this site, as set in Settings (0 when the site isn't ticked). */
function targetFor(platform: Platform, s: Settings) {
  return isOn(s, platform) ? (s.siteTargets[platform] ?? 0) : 0;
}

async function scorePending(s: Settings, platform: Platform) {
  const profile = getProfile();
  const pending = all<{ id: number; title: string; company: string; location: string; description: string }>(
    "SELECT id, title, company, location, description FROM jobs WHERE status = 'discovered' AND platform = ? ORDER BY id LIMIT 15",
    platform,
  );
  for (let i = 0; i < pending.length; i += 4) {
    const batch = pending.slice(i, i + 4);
    setWorkerStatus("scoring", batch.map((j) => `${j.title} @ ${j.company}`).join(", ").slice(0, 200), platform);
    await Promise.all(batch.map((j) => scoreOne(s, profile, j)));
  }
}

type PendingJob = { id: number; title: string; company: string; location: string; description: string };

/** Score one job; it becomes 'queued' (good enough to apply) or 'skipped'. Returns true when queued. */
/** Skip (without scoring or opening the form) a job at a company you already applied to today. */
function sameCompanyToday(j: { id: number; title: string; company: string }): boolean {
  const key = companyKey(j.company);
  if (!key || !companiesAppliedToday().has(key)) return false;
  run("UPDATE jobs SET status = 'skipped', reason = 'Already applied to this company today', updated_at = datetime('now') WHERE id = ?", j.id);
  logEvent(`Skipped ${j.title} @ ${j.company}: already applied to this company today`, j.id);
  return true;
}

async function scoreOne(s: Settings, profile: ReturnType<typeof getProfile>, j: PendingJob): Promise<boolean> {
    if (sameCompanyToday(j)) return false;
    try {
      const r = await scoreJob(modelFor("scoring", s.scoringModel), profile, j);
      const score = Math.round(r.score);
      // Top companies get a lower bar and go to the front of the queue; a visible recruiter / "actively
      // reviewing" also moves a job up.
      const top = isTopCompany(j.company, s);
      const min = top ? Math.max(0, s.minScore - (s.topCompanyBonus ?? 10)) : s.minScore;
      const ok = score >= min;
      const signals = get<{ signals: string | null }>("SELECT signals FROM jobs WHERE id = ?", j.id)?.signals ?? "";
      const priority = (top ? 1.3 : 1) * (/hiring team/.test(signals) ? 1.1 : 1) * (/actively/.test(signals) ? 1.1 : 1);
      run(
        "UPDATE jobs SET score = ?, score_json = ?, status = ?, reason = ?, priority = ?, updated_at = datetime('now') WHERE id = ?",
        score, JSON.stringify(r), ok ? "queued" : "skipped", ok ? null : `Match ${score}% is below ${min}%`, priority, j.id,
      );
      logEvent(`Scored ${score}% - ${j.title} @ ${j.company}${top ? " (top company)" : ""}${ok ? "" : " (skipped)"}`, j.id);
      return ok;
    } catch (e) {
      logEvent(`Scoring failed: ${(e as Error).message}`, j.id, "error");
      if (/api[_ ]key|authentication|credit|Gemini 40[13]|PERMISSION_DENIED/i.test((e as Error).message)) throw e;
      return false;
    }
}

function nextJob(platform: Platform) {
  // Higher score first, boosted for fresh postings with few applicants ("early apply").
  return get<{ id: number; external_id: string; url: string; title: string; company: string; attempts: number; apply_type: string | null }>(
    `SELECT id, external_id, url, title, company, attempts, apply_type FROM jobs
      WHERE platform = ? AND status = 'queued'
      ORDER BY score * priority
        * (CASE WHEN posted_hours IS NOT NULL AND posted_hours <= 24 THEN 1.15 ELSE 1 END)
        * (CASE WHEN applicants IS NOT NULL AND applicants <= 25 THEN 1.15 ELSE 1 END) DESC,
        id DESC
      LIMIT 1`,
    platform,
  );
}

function setupProblem(): string | null {
  const p = getProfile();
  if (!p.firstName || !p.email || !p.phone) return "Fill in your profile (name, email, phone) in the panel.";
  if (!p.resumeText.trim()) return "Paste your resume text in Profile (used for matching and answering).";
  if (!process.env.GEMINI_API_KEY && !process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN && !fs.existsSync(`${process.env.HOME}/.config/anthropic`))
    return "Set GEMINI_API_KEY or ANTHROPIC_API_KEY in .env.local.";
  return null;
}

let ctxPromise: Promise<BrowserContext> | null = null;
async function browser(s: Settings): Promise<BrowserContext> {
  // Both platform loops share one Chrome window; open it only once.
  if (!ctxPromise) {
    ctxPromise = openBrowser(s.headless).then((c) => {
      c.on("close", () => { ctxPromise = null; tabs.clear(); });
      return c;
    });
    ctxPromise.catch(() => { ctxPromise = null; });
  }
  return ctxPromise;
}

/** Each platform works in its own tab, so they run at the same time. */
const tabs = new Map<Platform, Page>();
async function tabFor(platform: Platform, s: Settings): Promise<Page> {
  const c = await browser(s);
  let page = tabs.get(platform);
  if (!page || page.isClosed()) {
    const used = new Set(tabs.values());
    page = c.pages().find((pg) => !used.has(pg) && !pg.isClosed()) ?? (await c.newPage());
    tabs.set(platform, page);
  }
  return page;
}

let lastInbox = 0;
async function maybeCheckInbox() {
  if (!gmailConfigured() || Date.now() - lastInbox < 15 * 60_000) return;
  lastInbox = Date.now();
  try {
    const n = await checkInbox();
    if (n) logEvent(`Inbox: read ${n} new job email(s)`);
  } catch (e) {
    logEvent(`Gmail check failed: ${(e as Error).message}`, null, "warn");
  }
}

async function tick(platform: Platform): Promise<number> {
  const name = { linkedin: "LinkedIn", wellfound: "Wellfound", hirist: "Hirist", indeed: "Indeed", shine: "Shine", naukri: "Naukri" }[platform];
  const status = (state: Parameters<typeof setWorkerStatus>[0], detail: string) => setWorkerStatus(state, `${name}: ${detail}`, platform);
  await maybeCheckInbox(); // runs even when paused, every 15 min
  const s = getSettings();
  setFastMode(s.fastMode);
  if (s.paused) {
    setWorkerStatus("paused", "Paused from the panel", platform);
    return 10_000;
  }
  const problem = setupProblem();
  if (problem) {
    setWorkerStatus("blocked", problem, platform);
    return 20_000;
  }
  const target = targetFor(platform, s);
  const done = appliedToday(platform);
  if (target <= 0) return 5 * 60_000; // not in today's platform split
  if (done >= target) {
    status("done", `today's target reached: ${done}/${target}`);
    return 5 * 60_000;
  }
  if (kvGet(`limit:${platform}`, "") === today()) {
    status("done", "the site's own daily apply limit was reached; resuming tomorrow");
    return 15 * 60_000;
  }

  const page = await tabFor(platform, s);
  const BATCH = 10;
  let applied = 0;
  let stop = false; // login needed / site limit / target reached / paused

  type QueuedJob = NonNullable<ReturnType<typeof nextJob>>;
  const applyOne = async (job: QueuedJob) => {
    if (sameCompanyToday(job)) return;
    const done = appliedToday(platform);
    if (done >= target || kvGet(`limit:${platform}`, "") === today() || getSettings().paused) { stop = true; return; }
    if (job.apply_type === "external" && !((platform === "linkedin" || platform === "naukri") && getSettings().externalApply)) {
      // A top company that applies on its own site: hand it to you with the link.
      run("INSERT INTO action_items(job_id, kind, question) VALUES(?, 'manual', ?)", job.id,
        `Top company: apply on ${job.company}'s own site. Open the job on LinkedIn and click Apply: ${job.url}`);
      run("UPDATE jobs SET status = 'action_needed', reason = 'Apply on the company site (top company)', updated_at = datetime('now') WHERE id = ?", job.id);
      logEvent(`Top company ${job.company}: ${job.title} applies on their own site; added to Action needed`, job.id);
      return;
    }
    status("applying", `${job.title} @ ${job.company} (${done}/${target} today)`);
    run("UPDATE jobs SET status = 'applying', attempts = attempts + 1, updated_at = datetime('now') WHERE id = ?", job.id);
    let result;
    try {
      result = platform === "linkedin" && job.apply_type === "external" ? await applyExternal(page, job)
        : platform === "naukri" && job.apply_type === "external" ? await applyNaukriExternal(page, job)
        : platform === "wellfound" ? await applyWellfound(page, job) : platform === "hirist" ? await applyHirist(page, job) : platform === "shine" ? await applyShine(page, job) : platform === "naukri" ? await applyNaukri(page, job) : await easyApply(page, job);
    } catch (e) {
      if (stopping || /Target page, context or browser has been closed/i.test((e as Error).message)) {
        // Stopped (or the tab was closed) mid-application: not the job's fault, try it again next time.
        run("UPDATE jobs SET status = 'queued', attempts = MAX(attempts - 1, 0) WHERE id = ?", job.id);
        throw e;
      }
      // Unexpected error: keep a screenshot and page copy so it can be diagnosed.
      const shot = await screenshot(page, `error-${job.id}`).catch(() => undefined);
      const html = await saveHtml(page, `error-${job.id}`).catch(() => "");
      logEvent(`${name} error on ${job.title}: ${(e as Error).message.split("\n")[0]} (page copy ${html})`, job.id, "warn");
      result = { status: "failed" as const, reason: (e as Error).message.split("\n")[0], answers: [], screenshot: shot };
    }
    if (result.status === "failed" && /login (or security check )?needed/i.test(result.reason ?? "")) {
      // Not the job's fault: put it back and pause this site until you've logged in.
      run("UPDATE jobs SET status = 'queued', attempts = attempts - 1 WHERE id = ?", job.id);
      kvSet(`rest:${platform}`, Date.now() + 10 * 60_000);
      status("blocked", "waiting for you to log in (see Action needed)");
      stop = true;
      return;
    }
    if (result.status === "limit_reached") {
      kvSet(`limit:${platform}`, today());
      run("UPDATE jobs SET status = 'queued' WHERE id = ?", job.id);
      logEvent(result.reason!, job.id, "warn");
      stop = true;
      return;
    }
    run(
      `UPDATE jobs SET status = ?, reason = ?, answers_json = ?, screenshot = COALESCE(?, screenshot),
         applied_at = CASE WHEN ? = 'applied' THEN datetime('now') ELSE applied_at END, updated_at = datetime('now') WHERE id = ?`,
      result.status, result.reason ?? null, JSON.stringify(result.answers), result.screenshot ?? null, result.status, job.id,
    );
    logEvent(`${name} ${result.status.toUpperCase()}: ${job.title} @ ${job.company}${result.reason ? ` - ${result.reason}` : ""}`, job.id,
      result.status === "failed" ? "warn" : "info");
    if (result.status === "applied") applied++;
    await sleep(rand(s.delaySeconds.min, s.delaySeconds.max) * 1000);
  };

  // 1. Jobs already waiting go first: leftovers not yet scored (e.g. a model call failed),
  //    then scored ones (e.g. retries after you answered a question).
  await scorePending(s, platform);

  for (let job = nextJob(platform); job && !stop && applied < BATCH; job = nextJob(platform)) await applyOne(job);
  if (stop) return 0;

  // 2. Read the next 10 new jobs. Each one is scored as soon as it's read, and applied to
  //    straight away if it meets your minimum score, before the next job is read.
  const profile = getProfile();
  const onFound = async (externalId: string) => {
    if (stop) return;
    const j = get<PendingJob>(
      "SELECT id, title, company, location, description FROM jobs WHERE platform = ? AND external_id = ? AND status = 'discovered'",
      platform, externalId,
    );
    if (!j) return;
    status("scoring", `${j.title} @ ${j.company}`);
    if (!(await scoreOne(s, profile, j))) return;
    const q = get<QueuedJob>("SELECT id, external_id, url, title, company, attempts, apply_type FROM jobs WHERE id = ? AND status = 'queued'", j.id);
    if (q) await applyOne(q);
  };
  status("discovering", `reading the next ${BATCH} jobs`);
  const { added, checked } =
    platform === "wellfound" ? await discoverWellfound(page, s, BATCH, onFound)
    : platform === "hirist" ? await discoverHirist(page, s, BATCH, onFound)
    : platform === "shine" ? await discoverShine(page, s, BATCH, onFound)
    : platform === "naukri" ? await discoverNaukri(page, s, BATCH, onFound)
    : await discoverLinkedIn(page, s, BATCH, onFound);
  logEvent(`${name}: read ${checked} new job(s), ${added} passed the filters, applied to ${applied}`);
  if (!checked) {
    // Nothing new left to read: rest this platform; the others keep going.
    const mins = s.fastMode ? 2 : 20;
    kvSet(`rest:${platform}`, Date.now() + mins * 60_000);
    status("idle", `no new jobs to read; checking again in ${mins} min`);
    return mins * 60_000;
  }
  return 0; // turn finished: hand over to the next platform
}

let stopping = false; // set by Stop: errors from the closing browser are expected then, not failures
async function shutdown() {
  stopping = true;
  for (const p of BUILT) setWorkerStatus("idle", "Worker stopped", p);
  setWorkerStatus("idle", "Worker stopped");
  if (kvGet("worker_pid", 0) === process.pid) kvSet("worker_pid", 0);
  if (ctxPromise) await (await ctxPromise.catch(() => null))?.close().catch(() => {});
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("exit", () => { if (kvGet("worker_pid", 0) === process.pid) kvSet("worker_pid", 0); });

// The panel's Start / Stop buttons find the worker by this PID.
{
  const other = kvGet("worker_pid", 0);
  let running = false;
  try { running = !!other && other !== process.pid && (process.kill(other, 0), true); } catch {}
  if (running) {
    console.error(`\nThe worker is already running (PID ${other}). Stop it from the panel first.\n`);
    process.exit(1);
  }
  kvSet("worker_pid", process.pid);
}

// Jobs left mid-application by a crash go back in the queue.
run("UPDATE jobs SET status = 'queued' WHERE status = 'applying'");
/** Runs one turn for a platform; returns how long that platform wants to wait (0 = ready again). */
async function turn(platform: Platform): Promise<number> {
  if (kvGet(`rest:${platform}`, 0) > Date.now()) return kvGet(`rest:${platform}`, 0) - Date.now();
  try {
    return await tick(platform);
  } catch (e) {
    const msg = (e as Error).message;
    if (stopping) return 60_000; // Stop was clicked mid-step: the browser closing under it is not an error
    if (/profile is already in use|Opening in existing browser session/i.test(msg)) {
      // Another worker (or `npm run login`) already has the agent's Chrome open.
      const tip = "Another worker or login window is already using the agent's Chrome. Run ONE worker: `npm run worker` runs every ticked site at the same time.";
      logEvent(tip, null, "error");
      setWorkerStatus("blocked", tip);
      console.error(`\n${tip}\n`);
      process.exit(1);
    }
    logEvent(`${platform} worker error: ${msg}`, null, "error");
    setWorkerStatus("blocked", `${platform}: ${msg.slice(0, 200)}`, platform);
    if (/Target page, context or browser has been closed/i.test(msg)) tabs.delete(platform);
    return 60_000;
  }
}

// `npm run worker -- linkedin` runs one platform only; no argument runs every ticked site
// AT THE SAME TIME, each in its own tab of the agent's Chrome with its own loop.
const only = process.argv.slice(2).filter((a): a is Platform => (BUILT as string[]).includes(a));
const platforms = only.length ? only : BUILT;
logEvent(`Worker started (${platforms.join(" + ")}, in parallel)`);
for (const p of platforms) setWorkerStatus("idle", "Starting…", p);

/** Waits up to `ms`, waking early if settings change (e.g. un-paused or a site ticked from the phone). */
async function waitFor(ms: number) {
  const before = JSON.stringify(getSettings());
  for (let t = 0; t < ms; t += 5000) {
    await sleep(Math.min(5000, ms - t));
    if (JSON.stringify(getSettings()) !== before) return;
  }
}

async function siteLoop(p: Platform) {
  for (;;) {
    // Unticked in Settings -> Apply on: this site idles (takes effect without a restart).
    if (!isOn(getSettings(), p)) {
      setWorkerStatus("idle", `${p}: off (not ticked in Settings)`, p);
      await waitFor(30_000);
      continue;
    }
    const wait = await turn(p);
    if (wait > 0) await waitFor(wait);
  }
}

await Promise.all(platforms.map((p, i) => sleep(i * 3000).then(() => siteLoop(p))));
