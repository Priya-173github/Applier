/**
 * The agent loop. Keeps applying until today's target is met, inside your working hours.
 *   npm run worker
 */
import fs from "node:fs";
if (fs.existsSync(".env.local")) process.loadEnvFile(".env.local");
else if (fs.existsSync(".env")) process.loadEnvFile(".env");

import type { BrowserContext } from "playwright";
import { all, appliedToday, get, kvGet, kvSet, logEvent, run } from "../lib/db";
import { getProfile, getSettings, setWorkerStatus, type Platform, type Settings } from "../lib/config";
import { modelFor, scoreJob } from "../lib/llm";
import { openBrowser, rand, setFastMode, sleep } from "./browser";
import { discoverLinkedIn } from "./linkedin/discover";
import { checkInbox, gmailConfigured } from "../lib/inbox";
import { easyApply } from "./linkedin/easyApply";
import { discoverWellfound } from "./wellfound/discover";
import { applyWellfound } from "./wellfound/apply";

/** Platforms with a working agent. Others in platformSplit are ignored until built. */
const BUILT: Platform[] = ["linkedin", "wellfound"];
const today = () => new Date().toLocaleDateString("en-CA");

function targetFor(platform: Platform, s: Settings) {
  const totalShare = BUILT.reduce((n, p) => n + (s.platformSplit[p] ?? 0), 0) || 1;
  return Math.round((s.dailyTarget * (s.platformSplit[platform] ?? 0)) / totalShare);
}

async function scorePending(s: Settings) {
  const profile = getProfile();
  const pending = all<{ id: number; title: string; company: string; location: string; description: string }>(
    "SELECT id, title, company, location, description FROM jobs WHERE status = 'discovered' ORDER BY id LIMIT 15",
  );
  // Score a few at once: the model calls are the slow part.
  const scoreOne = async (j: (typeof pending)[number]) => {
    try {
      const r = await scoreJob(modelFor("scoring", s.scoringModel), profile, j);
      const score = Math.round(r.score);
      const ok = score >= s.minScore;
      run(
        "UPDATE jobs SET score = ?, score_json = ?, status = ?, reason = ?, updated_at = datetime('now') WHERE id = ?",
        score, JSON.stringify(r), ok ? "queued" : "skipped", ok ? null : `Match ${score}% is below ${s.minScore}%`, j.id,
      );
      logEvent(`Scored ${score}% - ${j.title} @ ${j.company}${ok ? "" : " (skipped)"}`, j.id);
    } catch (e) {
      logEvent(`Scoring failed: ${(e as Error).message}`, j.id, "error");
      if (/api[_ ]key|authentication|credit|Gemini 40[13]|PERMISSION_DENIED/i.test((e as Error).message)) throw e;
    }
  };
  for (let i = 0; i < pending.length; i += 4) {
    const batch = pending.slice(i, i + 4);
    setWorkerStatus("scoring", batch.map((j) => `${j.title} @ ${j.company}`).join(", ").slice(0, 200));
    await Promise.all(batch.map(scoreOne));
  }
}

