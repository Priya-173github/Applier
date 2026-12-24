import Anthropic from "@anthropic-ai/sdk";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { Profile } from "./config";

// ---------- Provider selection ----------
// LLM_PROVIDER=claude-code|gemini|anthropic in .env. If unset: Gemini when only GEMINI_API_KEY is present.
// claude-code = your Claude subscription, through the Claude Code CLI on this Mac (no API key).

export type Provider = "anthropic" | "gemini" | "claude-code";
export function provider(): Provider {
  const p = process.env.LLM_PROVIDER?.toLowerCase();
  if (p === "gemini" || p === "anthropic" || p === "claude-code") return p;
  return process.env.GEMINI_API_KEY && !process.env.ANTHROPIC_API_KEY ? "gemini" : "anthropic";
}

export const DEFAULT_MODELS: Record<Provider, { scoring: string; answer: string }> = {
  anthropic: { scoring: "claude-haiku-5-5", answer: "claude-sonnet-5-5" },
  "claude-code": { scoring: "claude-haiku-5-5", answer: "claude-sonnet-5-5" },
  gemini: { scoring: "gemini-3.5-flash-lite", answer: "gemini-3.8-flash" },
};

/** The configured model, or the provider's default when the setting belongs to the other provider. */
export function modelFor(kind: "scoring" | "answer", configured: string): string {
  const prov = provider();
  const belongs = prov === "gemini" ? configured.startsWith("gemini") : configured.startsWith("claude");
  return configured && belongs ? configured : DEFAULT_MODELS[prov][kind];
}

const jsonSchemaOf = (schema: z.ZodType) => {
  const { $schema, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  void $schema;
  return rest;
};

// ---------- Anthropic ----------

let client: Anthropic | null = null;
const getClient = () => (client ??= new Anthropic());

async function anthropicJson(opts: { model: string; system: string; user: string; schema: z.ZodType; effort: "low" | "medium" | "high" }): Promise<string> {
  const isHaiku = opts.model.includes("haiku");
  const res = await getClient().beta.messages.create({
    model: opts.model,
    max_tokens: 4000,
    system: opts.system,
    messages: [{ role: "user", content: opts.user }],
    output_config: { effort: opts.effort, format: { type: "json_schema", schema: jsonSchemaOf(opts.schema) } },
    // Server-side refusal fallback (not offered for Haiku).
    ...(isHaiku ? {} : { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }),
  });
  if (res.stop_reason === "refusal") throw new Error("Model declined the request");
  return res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
}

// ---------- Claude Code (your subscription, no API key) ----------

/** Empty folder to run the CLI in, so it never picks up this project's files or instructions. */
const ccDir = () => {
  const d = path.join(os.tmpdir(), "applier-claude");
  fs.mkdirSync(d, { recursive: true });
  return d;
};

/** One headless `claude -p` call. Returns the JSON text (structured output when a schema is given). */
function claudeCode(opts: { model: string; system: string; user: string; schema?: z.ZodType; effort?: string; tools?: string; addDir?: string }): Promise<string> {
  const args = [
    "-p", "--model", opts.model, "--output-format", "json", "--no-session-persistence",
    "--setting-sources", "", "--strict-mcp-config", "--tools", opts.tools ?? "", "--system-prompt", opts.system,
  ];
  if (opts.effort) args.push("--effort", opts.effort);
  if (opts.schema) args.push("--json-schema", JSON.stringify(jsonSchemaOf(opts.schema)));
  if (opts.addDir) args.push("--add-dir", opts.addDir, "--allowedTools", "Read");
  const env = { ...process.env };
  for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"]) delete env[k];
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.CLAUDE_BIN || "claude", args, { cwd: ccDir(), env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("Claude Code timed out after 120 s")); }, 120_000);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => { clearTimeout(timer); reject(new Error(`Could not start Claude Code (is it installed and logged in?): ${e.message}`)); });
    child.on("close", () => {
      clearTimeout(timer);
      let d: { is_error?: boolean; result?: string; structured_output?: unknown; subtype?: string };
      try { d = JSON.parse(out); } catch { return reject(new Error(`Claude Code: ${(err || out).trim().slice(0, 300) || "no output"}`)); }
      if (d.is_error || d.subtype !== "success") return reject(new Error(`Claude Code: ${String(d.result ?? d.subtype).slice(0, 300)}`));
      resolve(opts.schema && d.structured_output !== undefined ? JSON.stringify(d.structured_output) : String(d.result ?? ""));
    });
    child.stdin.end(opts.user);
  });
}

