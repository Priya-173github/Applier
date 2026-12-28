"use server";
import fs from "node:fs";
import path from "node:path";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { modelFor, pdfToText } from "./llm";
import { DATA_DIR, all, get, run } from "./db";
import { getProfile, getSettings, saveProfile, saveSettings, type Platform, type Search } from "./config";
import { saveAnswer } from "./answers";
import { startWorker, stopWorker } from "./workerProc";

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const num = (f: FormData, k: string, d = 0) => (Number.isFinite(Number(f.get(k))) && f.get(k) !== "" ? Number(f.get(k)) : d);
const list = (f: FormData, k: string) => str(f, k).split(/[\n,]/).map((x) => x.trim()).filter(Boolean);

// ---------- Worker control ----------

export async function setPaused(paused: boolean) {
  saveSettings({ paused });
  revalidatePath("/");
}

/** "Start applying": un-pause, and launch the worker if it isn't running. */
export async function startApplying() {
  saveSettings({ paused: false });
  startWorker();
  await new Promise((r) => setTimeout(r, 1500));
  revalidatePath("/");
}

/** "Stop": ends the worker process and closes the agent's Chrome. */
export async function stopApplying() {
  stopWorker();
  await new Promise((r) => setTimeout(r, 1500));
  revalidatePath("/");
}

// ---------- Action needed ----------

/** Re-queue a job once none of its questions are open any more. */
function requeueIfClear(jobId: number | null) {
  if (!jobId) return;
  const open = get<{ n: number }>("SELECT COUNT(*) n FROM action_items WHERE job_id = ? AND status = 'open'", jobId)?.n ?? 0;
  if (open === 0) run("UPDATE jobs SET status = 'queued', reason = 'Answers added; retrying', updated_at = datetime('now') WHERE id = ? AND status = 'action_needed'", jobId);
}

export async function answerAction(form: FormData) {
  const id = num(form, "id");
  const item = get<{ id: number; job_id: number | null; question: string; kind: string }>("SELECT * FROM action_items WHERE id = ?", id);
  if (!item) return;
  const answer = str(form, "answer");
  if (item.kind === "question") {
    if (!answer) return;
    saveAnswer(item.question, answer);
    // The same question may be open for other jobs: answer them all.
    run("UPDATE action_items SET status = 'resolved', answer = ? WHERE status = 'open' AND kind = 'question' AND lower(question) = lower(?)", answer, item.question);
    const jobs = all<{ job_id: number }>("SELECT DISTINCT job_id FROM action_items WHERE lower(question) = lower(?) AND job_id IS NOT NULL", item.question);
    jobs.forEach((j) => requeueIfClear(j.job_id));
  } else if (item.kind === "manual") {
    // You applied yourself on the company site.
    run("UPDATE action_items SET status = 'resolved', answer = 'applied' WHERE id = ?", id);
    if (item.job_id) run("UPDATE jobs SET status = 'applied', reason = 'Applied on the company site', applied_at = datetime('now'), updated_at = datetime('now') WHERE id = ?", item.job_id);
  } else {
    run("UPDATE action_items SET status = 'resolved', answer = ? WHERE id = ?", answer || "done", id);
    requeueIfClear(item.job_id);
  }
  revalidatePath("/actions-needed");
}

export async function skipAction(form: FormData) {
  const id = num(form, "id");
  const item = get<{ job_id: number | null }>("SELECT job_id FROM action_items WHERE id = ?", id);
  run("UPDATE action_items SET status = 'dismissed' WHERE id = ?", id);
  if (item?.job_id && str(form, "skipJob")) {
    run("UPDATE action_items SET status = 'dismissed' WHERE job_id = ? AND status = 'open'", item.job_id);
    run("UPDATE jobs SET status = 'skipped', reason = 'Skipped by you' WHERE id = ?", item.job_id);
  }
  revalidatePath("/actions-needed");
}

// ---------- Answer bank ----------

export async function upsertAnswer(form: FormData) {
  const q = str(form, "question"), a = str(form, "answer");
  const id = num(form, "id");
  if (!q || !a) return;
  if (id) run("DELETE FROM answers WHERE id = ?", id);
  saveAnswer(q, a);
  revalidatePath("/answers");
}

export async function deleteAnswer(form: FormData) {
  run("DELETE FROM answers WHERE id = ?", num(form, "id"));
  revalidatePath("/answers");
}

// ---------- Jobs ----------

export async function setJobStatus(form: FormData) {
  const id = num(form, "id");
  const status = str(form, "status");
  if (!["queued", "skipped", "rejected", "interview", "applied"].includes(status)) return;
  run("UPDATE jobs SET status = ?, reason = ?, updated_at = datetime('now') WHERE id = ?", status, "Set by you", id);
  revalidatePath(`/jobs/${id}`);
  revalidatePath("/jobs");
}

// ---------- Settings ----------

