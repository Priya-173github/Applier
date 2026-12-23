import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { Profile } from "./config";

let client: Anthropic | null = null;
const getClient = () => (client ??= new Anthropic());

/** One structured-output call. Returns parsed JSON validated by `schema`, or throws. */
async function jsonCall<T>(opts: {
  model: string;
  system: string;
  user: string;
  schema: z.ZodType<T>;
  effort?: "low" | "medium" | "high";
}): Promise<T> {
  const isHaiku = opts.model.includes("haiku");
  const res = await getClient().beta.messages.create({
    model: opts.model,
    max_tokens: 4000,
    system: opts.system,
    messages: [{ role: "user", content: opts.user }],
    output_config: {
      effort: opts.effort ?? "low",
      format: { type: "json_schema", schema: z.toJSONSchema(opts.schema) as Record<string, unknown> },
    },
    // Server-side refusal fallback (not offered for Haiku).
    ...(isHaiku ? {} : { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }),
  });
  if (res.stop_reason === "refusal") throw new Error("Model declined the request");
  const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  return opts.schema.parse(JSON.parse(text));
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