/** Usage limit / not logged in: worth falling back to Gemini if a key is there. */
const ccUnavailable = (e: unknown) => /limit|usage|quota|rate|log ?in|auth|Could not start|timed out|overloaded/i.test((e as Error).message);

// ---------- Gemini (REST) ----------

type GeminiPart = { text: string } | { inline_data: { mime_type: string; data: string } };

/** Tried in order when the chosen model is overloaded or unreachable. */
// Free-tier quotas are per model, so spreading over several models keeps things running.
const GEMINI_FALLBACKS = ["gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.6-flash", "gemini-3.7-flash"];
/** Models whose daily quota ran out: skipped until tomorrow (local date). */
const exhausted = new Map<string, string>();
const today = () => new Date().toLocaleDateString("en-CA");

/** Models that were just overloaded or slow: tried last for the next 10 minutes. */
const slowUntil = new Map<string, number>();
const PER_REQUEST_MS = 25_000;
const TOTAL_MS = 60_000;

async function geminiOnce(model: string, body: Record<string, unknown>, key: string, deadline: number): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const budget = Math.min(PER_REQUEST_MS, deadline - Date.now());
    if (budget < 2000) throw new Error(`Gemini unreachable (${model}): out of time`);
    let res: Response;
    try {
      res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(budget) },
      );
    } catch (e) {
      // Timeout or network error: don't wait on this model, try the next one.
      slowUntil.set(model, Date.now() + 10 * 60_000);
      throw new Error(`Gemini unreachable (${model}): ${(e as Error).message}`);
    }
    if (res.status === 429) {
      const j = (await res.clone().json().catch(() => ({}))) as any;
      if (/quota/i.test(j?.error?.message ?? "")) {
        exhausted.set(model, today()); // daily quota used up: don't wait, move on
        throw new Error(`Gemini 429 (${model}): daily quota used up`);
      }
      if (attempt < 1) { await new Promise((r) => setTimeout(r, 2000)); continue; } // brief per-minute rate limit
    }
    if (res.status >= 500) slowUntil.set(model, Date.now() + 10 * 60_000); // overloaded: next model now
    const json = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) throw new Error(`Gemini ${res.status} (${model}): ${json?.error?.message ?? res.statusText}`);
    const text = (json?.candidates?.[0]?.content?.parts ?? []).map((p: { text?: string }) => p.text ?? "").join("");
    if (!text) throw new Error(`Gemini returned no text (${model}, finishReason: ${json?.candidates?.[0]?.finishReason ?? "unknown"})`);
    return text;
  }
}

async function geminiGenerate(model: string, body: Record<string, unknown>): Promise<string> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_API_KEY is not set in .env");
  const now = Date.now();
  const usable = [model, ...GEMINI_FALLBACKS.filter((m) => m !== model)].filter((m) => exhausted.get(m) !== today());
  if (!usable.length) throw new Error("Gemini: every model's free daily quota is used up. It resets tomorrow, or enable billing on your Gemini key.");
  // Recently slow/overloaded models go to the back of the line.
  const chain = [...usable.filter((m) => (slowUntil.get(m) ?? 0) <= now), ...usable.filter((m) => (slowUntil.get(m) ?? 0) > now)];
  const deadline = now + TOTAL_MS;
  let lastErr: Error | null = null;
  for (const m of chain) {
    if (Date.now() > deadline - 2000) break;
    try {
      return await geminiOnce(m, body, key, deadline);
    } catch (e) {
      lastErr = e as Error;
      // Only move to another model when this one is busy/unreachable; real errors (bad request, bad key) surface now.
      if (!/Gemini (429|5\d\d)|unreachable/.test(lastErr.message)) throw lastErr;
      console.warn(`${lastErr.message.slice(0, 120)} -> trying next model`);
    }
  }
  throw lastErr ?? new Error("Gemini: no answer within 60 s");
}

async function geminiJson(opts: { model: string; system: string; user: string; schema: z.ZodType }): Promise<string> {
  const schema = jsonSchemaOf(opts.schema);
  const base = { systemInstruction: { parts: [{ text: opts.system }] }, contents: [{ role: "user", parts: [{ text: opts.user }] }] };
  try {
    return await geminiGenerate(opts.model, { ...base, generationConfig: { responseMimeType: "application/json", responseJsonSchema: schema } });
  } catch (e) {
    if (!/Gemini 400/.test((e as Error).message)) throw e;
    // Fallback if this API version rejects responseJsonSchema: describe the schema in the prompt instead.
    return geminiGenerate(opts.model, {
      ...base,
      contents: [{ role: "user", parts: [{ text: `${opts.user}\n\nReply with JSON only, matching this JSON schema:\n${JSON.stringify(schema)}` }] }],
      generationConfig: { responseMimeType: "application/json" },
    });
  }
}