export async function updateSettings(form: FormData) {
  const searches: Search[] = str(form, "searches")
    .split("\n")
    .map((l) => l.split("|").map((x) => x.trim()))
    .filter((p) => p[0])
    .map(([keywords, location = "", remote = ""]) => ({ keywords, location, remoteOnly: /^(remote|yes|true)$/i.test(remote) }));
  const split = {} as Record<Platform, number>;
  for (const p of ["linkedin", "indeed", "hirist", "wellfound", "shine", "naukri"] as Platform[]) split[p] = Math.max(0, num(form, `target_${p}`));
  const cur = getSettings();
  saveSettings({
    siteTargets: split,
    enabledPlatforms: (["linkedin", "wellfound", "hirist", "shine", "naukri"] as const).filter((p) => form.get(`on_${p}`) === "on"),
    minScore: num(form, "minScore", cur.minScore),
    earlyApply: { enabled: form.get("earlyEnabled") === "on", maxPostedHours: num(form, "maxPostedHours", 72), maxApplicants: num(form, "maxApplicants", 100) },
    easyApplyOnly: form.get("easyApplyOnly") === "on",
    externalApply: form.get("externalApply") === "on",
    accountEmail: str(form, "accountEmail") || cur.accountEmail,
    generalFeeds: form.get("generalFeeds") === "on",
    searches,
    excludeCompanies: list(form, "excludeCompanies"),
    topCompanies: list(form, "topCompanies"),
    topCompanyBonus: num(form, "topCompanyBonus", 10),
    excludeTitleKeywords: list(form, "excludeTitleKeywords"),
    entryLevelOnly: form.get("entryLevelOnly") === "on",
    maxYearsRequired: Math.max(0, num(form, "maxYearsRequired", 3)),
    fastMode: form.get("fastMode") === "on",
    naukri: {
      experience: Math.max(0, num(form, "nkExp", cur.naukri?.experience ?? 2)),
      keywords: list(form, "nkKeywords").length ? list(form, "nkKeywords") : (cur.naukri?.keywords ?? []),
    },
    shine: {
      fexp: Math.max(0, num(form, "shFexp", cur.shine?.fexp ?? 2)),
      keywords: list(form, "shKeywords").length ? list(form, "shKeywords") : (cur.shine?.keywords ?? []),
    },
    hirist: {
      minExp: Math.max(0, num(form, "hiMinExp", cur.hirist?.minExp ?? 1)),
      maxExp: Math.max(0, num(form, "hiMaxExp", cur.hirist?.maxExp ?? 3)),
      pages: list(form, "hiPages").length ? list(form, "hiPages") : cur.hirist.pages,
    },
    wellfound: {
      minSalaryInr: Math.max(0, num(form, "wfMinSalary", cur.wellfound?.minSalaryInr ?? 1_000_000)),
      jobTypes: (str(form, "wfJobTypes") || "full time, cofounder").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean),
      minCompanySize: Math.max(0, num(form, "wfMinSize", cur.wellfound?.minCompanySize ?? 51)),
    },
    delaySeconds: { min: num(form, "delayMin", 40), max: Math.max(num(form, "delayMin", 40) + 1, num(form, "delayMax", 110)) },
    headless: form.get("headless") === "on",
    scoringModel: str(form, "scoringModel") || cur.scoringModel,
    answerModel: str(form, "answerModel") || cur.answerModel,
  });
  revalidatePath("/settings");
  redirect("/settings?saved=1");
}

// ---------- Profile ----------

export async function updateProfile(form: FormData) {
  const keys = ["firstName", "lastName", "email", "phone", "phoneCountryCode", "city", "country", "linkedinUrl", "githubUrl", "portfolioUrl",
    "currentTitle", "currentCompany", "currentCtc", "expectedCtc", "workAuthorization", "highestEducation", "facts", "resumeText"] as const;
  const p: Record<string, unknown> = {};
  for (const k of keys) p[k] = str(form, k);
  p.totalExperienceYears = num(form, "totalExperienceYears");
  p.noticePeriodDays = str(form, "noticePeriodDays") === "" ? null : num(form, "noticePeriodDays");
  p.willingToRelocate = str(form, "willingToRelocate");
  p.needsSponsorship = form.get("needsSponsorship") === "on";

  const file = form.get("resume");
  let note = "";
  if (file instanceof File && file.size > 0) {
    // Keep your file's own name: it's what recruiters see when the agent uploads it.
    const ext = path.extname(file.name).toLowerCase() || ".pdf";
    const base = path.basename(file.name, path.extname(file.name)).replace(/[^\w .-]+/g, "_").trim() || "resume";
    const dir = path.join(DATA_DIR, "resume");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, `${base}${ext}`);
    fs.writeFileSync(dest, Buffer.from(await file.arrayBuffer()));
    p.resumePath = dest;
    if (!String(p.resumeText) && ext === ".pdf") {
      try {
        p.resumeText = await pdfToText(modelFor("scoring", getSettings().scoringModel), fs.readFileSync(dest).toString("base64"));
      } catch (e) {
        note = `&err=${encodeURIComponent("Resume saved, but reading its text failed: " + (e as Error).message.slice(0, 150))}`;
      }
    }
  } else {
    p.resumePath = getProfile().resumePath;
  }
  saveProfile(p);
  revalidatePath("/profile");
  redirect(`/profile?saved=1${note}`);
}

// ---------- Site accounts (company career sites) ----------

export async function updateSiteAccount(form: FormData) {
  const id = num(form, "id");
  const email = str(form, "email");
  const password = String(form.get("password") ?? ""); // kept exactly as typed
  if (!id || !email || !password) return;
  // A password you typed in is taken as correct: the agent tries it next time.
  run("UPDATE site_accounts SET email = ?, password = ?, status = CASE WHEN status IN ('failed', 'exists') THEN 'active' ELSE status END, note = NULL, updated_at = datetime('now') WHERE id = ?",
    email, password, id);
  revalidatePath("/accounts");
}

export async function deleteSiteAccount(form: FormData) {
  run("DELETE FROM site_accounts WHERE id = ?", num(form, "id"));
  revalidatePath("/accounts");
}
