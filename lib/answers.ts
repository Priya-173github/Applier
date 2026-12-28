import { all, run } from "./db";
import { getProfile, getSettings, type Profile } from "./config";
import { answerQuestion, modelFor } from "./llm";

export const normalize = (q: string) =>
  q.toLowerCase().replace(/\*|\(required\)|required/g, "").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();

const STOP = new Set(["the", "a", "an", "you", "your", "do", "have", "of", "in", "to", "is", "are", "what", "how", "many", "with", "for", "and", "or", "on", "this", "please"]);
const tokens = (s: string) => new Set(normalize(s).split(" ").filter((w) => w && !STOP.has(w)));

/** Word pairs that make two otherwise similar questions ask different things. */
const OPPOSITES: [RegExp, RegExp][] = [
  [/\bcurrent(ly)?\b|\bpresent\b/, /\bexpected\b|\bdesired\b|\bexpectation/],
  [/\bcurrent\b/, /\bprevious\b|\blast\b/],
  [/\bminimum\b/, /\bmaximum\b/],
  [/\bmonthly\b|\bmonth\b/, /\byearly\b|\bannual\b|\bper annum\b/],
  [/\bmonths?\b/, /\byears?\b/],
  [/\bfirst name\b/, /\blast name\b/],
];
const opposed = (a: string, b: string) => {
  const x = normalize(a), y = normalize(b);
  return OPPOSITES.some(([p, q]) => (p.test(x) && q.test(y) && !q.test(x)) || (q.test(x) && p.test(y) && !p.test(x)));
};

function similarity(a: string, b: string) {
  if (opposed(a, b)) return 0; // "Current salary" must never answer "Expected salary"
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
  // "1 – 2 years", "1-2 yrs" and "1 to 2 years" are the same answer.
  const canon = (t: string) => t.toLowerCase().replace(/\s*(?:–|—|-|\bto\b)\s*/g, " to ").replace(/\byrs?\b/g, "years").replace(/\byear\b/g, "years").replace(/\s+/g, " ").trim();
  return (
    options.find((o) => o.trim().toLowerCase() === v) ??
    options.find((o) => canon(o) === canon(value)) ??
    options.find((o) => o.trim().toLowerCase().startsWith(v) || v.startsWith(o.trim().toLowerCase())) ??
    options.find((o) => o.toLowerCase().includes(v)) ??
    numericOption(value, options) ??
    null
  );
}