// ---------- Shared ----------

/** One structured-output call. Returns parsed JSON validated by `schema`, or throws. */
async function jsonCall<T>(opts: {
  model: string;
  system: string;
  user: string;
  schema: z.ZodType<T>;
  effort?: "low" | "medium" | "high";
}): Promise<T> {
  const prov = provider();
  let text: string;
  if (prov === "claude-code") {
    try {
      text = await claudeCode({ ...opts, effort: opts.effort ?? "low" });
    } catch (e) {
      if (!process.env.GEMINI_API_KEY || !ccUnavailable(e)) throw e;
      // Subscription limit reached (or similar): keep going on Gemini until Claude is available again.
      console.warn(`${(e as Error).message.slice(0, 160)} -> using Gemini for this call`);
      text = await geminiJson({ ...opts, model: DEFAULT_MODELS.gemini[opts.model.includes("haiku") ? "scoring" : "answer"] });
    }
  } else text = prov === "gemini" ? await geminiJson(opts) : await anthropicJson({ ...opts, effort: opts.effort ?? "low" });
  return opts.schema.parse(JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, "")));
}

/** Plain-text transcription of a resume PDF. */
export async function pdfToText(model: string, pdfBase64: string): Promise<string> {
  const prompt = "Transcribe this resume as plain text. Keep every fact (dates, companies, titles, skills, numbers). No commentary.";
  if (provider() === "claude-code") {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "applier-resume-"));
    const file = path.join(dir, "resume.pdf");
    fs.writeFileSync(file, Buffer.from(pdfBase64, "base64"));
    try {
      return (await claudeCode({ model, system: "You transcribe documents.", user: `Read ${file}. ${prompt}`, tools: "Read", addDir: dir })).trim();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  if (provider() === "gemini") {
    const parts: GeminiPart[] = [{ inline_data: { mime_type: "application/pdf", data: pdfBase64 } }, { text: prompt }];
    return (await geminiGenerate(model, { contents: [{ role: "user", parts }] })).trim();
  }
  const res = await getClient().messages.create({
    model,
    max_tokens: 8000,
    messages: [{ role: "user", content: [
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: pdfBase64 } },
      { type: "text", text: prompt },
    ] }],
  });
  return res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").trim();
}

export function profileBlock(p: Profile): string {
  const { resumeText, resumePath, facts, ...rest } = p;
  return [
    "## Candidate profile (facts)",
    JSON.stringify(rest, null, 2),
    facts ? `## Additional facts\n${facts}` : "",
    resumeText ? `## Resume\n${resumeText}` : "",
  ].filter(Boolean).join("\n\n");
}

// ---------- Job scoring ----------

const ScoreSchema = z.object({
  score: z.number().describe("0-100 overall fit"),
  skills: z.number().describe("0-100"),
  experience: z.number().describe("0-100"),
  location: z.number().describe("0-100"),
  seniority: z.number().describe("0-100"),
  summary: z.string().describe("one sentence"),
  red_flags: z.array(z.string()),
});
export type JobScore = z.infer<typeof ScoreSchema>;

export async function scoreJob(model: string, profile: Profile, job: { title: string; company: string; location: string; description: string }) {
  return jsonCall({
    model,
    schema: ScoreSchema,
    system:
      "You screen job postings for one candidate. Score how well the job fits the candidate, honestly. " +
      "A score of 60 means a reasonable application; 80+ means a strong match. Penalise hard requirements the candidate clearly lacks " +
      "(years of experience far above theirs, required clearance, a different core stack, wrong location with no remote option).",
    user: `${profileBlock(profile)}\n\n## Job\nTitle: ${job.title}\nCompany: ${job.company}\nLocation: ${job.location}\n\n${job.description.slice(0, 12000)}`,
  });
}

// ---------- Form question answering ----------

const AnswerSchema = z.object({
  answer: z.string().describe("The exact value to enter. For select/radio, exactly one of the given options. Empty if unknown."),
  confidence: z.enum(["high", "medium", "low"]),
  source: z.enum(["profile", "answer_bank", "inferred", "unknown"]),
});
export type AnswerResult = z.infer<typeof AnswerSchema>;

