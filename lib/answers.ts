import { all, run } from "./db";
import { getProfile, getSettings, type Profile } from "./config";
import { answerQuestion, modelFor } from "./llm";

export const normalize = (q: string) =>
  q.toLowerCase().replace(/\*|\(required\)|required/g, "").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();

const STOP = new Set(["the", "a", "an", "you", "your", "do", "have", "of", "in", "to", "is", "are", "what", "how", "many", "with", "for", "and", "or", "on", "this", "please"]);
const tokens = (s: string) => new Set(normalize(s).split(" ").filter((w) => w && !STOP.has(w)));

function similarity(a: string, b: string) {
  const A = tokens(a), B = tokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / Math.max(A.size, B.size);
}

/** Pick the option matching `value` (case-insensitive, then prefix, then contains). */
export function matchOption(value: string, options: string[]): string | null {
  if (!options.length) return value;
  const v = value.trim().toLowerCase();
  return (
    options.find((o) => o.trim().toLowerCase() === v) ??
    options.find((o) => o.trim().toLowerCase().startsWith(v) || v.startsWith(o.trim().toLowerCase())) ??
    options.find((o) => o.toLowerCase().includes(v)) ??
    null
  );
}

/** Answers that come straight from the profile without asking the model. */
function fromProfile(q: string, p: Profile): string | null {
  const n = normalize(q);
  const has = (...w: string[]) => w.every((x) => n.includes(x));
  // Contact details only for short "what is your X" fields, never for questions about experience or skills
  // ("Hands-on experience in mobile app development" must not get the phone number).
  const aboutWork = /\b(experience|years?|worked|work(ing)? (on|with)|develop|built|build|knowledge|familiar|skills?|hands on|proficien|comfortable|willing|relocat|used)\b/.test(n);
  const contactField = !aboutWork && (n.split(" ").length <= 8 || /\b(url|link|profile|number|address|handle)\b/.test(n));
  if (!contactField) return fromProfileWork(n, p, has);
  if (has("first name")) return p.firstName || null;
  if (has("last name") || has("surname")) return p.lastName || null;
  if (has("full name") || n === "name") return `${p.firstName} ${p.lastName}`.trim() || null;
  if (has("email")) return p.email || null;
  if (/\b(mobile|phone|contact)( number| no)?\b/.test(n) && !has("country")) return p.phone || null;
  if (has("linkedin")) return p.linkedinUrl || null;
  if (has("github")) return p.githubUrl || null;
  if (has("portfolio") || has("website")) return p.portfolioUrl || null;
  if (has("city") || n === "location" || has("current location")) return p.city || null;
  return fromProfileWork(n, p, has);
}

/** Profile answers that are safe for longer questions (notice period, CTC, total experience). */
function fromProfileWork(n: string, p: Profile, has: (...w: string[]) => boolean): string | null {
  if (has("notice period")) return p.noticePeriodDays == null ? null : String(p.noticePeriodDays);
  if (has("current ctc") || has("current salary") || has("current annual")) return p.currentCtc || null;
  if (has("expected ctc") || has("expected salary") || has("salary expectation")) return p.expectedCtc || null;
  if ((has("total") && has("experience")) || n === "years of experience" || has("total years"))
    return p.totalExperienceYears ? String(Math.floor(p.totalExperienceYears)) : null; // forms usually want whole years
  return null;
}

export interface Resolved {
  answer: string | null; // null => needs a human
  source: string;
}

/**
 * Saved answers may contain {today+N}: replaced with the date N days from today when used
 * ("23 Mar 2027" in text fields, "2027-03-23" in date fields).
 */
export function expandDates(answer: string, fieldType = "text"): string {
  return answer.replace(/\{today\+(\d+)\}/g, (_, n) => {
    const d = new Date(Date.now() + Number(n) * 86_400_000);
    if (fieldType === "date") return d.toLocaleDateString("en-CA");
    return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  });
}

export async function resolveAnswer(opts: {
  question: string;
  fieldType: string;
  options: string[];
  job: { title: string; company: string };
}): Promise<Resolved> {
  const profile = getProfile();
  const { question, options } = opts;

  // 0. "Are you (or were you) employed by <company>?" - Yes only if that company is in your resume.
  if (/(currently|previously|ever|before).{0,40}(employed|worked|work) (by|for|at)|former (employee|contractor)|(employed|worked) (by|for|at) .{0,60}(before|previously|in the past)/i.test(question)) {
    const name = opts.job.company.trim().toLowerCase();
    const history = `${profile.resumeText}\n${profile.currentCompany}`.toLowerCase();
    const worked = name.length > 2 && history.includes(name);
    const ans = matchOption(worked ? "Yes" : "No", options);
    if (ans) return { answer: ans, source: "profile" };
  }

  // 1. Saved answers (exact, then close match).
  const bank = all<{ id: number; question: string; norm: string; answer: string }>("SELECT id, question, norm, answer FROM answers");
  const norm = normalize(question);
  const best = bank
    .map((b) => ({ b, s: b.norm === norm ? 1 : similarity(b.question, question) }))
    .sort((x, y) => y.s - x.s)[0];
  if (best && best.s >= 0.8) {
    const ans = matchOption(expandDates(best.b.answer, opts.fieldType), options);
    if (ans) {
      run("UPDATE answers SET used_count = used_count + 1 WHERE id = ?", best.b.id);
      return { answer: ans, source: "answer_bank" };
    }
  }

  // 2. Straight from the profile.
  const direct = fromProfile(question, profile);
  if (direct) {
    const ans = matchOption(direct, options);
    if (ans) return { answer: ans, source: "profile" };
  }

  // 3. Ask Claude, with the most relevant saved answers as context.
  const related = bank
    .map((b) => ({ b, s: similarity(b.question, question) }))
    .sort((x, y) => y.s - x.s)
    .slice(0, 60)
    .map((x) => x.b);
  try {
    const r = await answerQuestion({ model: modelFor("answer", getSettings().answerModel), profile, bank: related, ...opts });
    if (r.source === "unknown" || r.confidence === "low" || !r.answer.trim()) return { answer: null, source: "unknown" };
    const ans = matchOption(r.answer, options);
    if (!ans) return { answer: null, source: "unknown" };
    if (shouldKeepAuto(question, ans, opts.fieldType, opts.job.company)) saveAnswer(question, ans, "auto");
    return { answer: ans, source: r.source };
  } catch (e) {
    console.error("answerQuestion failed:", (e as Error).message);
    return { answer: null, source: "error" };
  }
}

/** Save an answer. Your own answers ('user') always win; an 'auto' answer never overwrites one of yours. */
export function saveAnswer(question: string, answer: string, source: "user" | "auto" = "user") {
  run(
    `INSERT INTO answers(question, norm, answer, source) VALUES(?, ?, ?, ?)
     ON CONFLICT(norm) DO UPDATE SET answer = excluded.answer, question = excluded.question, source = excluded.source
     WHERE excluded.source = 'user' OR answers.source = 'auto'`,
    question.trim(),
    normalize(question),
    answer.trim(),
    source,
  );
}

/**
 * Keep AI answers that are facts about you (years, yes/no, numbers, choices) so every company gets
 * the same answer. Skip long free text and anything specific to one company ("Why do you want to join X?").
 */
function shouldKeepAuto(question: string, answer: string, fieldType: string, company: string): boolean {
  if (fieldType === "textarea" || answer.length > 80) return false;
  if (company && question.toLowerCase().includes(company.toLowerCase())) return false;
  if (/\b(why|describe|tell us|explain|cover letter|about yourself)\b/i.test(question)) return false;
  return true;
}
