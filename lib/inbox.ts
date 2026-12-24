import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { all, get, kvGet, kvSet, logEvent, run } from "./db";
import { getSettings } from "./config";
import { classifyEmail, modelFor } from "./llm";

export const gmailConfigured = () => !!(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD);

/** Only emails that look job-related are read and sent to the AI. Everything else is ignored. */
const JOBBY_FROM = /linkedin|indeed|hirist|wellfound|shine|angel\.co|instahyre|naukri|workday|myworkday|greenhouse|lever\.co|ashby|smartrecruiters|icims|taleo|successfactors|zoho.?recruit|darwinbox|keka|freshteam|recruit|talent|careers|hiring|jobs?@|hr@/i;
const JOBBY_SUBJECT = /your application|application (was )?(sent|received|submitted)|thank(s| you) for (applying|your (application|interest))|applied (to|for)|interview|assessment|take.home|coding (test|challenge|round)|hackerrank|codility|unfortunately|not (be )?moving forward|next steps/i; // codes/OTPs only count when the sender is a job site (JOBBY_FROM)
const NOISE = /job alert|jobs you may be interested|recommended jobs|new jobs for you|is hiring|people also viewed|weekly digest|newsletter|webinar|\bupdate\b|pull request|\bPR\b|run failed/i;
/** Developer tools and other automated senders that are never about applications. */
const NOISE_FROM = /github|gitlab|bitbucket|atlassian|jira|slack|notion|vercel|render\.com|netlify|figma|google\.com|oracle|medium|substack|discord/i;

export function isJobEmail(from: string, subject: string) {
  const jobSender = JOBBY_FROM.test(from) && !NOISE_FROM.test(from);
  return (jobSender || (JOBBY_SUBJECT.test(subject) && !NOISE_FROM.test(from))) && !NOISE.test(subject);
}

function client() {
  return new ImapFlow({
    host: "imap.gmail.com",
    port: 993,
    secure: true,
    auth: { user: process.env.GMAIL_USER!, pass: process.env.GMAIL_APP_PASSWORD!.replace(/\s+/g, "") },
    logger: false,
  });
}

const norm = (s: string) => s.toLowerCase().replace(/\b(pvt|private|ltd|limited|inc|llc|technologies|technology|solutions|india)\b/g, "").replace(/[^a-z0-9]+/g, " ").trim();

function matchJob(company: string, title: string): number | null {
  if (!company) return null;
  const c = norm(company);
  if (!c) return null;
  const jobs = all<{ id: number; company: string; title: string }>(
    "SELECT id, company, title FROM jobs WHERE status IN ('applied','interview','failed','action_needed') ORDER BY COALESCE(applied_at, updated_at) DESC LIMIT 500",
  );
  const same = jobs.filter((j) => { const jc = norm(j.company ?? ""); return jc && (jc === c || jc.includes(c) || c.includes(jc)); });
  if (!same.length) return null;
  const t = title.toLowerCase();
  return (same.find((j) => t && (j.title ?? "").toLowerCase().includes(t)) ?? same[0]).id;
}

/** Reads new job-related emails, classifies them and updates job statuses. Returns how many were processed. */
export async function checkInbox(): Promise<number> {
  if (!gmailConfigured()) return 0;
  const imap = client();
  await imap.connect();
  let processed = 0;
  const lock = await imap.getMailboxLock("INBOX");
  try {
    const lastUid = kvGet<number>("inbox:lastUid", 0);
    const since = new Date(Date.now() - (lastUid ? 3 : 14) * 86400_000); // first run: last 14 days
    const uids = ((await imap.search({ since }, { uid: true })) || []).filter((u) => u > lastUid);
    if (!uids.length) return 0;
    const candidates: { uid: number; from: string; subject: string; date: Date | undefined }[] = [];
    for await (const m of imap.fetch(uids, { envelope: true }, { uid: true })) {
      const from = m.envelope?.from?.map((a) => `${a.name ?? ""} <${a.address ?? ""}>`).join(", ") ?? "";
      const subject = m.envelope?.subject ?? "";
      if (isJobEmail(from, subject)) candidates.push({ uid: m.uid, from, subject, date: m.envelope?.date ? new Date(m.envelope.date) : undefined });
    }
    const model = modelFor("scoring", getSettings().scoringModel);
    for (const c of candidates) {
      if (get("SELECT 1 FROM emails WHERE uid = ?", c.uid)) continue;
      const msg = await imap.fetchOne(String(c.uid), { source: true }, { uid: true });
      if (!msg || !msg.source) continue;
      const parsed = await simpleParser(msg.source);
      const body = (parsed.text ?? "").replace(/\s+\n/g, "\n").trim();
      let cls;
      try {
        cls = await classifyEmail(model, { from: c.from, subject: c.subject, body });
      } catch (e) {
        logEvent(`Could not classify email "${c.subject}": ${(e as Error).message}`, null, "warn");
        continue;
      }
      const jobId = ["confirmation", "rejection", "interview", "assessment"].includes(cls.kind) ? matchJob(cls.company, cls.title) : null;
      run(
        "INSERT OR IGNORE INTO emails(uid, received_at, from_addr, subject, snippet, kind, company, title, job_id) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)",
        c.uid, c.date ? c.date.toISOString().slice(0, 19).replace("T", " ") : null, c.from, c.subject, cls.summary, cls.kind, cls.company, cls.title, jobId,
      );
      processed++;
      if (!jobId) continue;
      if (cls.kind === "rejection") {
        run("UPDATE jobs SET status = 'rejected', reason = ?, updated_at = datetime('now') WHERE id = ?", `Email: ${cls.summary}`, jobId);
        logEvent(`Rejection email from ${cls.company}: ${cls.summary}`, jobId, "warn");
      } else if (cls.kind === "interview" || cls.kind === "assessment") {
        run("UPDATE jobs SET status = 'interview', reason = ?, updated_at = datetime('now') WHERE id = ?", `Email (${cls.kind}): ${cls.summary}`, jobId);
        logEvent(`${cls.kind === "interview" ? "Interview" : "Assessment"} email from ${cls.company}: ${cls.summary}`, jobId);
      } else if (cls.kind === "confirmation") {
        // Confirms applications the browser couldn't verify.
        run("UPDATE jobs SET status = 'applied', applied_at = COALESCE(applied_at, datetime('now')), reason = 'Confirmed by email', updated_at = datetime('now') WHERE id = ? AND status IN ('failed','applied')", jobId);
        logEvent(`Confirmation email from ${cls.company}`, jobId);
      }
    }
    kvSet("inbox:lastUid", Math.max(lastUid, ...uids));
  } finally {
    lock.release();
    await imap.logout().catch(() => {});
  }
  kvSet("inbox:lastCheck", new Date().toISOString());
  return processed;
}