export async function answerQuestion(opts: {
  model: string;
  profile: Profile;
  bank: { question: string; answer: string }[];
  question: string;
  fieldType: string;
  options: string[];
  job: { title: string; company: string };
}): Promise<AnswerResult> {
  const bankText = opts.bank.map((b) => `Q: ${b.question}\nA: ${b.answer}`).join("\n\n");
  return jsonCall({
    model: opts.model,
    schema: AnswerSchema,
    effort: "low",
    system: [
      "You fill job application forms on behalf of the candidate. Answer the single question asked.",
      "Rules:",
      "- First check the candidate's saved answers: if one asks the same thing in different words (e.g. 'Have you built apps in Flutter or React Native?' vs 'Have you worked extensively on React Native or Flutter?'), give that saved answer with source=answer_bank and confidence=high. Watch for meaning flips (a saved 'No' to '5+ years?' does not answer '2+ years?').",
      "- Use ONLY facts in the profile, resume, or saved answers. Never invent personal facts (salary, notice period, years with a skill, visa, demographics, certifications).",
      "- Years of experience with a skill: use the saved answers or what the resume clearly supports; round down; if the resume does not mention the skill at all, return unknown.",
      "- For select/radio fields, the answer must be copied exactly from the options list.",
      "- Numeric fields: digits only.",
      "- Open-ended motivation questions (e.g. 'why do you want to join', 'cover letter') may be written by you in 2-4 sentences from the resume; mark source=inferred, confidence=medium.",
      "- If you are not sure, return source=unknown, confidence=low and an empty answer. A human will answer it.",
    ].join("\n"),
    user: [
      profileBlock(opts.profile),
      bankText ? `## Saved answers from the candidate\n${bankText}` : "",
      `## Job\n${opts.job.title} at ${opts.job.company}`,
      `## Question\n${opts.question}\nField type: ${opts.fieldType}${opts.options.length ? `\nOptions: ${JSON.stringify(opts.options)}` : ""}`,
    ].filter(Boolean).join("\n\n"),
  });
}

// ---------- "What interests you about this company?" ----------

const InterestSchema = z.object({ answer: z.string().describe("The text to paste into the form") });

/** A short, specific note tying the company's own description to the candidate's real experience. */
export async function writeCompanyInterest(opts: {
  model: string;
  profile: Profile;
  job: { title: string; company: string; description: string };
  about: string;
  question: string;
}): Promise<string> {
  const r = await jsonCall({
    model: opts.model,
    schema: InterestSchema,
    effort: "low",
    system: [
      "You write the candidate's answer to a job application question about why they want to work at this company.",
      "- 70 to 120 words, first person, plain and warm, no greeting, no sign-off, no bullet points.",
      "- Refer to one or two concrete things from the company description (product, mission, users, stage), not generic praise.",
      "- Connect them to real experience from the resume (projects, stack, users served). Never invent skills, numbers or experience.",
      "- No clichés like 'I am thrilled' or 'perfect fit'.",
    ].join("\n"),
    user: [
      profileBlock(opts.profile),
      `## Job\n${opts.job.title} at ${opts.job.company}\n\n${opts.job.description.slice(0, 5000)}`,
      `## About the company (from their page)\n${opts.about.slice(0, 4000) || "(not shown)"}`,
      `## Question\n${opts.question}`,
    ].join("\n\n"),
  });
  return r.answer.trim();
}

// ---------- Email classification ----------

const EmailSchema = z.object({
  kind: z.enum(["confirmation", "rejection", "interview", "assessment", "otp", "other"]),
  company: z.string().describe("Hiring company named in the email, empty if none"),
  title: z.string().describe("Job title named in the email, empty if none"),
  summary: z.string().describe("One short sentence"),
});
export type EmailClass = z.infer<typeof EmailSchema>;

export async function classifyEmail(model: string, email: { from: string; subject: string; body: string }) {
  return jsonCall({
    model,
    schema: EmailSchema,
    system:
      "You sort a job seeker's emails. kind: confirmation = application received/sent; rejection = not moving forward; " +
      "interview = invitation or scheduling of an interview/call; assessment = test, assignment or coding challenge; " +
      "otp = a verification code or email verification link; other = anything else (job alerts, newsletters, recommendations).",
    user: `From: ${email.from}\nSubject: ${email.subject}\n\n${email.body.slice(0, 4000)}`,
  });
}