/** "1800000" -> "Rs 18 - 20 Lakh / Yr"; "1 year 6 months" -> "1 yrs". */
function numericOption(value: string, options: string[]): string | null {
  // A range answer ("1 – 2 years") counts as its start, so it lands in the matching range.
  const range = value.match(/(\d+(?:\.\d+)?)\s*(?:–|—|-|to)\s*\d+(?:\.\d+)?\s*(?:years?|yrs?)/i);
  if (range) value = `${range[1]} years`;
  const yrs = value.match(/(\d+(?:\.\d+)?)\s*(?:years?|yrs?)(?:\D+(\d+)\s*months?)?/i);
  const lpa = value.match(/(\d+(?:\.\d+)?)\s*(?:lpa|lakhs?|lacs?)/i);
  let v = yrs ? Number(yrs[1]) + (yrs[2] ? Number(yrs[2]) / 12 : 0) : lpa ? Number(lpa[1]) * 100000 : Number(value.replace(/[, ]|rs\.?|inr|₹/gi, ""));
  if (!Number.isFinite(v)) return null;
  const lakh = options.some((o) => /lakh|lac|lpa/i.test(o));
  if (lakh && v >= 1000) v = v / 100000;
  let best: string | null = null, bestLo = -Infinity;
  for (const o of options) {
    if (lakh && !/lakh|lac|lpa/i.test(o)) continue;
    const nums = (o.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
    if (!nums.length) continue;
    const [lo, hi] = [nums[0], nums[1] ?? nums[0]];
    if (nums.length > 1 && v >= lo && v < hi) return o;
    if (lo <= v && lo > bestLo) { best = o; bestLo = lo; } // closest single value / range start below v
  }
  return best;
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
  if (/\b(mobile|phone|contact|whatsapp)( number| no)?\b/.test(n) && /(with|including|along with|plus) (the |your )?(country|isd|dial(l?ing)?) code/.test(n))
    return p.phone ? `${(p.phoneCountryCode || "+91").replace(/\s+/g, "")} ${p.phone}` : null;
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
  // CTC is kept in lakhs (10, 18); "in INR, as a full amount (e.g. 350000)" wants rupees.
  const money = (v: string | number | null | undefined) => {
    if (v == null || v === "") return null;
    const x = Number(String(v).replace(/[^0-9.]/g, ""));
    // Full rupees unless the question asks for lakhs / LPA (you asked for CTC as a plain number).
    const full = !/\b(lpa|lakhs?|lacs?|in l)\b/.test(n);
    return Number.isFinite(x) && full && x > 0 && x < 1000 ? String(Math.round(x * 100000)) : String(v);
  };
  const salaryQ = /\b(ctc|salary|compensation|package|pay)\b/.test(n) && !/monthly|per month|in hand/.test(n);
  if (salaryQ && /\b(current|present)\b/.test(n)) return money(p.currentCtc);
  if (salaryQ && /\b(expected|desired|expectation)/.test(n)) return money(p.expectedCtc);
  // "Total additional months of experience" (on top of whole years): 1.8 years -> 10 months.
  if (/\bmonths?\b/.test(n) && has("experience") && p.totalExperienceYears)
    return String(Math.round((p.totalExperienceYears - Math.floor(p.totalExperienceYears)) * 12));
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

const PREFERRED_LOCATION = /prefer(red)?\s+(work\s+|job\s+)?(location|city|place)|location preference|(city|location) (do|would) you prefer|where would you (like|prefer) to (work|be based)/i;

const CITIES: [RegExp, string][] = [
  [/\bbengaluru|bangalore\b/i, "Bengaluru"], [/\bmumbai|navi mumbai\b/i, "Mumbai"], [/\bpune\b/i, "Pune"], [/\bhyderabad\b/i, "Hyderabad"],
  [/\bchennai\b/i, "Chennai"], [/\bgurgaon|gurugram\b/i, "Gurugram"], [/\bnoida\b/i, "Noida"], [/\bnew delhi|\bdelhi\b/i, "Delhi"],
  [/\bkolkata\b/i, "Kolkata"], [/\bahmedabad\b/i, "Ahmedabad"], [/\bjaipur\b/i, "Jaipur"], [/\bkochi|cochin\b/i, "Kochi"],
  [/\bchandigarh\b/i, "Chandigarh"], [/\bmohali\b/i, "Mohali"], [/\bindore\b/i, "Indore"], [/\bcoimbatore\b/i, "Coimbatore"],
  [/\bthiruvananthapuram|trivandrum\b/i, "Thiruvananthapuram"], [/\bnagpur\b/i, "Nagpur"], [/\bmysore|mysuru\b/i, "Mysuru"],
  [/\bvadodara\b/i, "Vadodara"], [/\bbhubaneswar\b/i, "Bhubaneswar"], [/\bvisakhapatnam|vizag\b/i, "Visakhapatnam"],
  [/\blucknow\b/i, "Lucknow"], [/\bgoa\b/i, "Goa"], [/\bsurat\b/i, "Surat"], [/\bnashik\b/i, "Nashik"], [/\bkarad\b/i, "Karad"],
];

/** The job's city: from its location field, else the first known city named in the posting. */
export function jobCity(job: { location?: string; description?: string }): string | null {
  for (const text of [job.location ?? "", (job.description ?? "").slice(0, 6000)]) {
    let best: { at: number; city: string } | null = null;
    for (const [re, city] of CITIES) {
      const m = text.match(re);
      if (m && (best == null || (m.index ?? 0) < best.at)) best = { at: m.index ?? 0, city };
    }
    if (best) return best.city;
  }
  const first = (job.location ?? "").split(",")[0].trim();
  return first && !/remote|india|anywhere|hybrid|on-?site/i.test(first) ? first : null;
}

export async function resolveAnswer(opts: {
  question: string;
  fieldType: string;
  options: string[];
  job: { title: string; company: string; location?: string; description?: string };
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

  // 0a. Consent / privacy / terms: always agree when it's offered as a choice.
  if (/consent|privacy|agree|terms|declare|acknowledge/i.test(question)) {
    const yes = options.find((o) => /^(yes[, ]*)?(i )?(consent|agree|accept|acknowledge|confirm)|^yes$/i.test(o.trim()));
    if (yes) return { answer: yes, source: "profile" };
  }

  // 0f. "Phone / WhatsApp number (with country code)": the full number, e.g. +91 8329440369.
  if (/\b(mobile|phone|contact|whatsapp)( number| no)?\b/i.test(question) && /(with|incl(uding|\.)?|along with|plus) (the |your )?(country|isd|dial(l?ing)?) code/i.test(question) && profile.phone)
    return { answer: `${(profile.phoneCountryCode || "+91").replace(/\s+/g, "")} ${profile.phone}`, source: "profile" };

  // 0e. Phone country / dialing code: the Profile's code (+91), whatever the wording or list.
  if (/country.?code|dial(l?ing)?.?code|\bisd\b|calling code|phone (number )?country|mobile (number )?country|phone prefix|country (for|of) (phone|mobile)/i.test(question)
    && !/(with|incl(uding|\.)?|along with|plus) (the |your )?(country|isd|dial(l?ing)?) code/i.test(question)) { // "number (with country code)" is the number itself
    const code = (profile.phoneCountryCode || "+91").replace(/\s+/g, "");
    const digits = code.replace(/\D/g, "");
    if (!options.length) return { answer: code, source: "profile" };
    const pick = options.find((o) => new RegExp(`\\+\\s*${digits}\\b`).test(o))
      ?? options.find((o) => new RegExp(`(^|\\D)${digits}(\\D|$)`).test(o) && /india|\bin\b/i.test(o))
      ?? (digits === "91" ? options.find((o) => /^\s*india\b/i.test(o)) : undefined);
    if (pick) return { answer: pick, source: "profile" };
  }

  // 0c. Commuting / travelling to the job's location: always Yes (any wording).
  if (/commut|travel(ling)? to (the |this |our )?(office|job|work|location)|(reach|get to) (the |our )?(office|work location)/i.test(question)) {
    const ans = options.length ? matchOption("Yes", options) : "Yes";
    if (ans) return { answer: ans, source: "profile" };
  }

  // 0d. "How many years of experience do you have in <skill>?" -> 1.6 for any skill listed in your
  //     profile (you said: 1.6 in all skills). Skills not listed are left to the model / to you.
  const skillYears = question.match(/years?\b.{0,40}?experience.{0,20}?\b(?:in|with|on|using|of|working with)\s+(.+?)\s*(?:\?|\*|$)/i)
    ?? question.match(/experience\s+(?:in|with|on)\s+(.+?)\s*\(?\s*(?:in )?years?\)?\s*[?*]?$/i);
  if (skillYears && !/total|overall/i.test(question)) {
    const norm = (x: string) => x.toLowerCase().replace(/\(.*?\)/g, "").replace(/[^a-z0-9+#]/g, "");
    const want = norm(skillYears[1]);
    const listed = [...profile.facts.matchAll(/^\s*-\s*([^:\n]+):/gm)].map((m) => norm(m[1])).filter((k) => k.length >= 2);
    const known = want.length >= 2 && listed.some((k) => k === want || (k.length >= 4 && want.length >= 4 && (k.includes(want) || want.includes(k))));
    if (known) {
      const ans = options.length ? matchOption("1.6", options) : "1.6";
      if (ans) return { answer: ans, source: "profile" };
    }
  }

  // 0b. "Preferred location for work?" - the city the job is in (from the posting).
  if (PREFERRED_LOCATION.test(question) && !/current(ly)?|presently|reside|live/i.test(question)) {
    const city = jobCity(opts.job);
    if (city) {
      const text = /country/i.test(question) ? (/\(\s*country\s*,\s*city/i.test(question) ? `India, ${city}` : `${city}, India`) : city;
      const ans = options.length ? matchOption(city, options) : text;
      if (ans) return { answer: ans, source: "profile" };
    }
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

  // 1b. Any wording of "current city / location": reuse your saved "What is your current location?" answer.
  if (/\bcurrent(ly)?\b.{0,30}\b(city|location|based|located)\b|\b(city|location)\b.{0,15}\bcurrent/i.test(question)) {
    const saved = bank.find((b) => b.norm === normalize("What is your current location?"));
    const ans = saved && matchOption(saved.answer, options);
    if (ans) return { answer: ans, source: "answer_bank" };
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
  if (!/[a-z]{2,}/i.test(question)) return; // a blank / invisible question would match every unlabelled field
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