function nextJob(platform: Platform) {
  // Higher score first, boosted for fresh postings with few applicants ("early apply").
  return get<{ id: number; external_id: string; url: string; title: string; company: string; attempts: number }>(
    `SELECT id, external_id, url, title, company, attempts FROM jobs
      WHERE platform = ? AND status = 'queued'
      ORDER BY score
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

let ctx: BrowserContext | null = null;
async function browser(s: Settings) {
  if (!ctx) {
    ctx = await openBrowser(s.headless);
    ctx.on("close", () => (ctx = null));
  }
  return ctx;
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

async function tick(): Promise<number> {
  await maybeCheckInbox(); // runs even when paused, every 15 min
  const s = getSettings();
  setFastMode(s.fastMode);
  if (s.paused) {
    setWorkerStatus("paused", "Paused from the panel");
    return 10_000;
  }
  const problem = setupProblem();
  if (problem) {
    setWorkerStatus("blocked", problem);
    return 20_000;
  }
  const hour = new Date().getHours();
  if (hour < s.workHours.start || hour >= s.workHours.end) {
    setWorkerStatus("sleeping", `Outside working hours (${s.workHours.start}:00-${s.workHours.end}:00)`);
    return 5 * 60_000;
  }

  // Pick the platform furthest behind its share of today's target (skip ones resting or limited).
  const open = BUILT.map((p) => ({ p, target: targetFor(p, s), done: appliedToday(p) }))
    .filter((x) => x.target > 0 && x.done < x.target && kvGet(`limit:${x.p}`, "") !== today() && kvGet(`rest:${x.p}`, 0) < Date.now())
    .sort((a, b) => a.done / a.target - b.done / b.target);
  if (!open.length) {
    const total = BUILT.reduce((n, p) => n + appliedToday(p), 0);
    const anyResting = BUILT.some((p) => targetFor(p, s) > 0 && appliedToday(p) < targetFor(p, s) && kvGet(`limit:${p}`, "") !== today());
    if (!anyResting) {
      setWorkerStatus("done", `Today's target reached: ${total}/${s.dailyTarget}`);
      return 5 * 60_000;
    }
    setWorkerStatus("idle", "No new matching jobs right now; searching again shortly");
    return (s.fastMode ? 1 : 5) * 60_000;
  }
  const { p: platform, target, done } = open[0];
  const name = platform === "wellfound" ? "Wellfound" : "LinkedIn";

  await scorePending(s);
  let job = nextJob(platform);
  if (!job) {
    setWorkerStatus("discovering", `Searching ${name} for new jobs`);
    const ctx = await browser(s);
    // Small batches: find a few jobs, apply, then find more (the first application starts sooner).
    const want = Math.min(8, Math.max(3, (target - done) * 2));
    const added = platform === "wellfound" ? await discoverWellfound(ctx, s, want) : await discoverLinkedIn(ctx, s, want);
    logEvent(`${name}: discovery found ${added} new job(s)`);
    await scorePending(s);
    job = nextJob(platform);
    if (!job) {
      // Let this platform rest; the other one gets a turn.
      const mins = s.fastMode ? 2 : 20;
      kvSet(`rest:${platform}`, Date.now() + mins * 60_000);
      setWorkerStatus("idle", `No new matching ${name} jobs; trying again in ${mins} min`);
      return 1000;
    }
  }

  setWorkerStatus("applying", `${name}: ${job.title} @ ${job.company} (${done}/${target} today)`);
  run("UPDATE jobs SET status = 'applying', attempts = attempts + 1, updated_at = datetime('now') WHERE id = ?", job.id);
  const page = (await browser(s)).pages()[0] ?? (await (await browser(s)).newPage());
  let result;
  try {
    result = platform === "wellfound" ? await applyWellfound(page, job) : await easyApply(page, job);
  } catch (e) {
    result = { status: "failed" as const, reason: (e as Error).message.split("\n")[0], answers: [] };
  }

  if (result.status === "limit_reached") {
    kvSet(`limit:${platform}`, today());
    run("UPDATE jobs SET status = 'queued' WHERE id = ?", job.id);
    logEvent(result.reason!, job.id, "warn");
    return 1000;
  }
  run(
    `UPDATE jobs SET status = ?, reason = ?, answers_json = ?, screenshot = COALESCE(?, screenshot),
       applied_at = CASE WHEN ? = 'applied' THEN datetime('now') ELSE applied_at END, updated_at = datetime('now') WHERE id = ?`,
    result.status, result.reason ?? null, JSON.stringify(result.answers), result.screenshot ?? null, result.status, job.id,
  );
  logEvent(`${name} ${result.status.toUpperCase()}: ${job.title} @ ${job.company}${result.reason ? ` - ${result.reason}` : ""}`, job.id,
    result.status === "failed" ? "warn" : "info");

  const wait = rand(s.delaySeconds.min, s.delaySeconds.max) * 1000;
  setWorkerStatus("sleeping", `Pausing ${Math.round(wait / 1000)}s before the next application`);
  return wait;
}

process.on("SIGINT", async () => {
  setWorkerStatus("idle", "Worker stopped");
  await ctx?.close().catch(() => {});
  process.exit(0);
});

// Jobs left mid-application by a crash go back in the queue.
run("UPDATE jobs SET status = 'queued' WHERE status = 'applying'");
logEvent("Worker started");
for (;;) {
  let wait = 30_000;
  try {
    wait = await tick();
  } catch (e) {
    const msg = (e as Error).message;
    logEvent(`Worker error: ${msg}`, null, "error");
    setWorkerStatus("blocked", msg.slice(0, 200));
    if (/Target page, context or browser has been closed/i.test(msg)) ctx = null;
    wait = 60_000;
  }
  // Wake early if settings change (e.g. un-paused from the phone).
  const before = JSON.stringify(getSettings());
  for (let t = 0; t < wait; t += 5000) {
    await sleep(Math.min(5000, wait - t));
    if (JSON.stringify(getSettings()) !== before) break;
  }
}
